//! Build one independent repair at a time. The lossy bits are the work
//! queue. A withdrawn wave has changed neither the atlas, JPEG templates,
//! sequence number nor those bits, so it needs no compensating frame.
use super::*;
use crate::tcp_tune::{self, Info};

pub(super) const MAX_BYTES: usize = 16 * 1024;
const HEALTHY_MAX_BYTES: usize = 48 * 1024;
const RECHECK: Duration = Duration::from_millis(5);

pub(super) struct Pending {
    drawn: Vec<bool>,
    puts: Option<CacheDelta>,
    bytes: usize,
}

fn window(info: Option<Info>, rate: f64, baseline: Option<Duration>) -> usize {
    let rtt = info.map(|i| i.min_rtt).filter(|&r| !r.is_zero()).or(baseline).unwrap_or_default();
    let slack = if info.is_some_and(|i| i.queue() > Duration::from_millis(25)) { 4096 } else { 8192 };
    ((rate * rtt.as_secs_f64()) as usize).saturating_add(slack).clamp(MAX_BYTES, 64 * 1024)
}

fn admits(info: Option<Info>, rate: f64, baseline: Option<Duration>, flight: usize, bytes: usize) -> bool {
    let budget = window(info, rate, baseline);
    let queued = info.map_or(flight, |i| i.outstanding.max(flight));
    queued.saturating_add(bytes) <= budget && info.is_none_or(|i| i.notsent < MAX_BYTES)
}

impl Session {
    pub(super) fn tcp_info(&self) -> Option<Info> {
        let info = if let Some(transport) = &self.transport {
            transport.tcp.as_deref().and_then(tcp_tune::info)?
        } else {
            let (at, info) = self.service_info?;
            if at.elapsed() > Duration::from_millis(100) {
                return None;
            }
            info
        };
        // A loopback reverse proxy (such as `tailscale serve`) reports the
        // localhost hop's ~50 us RTT instead of the real end-to-end path.
        if info.min_rtt < Duration::from_millis(1)
            && self.min_rtt.get().is_some_and(|b| b > Duration::from_millis(10))
        {
            return None;
        }
        let mut info = info;
        // Frames sent since this sample still count.
        info.outstanding = info.outstanding.max(self.inflight_bytes);
        Some(info)
    }

    /// Race the writer for the single slot. If it has already claimed the
    /// bytes, they precede any subsequent motion and must be accounted for.
    pub(super) fn cancel_wave(&mut self, now: Instant) {
        self.wave_retry = None;
        if self.wave.is_some() {
            if self.transport.as_ref().and_then(|t| t.take()).is_some() {
                self.wave = None;
            } else {
                self.commit_wave(now);
            }
        }
    }

    pub(super) fn commit_wave(&mut self, now: Instant) {
        let Some(wave) = self.wave.take() else { return };
        if let (Some(cache), Some(puts)) = (&mut self.persistent, wave.puts) {
            cache.commit_wave(puts);
        }
        self.seq = self.seq.wrapping_add(1);
        let mut count = 0;
        for (t, &on) in wave.drawn.iter().enumerate() {
            if on {
                count += 1;
                self.tiles.lossy[t] = false;
                if let Some(edge) = self.detail_edges.get_mut(t) {
                    *edge = false;
                }
            }
        }
        if !self.detail_edges.contains(&true) {
            self.detail_edges.clear();
        }
        self.last_send = now;
        self.record_sent(self.seq, now, wave.bytes, Pass::Refine);
        self.diag.sent(Pass::Refine, wave.bytes, false);
        self.note_tile_bytes(wave.bytes, count);
    }

    // Keep the first picture and progressive startup on their original path.
    // Fast LAN repairs need neither sorting nor additional browser draws.
    pub(super) fn wave_mode(&self) -> bool {
        self.last_ack_at.is_some() && (self.congested || self.quality_backoff > 0 || self.bw_bps.is_none_or(|b| b < FAST_LINK_BPS))
    }

    /// Called only for a settled canvas. The writer can own one wave and
    /// the engine can offer one more, still cancellable, behind it.
    pub(super) fn repair_wave(&mut self, screen: &Screen, now: Instant) -> Option<usize> {
        if self.refine_room_at(now).is_none_or(|at| at > now) {
            return None;
        }
        let rate = self.bw_bps.unwrap_or(500_000.);
        let info = self.tcp_info();
        let baseline = self.min_rtt.get();
        let budget = window(info, rate, baseline);
        // Keep waves small (16 KiB) under congestion or on slow links, while
        // letting healthy Wi-Fi/5G links sharpen a whole text pane in one shot.
        let max_bytes = if self.congested || self.quality_backoff > 0 {
            MAX_BYTES
        } else {
            ((rate * 0.025) as usize).clamp(MAX_BYTES, HEALTHY_MAX_BYTES).min(budget)
        };
        let target = max_bytes * 3 / 4;
        // Reserve a full wave before doing any compression. Never repeatedly
        // re-encode the same tiles while waiting for the kernel queue to drain.
        if !admits(info, rate, baseline, self.inflight_bytes, max_bytes) {
            self.wave_retry = Some(now + RECHECK);
            return None;
        }
        let viewport = self.effective_viewport();
        let cols = screen.cols;
        let mut due = self
            .viewport_deadlines(now)
            .filter_map(|(t, at)| {
                if at > now {
                    return None;
                }
                let outside = viewport.is_some_and(|v| !v.needs_detail(t, cols));
                Some((outside, t))
            })
            .collect::<Vec<_>>();
        if due.is_empty() {
            return None;
        }

        let mut n = ((target as f64 / self.tile_bytes.unwrap_or(DEFAULT_TILE_BYTES).max(1.)) as usize)
            .max(1)
            .min(due.len());
        if n < due.len() {
            due.select_nth_unstable(n);
        }
        due[..n].sort_unstable();
        let started = Instant::now();
        let mut selected = vec![false; self.tiles.lossy.len()];
        let (frame, puts) = loop {
            selected.fill(false);
            for &(_, t) in &due[..n] {
                selected[t] = true;
            }
            let (quality, flags) = self.frame_params(Pass::Refine, n, selected.len());
            let mut edges = self.detail_edges.clone();
            let mut opts = FrameOpts {
                pal: self.view.pal && self.view.lossless,
                edges: (!edges.is_empty()).then_some(&mut edges),
                ..FrameOpts::default()
            };
            let frame = frame_message_with_factor(
                screen,
                &selected,
                self.view.scale,
                self.view.scale,
                quality,
                flags,
                self.seq.wrapping_add(1),
                &[],
                &mut opts,
            );
            let puts = self.persistent.as_ref()
                .filter(|_| self.view.cache && self.view.scale == 1 && frame.exact.len() <= u16::MAX as usize)
                .map(|cache| cache.plan_wave(screen, &frame.exact))
                .filter(|delta| !delta.is_empty());
            let bytes = frame.msg.len() + puts.as_ref().map_or(0, |d| 5 + 12 * d.puts.len());
            if bytes <= max_bytes || n == 1 {
                break (frame, puts);
            }
            // One unusually rich row can defeat any bytes/tile estimate.
            // Retry only the leading subset. A single tile always progresses.
            n = (n * target / bytes).clamp(1, n - 1);
        };
        let mut msg = frame.msg;
        if let Some(delta) = &puts {
            // Waves have no copies. Insert the section before rectangle 0.
            let mut header = Vec::with_capacity(5 + 12 * delta.puts.len());
            delta.write(&mut header);
            msg[16] |= FLAG_CACHE;
            msg.splice(HEADER..HEADER, header);
        }
        let bytes = msg.len();
        self.wave_retry = None;
        msg[11..15].copy_from_slice(&(started.elapsed().as_micros().min(u32::MAX as u128) as u32).to_le_bytes());
        self.wave = Some(Pending { drawn: frame.drawn, bytes, puts });
        if let Some(transport) = &self.transport {
            transport.offer(msg);
        } else {
            // A service's capture provider has a synchronous pipe, no TCP
            // handle. Reserve bytes until the browser's cumulative draw ACK.
            self.commit_wave(now);
            (self.tx)(Out::Binary(msg));
        }
        Some(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budget_includes_inflight_unsent_and_the_entire_next_wave() {
        let mut i = Info { min_rtt: Duration::from_millis(60), outstanding: 25_000, ..Info::default() };
        assert!(admits(Some(i), 500_000., None, 0, 12_000));
        assert!(!admits(Some(i), 500_000., None, 0, 14_000));
        i.rtt = Duration::from_millis(90);
        assert!(!admits(Some(i), 500_000., None, 0, 12_000));
        i.notsent = MAX_BYTES;
        assert!(!admits(Some(i), 500_000., None, 0, 1000));
        assert!(!admits(None, 500_000., Some(i.min_rtt), 30_000, 12_000));
    }
}
