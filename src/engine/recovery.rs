//! A quarter-size motion frame may never reach the normal throughput
//! sampling threshold. After prompt draws, try one real frame one step up.
//! Never pad the stream or change the viewer's requested canvas size.
use super::*;
use crate::tcp_tune::Info;

const COOLDOWN: Duration = Duration::from_millis(800);
const PROMPT: Duration = Duration::from_millis(35);
const SAMPLE_INTERVAL: Duration = Duration::from_millis(100);
const MAX_PROBE: usize = 64 * 1024;

#[derive(Default)]
pub(super) struct Recovery {
    last_sample: Option<Instant>,
    delivery_rate: Option<u64>,
    prompt: u8,
    fail_streak: u8,
    last_probe: Option<Instant>,
    outstanding: Option<(u32, bool)>,
}

impl Session {
    pub(super) fn kernel_sample(&mut self, info: Info) {
        let Some(rate) = info.delivery_rate else { return };
        // A cached high sample can survive a route change. Do not feed it
        // to the EWMA repeatedly. A loopback proxy also measures only the
        // first hop, not the path responsible for the remote draw time.
        if self.recovery.delivery_rate.replace(rate) == Some(rate)
            || (info.min_rtt < Duration::from_millis(1) && self.min_rtt.get().is_some_and(|b| b > Duration::from_millis(10)))
        {
            return;
        }
        let rate = rate as f64;
        if info.app_limited && self.bw_bps.is_none_or(|bw| rate <= bw) {
            return;
        }
        if self.bw_bps.is_some_and(|bw| rate > bw) && info.queue() > PROMPT {
            return;
        }
        // Limit the effect of an ACK-compressed sample. A real probe draw
        // can independently confirm a larger step.
        let sample = self.bw_bps.map_or(rate, |bw| rate.min(4. * bw));
        self.bw_bps = Some(ewma(self.bw_bps, sample));
    }

    pub(super) fn recovery_ack(&mut self, sent: Sent, now: Instant, excess: Duration) {
        let (probe, to_requested) = match self.recovery.outstanding {
            Some((seq, req)) if seq == sent.seq => (true, req),
            _ => (false, false),
        };
        if self.recovery.outstanding.is_some_and(|(seq, _)| sent.seq.wrapping_sub(seq) as i32 >= 0) {
            self.recovery.outstanding = None;
        }
        if sent.pass != Pass::Moving || sent.behind_fresh {
            return;
        }
        let mut clean = excess <= PROMPT;
        if probe || self.recovery.last_sample.is_none_or(|at| now.saturating_duration_since(at) >= SAMPLE_INTERVAL) {
            self.recovery.last_sample = Some(now);
            if let Some(info) = self.tcp_info() {
                clean &= info.queue() <= PROMPT && info.notsent == 0;
                self.kernel_sample(info);
            }
        }
        self.recovery.prompt = if clean { self.recovery.prompt.saturating_add(1) } else { 0 };
        if self.recovery.prompt >= 3 && excess <= Duration::from_millis(5) {
            self.recovery.fail_streak = 0;
        }
        if !probe {
            return;
        }
        if !clean {
            self.recovery.fail_streak = self.recovery.fail_streak.saturating_add(1).min(2);
            return;
        }
        self.recovery.fail_streak = 0;

        // Even a sub-12 KiB probe demonstrates a lower bound, including
        // when it set a new minimum. Never infer a faster rate from ACK
        // compression behind an earlier draw.
        let span = excess.max(BW_MIN_WIRE);
        let rate = sent.bytes as f64 / span.as_secs_f64();
        self.bw_bps = Some(self.bw_bps.map_or(rate, |bw| bw.max(rate)));
        // Do not override quality hysteresis on a slow or failed probe.
        // A larger picture delivered within the normal motion budget is
        // positive evidence that the smaller scale is no longer required;
        // keep one step of backoff until the requested scale is confirmed,
        // and allow the next upward step without waiting a full failure cooldown.
        if span <= MOVING_WIRE {
            if !to_requested {
                self.recovery.last_probe = None;
            }
            if self.quality_backoff > 0 {
                self.quality_backoff = 0;
                self.last_recover_at = Some(now);
                self.diag.why = Some("probe");
                self.clear_since = None;
            }
        }
    }

    pub(super) fn scale_probe(
        &mut self,
        screen: &Screen,
        tiles: &[bool],
        dirty: usize,
        factor: usize,
        quality: u8,
        now: Instant,
    ) -> Option<(Frame, usize)> {
        let requested = self.view.scale * if self.view.soft { 2 } else { 1 };
        let cooldown = COOLDOWN * (1u32 << self.recovery.fail_streak.min(2));
        if !self.view.auto_scale || factor <= requested || dirty < MOTION_SAMPLE_TILES
            || self.congested || self.recovery.prompt < 2 || self.recovery.outstanding.is_some()
            // next_frame has reserved this picture's sequence number.
            // A long RTT can keep earlier draws unacknowledged forever
            // under continuous motion. Allow them only once paced bytes
            // have drained, with at most one small window outstanding.
            || (self.in_flight() != 1 && (self.inflight_bytes >= SMALL_INFLIGHT_BYTES
                || self.link_free.is_none_or(|free| free > now)))
            || self.recovery.last_probe.is_some_and(|at| now.saturating_duration_since(at) < cooldown)
        {
            return None;
        }
        if self.tcp_info().is_some_and(|i| i.queue() > PROMPT || i.notsent != 0 || i.outstanding > 4096) {
            self.recovery.prompt = 0;
            return None;
        }
        let factor = factor / 2;
        let budget = self.bw_bps.map_or(MAX_PROBE, |bw| (bw * 0.1) as usize).clamp(16 * 1024, MAX_PROBE);
        if self.motion_tile_bytes(factor.trailing_zeros() as usize).is_some_and(|b| b * dirty as f64 > 2. * budget as f64) {
            return None;
        }
        // Do not touch template or cache state until the encoded size is
        // known. Over budget, the caller builds the normal smaller frame.
        let flags = if factor > self.view.scale { FLAG_SOFT } else { 0 };
        let mut edges = self.detail_edges.clone();
        let mut opts = FrameOpts {
            edges: (!edges.is_empty()).then_some(&mut edges),
            webp_lossy: self.view.webp && webp_lossy::AVAILABLE,
            ..FrameOpts::default()
        };
        let frame = frame_message_with_factor(screen, tiles, self.view.scale, factor, quality, flags, self.seq, &[], &mut opts);
        if frame.msg.len() > budget {
            self.recovery.last_probe = Some(now);
            return None;
        }
        self.recovery.last_probe = Some(now);
        self.recovery.prompt = 0;
        self.detail_edges = edges;
        self.recovery.outstanding = Some((self.seq, factor <= requested));
        Some((frame, factor))
    }
}
