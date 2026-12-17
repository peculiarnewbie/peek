//! Optional hints from a zoomed viewer. A hint can change encoding and
//! ordering only. Every changed tile still travels in its moving frame.
use super::*;

const GRID: usize = 16;
const MAX_PIXELS: usize = 512 * 1024;
const MAX_BYTES: usize = 96 * 1024;
// Beyond this, a single lossless region could tie up the link through
// several further interactions. Fall back to ordinary, smaller tile repairs.
const MAX_DETAIL_WIRE: Duration = Duration::from_millis(160);
const PULSE: Duration = Duration::from_millis(380);
const MAX_WAIT: Duration = Duration::from_millis(650);

#[derive(Clone, Copy)]
pub(super) struct Viewport {
    rect: Rect,
    until: Option<Instant>,
    // A pan can expose only a sliver of new content. Retain the last
    // exact patch until the next capture, even if the grid changes.
    pub(super) covered: Option<Rect>,
}

pub(super) struct Plan {
    rect: Rect,
    inline: usize,
    limit: usize,
}

pub(super) enum Delivery {
    Inline(Rect, Vec<u8>),
    Separate(Detail),
}

pub(super) struct Detail {
    rect: Rect,
    generation: u64,
    data: Vec<u8>,
}

impl Detail {
    pub(super) fn payload(self) -> (Rect, Vec<u8>) {
        (self.rect, self.data)
    }
}

impl Session {
    /// Keep the last hint across a change of network. Until a link measures
    /// below 80 Mbit/s, send the same frames as at fit.
    pub(super) fn effective_viewport(&self) -> Option<Viewport> {
        self.viewport.filter(|_| self.bw_bps.is_some_and(|b| b < FAST_LINK_BPS))
    }

    pub(super) fn set_viewport(
        &mut self,
        mon: usize,
        dims: (usize, usize),
        cells: Option<[u8; 4]>,
        drag: bool,
        now: Instant,
    ) {
        if !self.visible || mon != self.mon || dims != self.dims || self.viewport_waiting_for.is_some() {
            return;
        }
        self.cancel_wave(now);
        self.viewport = cells.and_then(|cells| {
            if self.view.scale != 1 || !self.view.lossless {
                return None;
            }
            let rect = region(dims, cells)?;
            let until = drag.then_some(now + PULSE);
            let covered = self.viewport.and_then(|v| v.covered);
            Some(Viewport { rect, until, covered })
        });
        if self.pending_detail.as_ref().is_some_and(|d| self.effective_viewport().is_none_or(|v| v.rect != d.rect)) {
            self.pending_detail = None;
        }
    }

    fn patch_budget(&self, now: Instant, window: Duration) -> usize {
        let queued = self.link_free.map_or(Duration::ZERO, |end| end.saturating_duration_since(now));
        let seconds = window.saturating_sub(queued).as_secs_f64();
        let bytes = self.bw_bps.map_or(0.0, |rate| rate * seconds);
        MAX_BYTES.min(bytes as usize)
    }

    /// An overview already covered all changes. A late patch can be
    /// discarded without rollback: its tiles are still due normal repair.
    pub(super) fn check_detail(&mut self, screen: &Screen, now: Instant) {
        if let Some(d) = &self.pending_detail
            && (self.effective_viewport().is_none_or(|v| v.rect != d.rect)
                || self.congested || self.quality_backoff > 0 || screen.generation != d.generation
                // Reprice only when sending is possible. Queued bytes can
                // drain between building the overview and the paced send.
                || (self.refine_room_at(now).is_some_and(|at| at <= now)
                    && d.data.len() > self.patch_budget(now, MAX_DETAIL_WIRE))
                || self.pending_copy.is_some() || self.has_motion())
        {
            self.pending_detail = None;
        }
    }
}

fn region((w, h): (usize, usize), cells: [u8; 4]) -> Option<Rect> {
    let [l, t, r, b] = cells.map(usize::from);
    if l >= r || t >= b || r > GRID || b > GRID || w == 0 || h == 0 {
        return None;
    }
    let (x, y) = (l * w / GRID, t * h / GRID);
    let rect = Rect { x, y, w: (r * w).div_ceil(GRID) - x, h: (b * h).div_ceil(GRID) - y };
    let area = rect.w * rect.h;
    (rect.w <= 16384 && rect.h <= 16384 && area <= MAX_PIXELS && area * 3 <= w * h).then_some(rect)
}

impl Viewport {
    pub(super) fn center(self) -> (usize, usize) {
        (self.rect.x + self.rect.w / 2, self.rect.y + self.rect.h / 2)
    }

    /// Prioritize a blurry tile only if some part visible now lies
    /// outside the last exact patch. The rest still needs normal repair.
    pub(super) fn needs_detail(self, t: usize, cols: usize) -> bool {
        let r = self.rect;
        if !intersects(r, t, cols) {
            return false;
        }
        let Some(p) = self.covered else { return true };
        let (x, y) = (t % cols * TILE, t / cols * TILE);
        x.max(r.x) < p.x || y.max(r.y) < p.y
            || (x + TILE).min(r.x + r.w) > p.x + p.w
            || (y + TILE).min(r.y + r.h) > p.y + p.h
    }

    /// Limit the extra wait before the first change to one moving-frame
    /// interval at the last measured rate. Count bytes still serializing,
    /// but not time spent waiting for the return ACK.
    pub(super) fn candidate(self, s: &Session, now: Instant) -> Option<Plan> {
        if s.congested || s.quality_backoff > 0 {
            return None;
        }
        let inline = s.patch_budget(now, MOVING_WIRE);
        let limit = s.patch_budget(now, MAX_DETAIL_WIRE);
        // Skip speculative compression when the last sharp picture suggests
        // a clear miss. The actual size still has to fit below.
        let pixels = self.rect.w * self.rect.h;
        let estimate = s.tile_bytes.unwrap_or(DEFAULT_TILE_BYTES) * pixels as f64 / (TILE * TILE) as f64;
        (limit > 0 && estimate <= 2.0 * limit as f64).then_some(Plan { rect: self.rect, inline, limit })
    }
}

fn intersects(r: Rect, tile: usize, cols: usize) -> bool {
    let (x, y) = (tile % cols * TILE, tile / cols * TILE);
    x < r.x + r.w && y < r.y + r.h && x + TILE > r.x && y + TILE > r.y
}

impl Plan {
    /// Consider only a broad repaint *after* subtracting atlas hits. A
    /// rejected patch leaves the normal encoder and its cache state intact.
    pub(super) fn encode(self, screen: &Screen, tiles: &[bool]) -> Option<Delivery> {
        let r = self.rect;
        if tiles.iter().filter(|&&on| on).count() * 2 <= tiles.len()
            || !tiles.iter().enumerate().any(|(t, &on)| on && intersects(r, t, screen.cols))
        {
            return None;
        }
        // Avoid speculative compression of large photographic regions.
        // A missed opportunity just uses the ordinary moving frame.
        if r.w * r.h * 3 > MAX_BYTES
            && ![(1, 1), (1, 3), (2, 2), (3, 1), (3, 3)].iter().any(|&(i, j)| {
                let t = (r.y + r.h * j / 4) / TILE * screen.cols + (r.x + r.w * i / 4) / TILE;
                looks_flat(screen, t)
            })
        {
            return None;
        }
        let all = vec![true; tiles.len()];
        let (_, data) = encode_lossless(screen, self.rect, 1, &all);
        if data.len() <= self.inline {
            Some(Delivery::Inline(r, data))
        } else if data.len() <= self.limit && data.len() + HEADER + 13 <= waves::MAX_BYTES {
            Some(Delivery::Separate(Detail { rect: r, generation: screen.generation, data }))
        } else {
            None
        }
    }
}

impl Session {
    /// The timer and the sender use the same per-tile deadlines. A slow
    /// link can defer background repairs while dragging if there is more
    /// than one budget of work queued. Release, a lost pulse or a drained
    /// queue all restore the ordinary schedule. Live motion still goes first.
    pub(super) fn viewport_deadlines(&self, now: Instant) -> impl Iterator<Item = (usize, Instant)> + '_ {
        let viewport = self.effective_viewport();
        let until = viewport.and_then(|v| v.until).filter(|&end| {
            end > now && {
                let budget = self.refine_budget();
                budget != usize::MAX && (self.in_flight() > 0 || self.tiles.refine_deadlines(Duration::ZERO).nth(budget).is_some())
            }
        });
        let hold = self.large_motion_hold_until();
        self.tiles.refine_deadlines(self.refine_after()).map(move |(t, ordinary)| {
            let mut due = ordinary;
            if let Some(end) = until
                && viewport.is_some_and(|v| !v.needs_detail(t, self.tiles.cols))
            {
                // Bound only the extra wait for a release. Live motion
                // and a low frame-rate limit keep their ordinary priority.
                due = due.max(end.min(self.tiles.changed_at[t] + MAX_WAIT));
            }
            (t, hold.map_or(due, |h| h.max(due)))
        })
    }

    pub(super) fn viewport_repairs(&self, screen: &Screen, now: Instant) -> Option<(Vec<bool>, Pass)> {
        let viewport = self.effective_viewport();
        let mut expired = Vec::new();
        let mut visible = Vec::new();
        let mut background = Vec::new();
        for (t, due) in self.viewport_deadlines(now) {
            if due <= now {
                if self.tiles.changed_at[t] + MAX_WAIT <= now {
                    expired.push(t);
                } else if viewport.is_some_and(|v| v.needs_detail(t, self.tiles.cols)) {
                    visible.push(t);
                } else {
                    background.push(t);
                }
            }
        }
        if expired.is_empty() && visible.is_empty() && background.is_empty() {
            return None;
        }
        let budget = self.refine_budget();
        // Keep ordinary whole rows. A photographic border must use VP8L
        // instead of JPEG, so count its raw RGB size against the wire
        // target even if that means splitting a row. Always make progress.
        let price_edges = budget != usize::MAX && !self.detail_edges.is_empty();
        let target = self.refine_target();
        let typical = self.tile_bytes.unwrap_or(DEFAULT_TILE_BYTES).max(1.0);
        let mut bytes = 0.0;
        let mut photo = false;
        let mut selected = vec![false; self.tiles.dirty.len()];
        let mut count = 0;
        'groups: for group in [expired, visible, background] {
            if count >= budget {
                break;
            }
            let take = self.tiles.rows_within(&group, budget - count);
            if count > 0 && take > budget - count {
                break;
            }
            for &t in &group[..take] {
                if price_edges {
                    let forced = self.detail_edges[t] && !looks_flat(screen, t);
                    let cost = if forced { typical.max((3 * TILE * TILE) as f64) } else { typical };
                    photo |= forced;
                    if photo && bytes > 0.0 && bytes + cost > target {
                        break 'groups;
                    }
                    bytes += cost;
                }
                selected[t] = true;
                count += 1;
            }
            if take < group.len() {
                break;
            }
        }
        (count > 0).then_some((selected, Pass::Refine))
    }
}

pub(super) fn exclude_clean_edges(edges: &[bool], requested: &[bool], covered: &mut [bool]) -> bool {
    let mut changed = false;
    for (t, &edge) in edges.iter().enumerate() {
        if edge && !requested[t] && covered[t] {
            covered[t] = false;
            changed = true;
        }
    }
    changed
}

/// Only fully covered tiles are eligible for an exact cache put. A later
/// repair of a partial border must preserve the pixels already sent exactly.
pub(super) fn mark(s: &Screen, r: Rect, pending: &[bool], drawn: &mut [bool], exact: &mut Vec<bool>, edges: &mut Vec<bool>) {
    exact.resize(drawn.len(), false);
    edges.resize(drawn.len(), false);
    let (right, bottom) = (r.x + r.w, r.y + r.h);
    for row in r.y / TILE..bottom.div_ceil(TILE) {
        for col in r.x / TILE..right.div_ceil(TILE) {
            let t = row * s.cols + col;
            if col * TILE >= r.x
                && row * TILE >= r.y
                && ((col + 1) * TILE).min(s.width) <= right
                && ((row + 1) * TILE).min(s.height) <= bottom
            {
                drawn[t] = true;
                exact[t] = true;
            } else if drawn[t] || pending[t] {
                // The overview can skip a tile still owed an older repair.
                // This patch has just made part of that tile exact as well.
                edges[t] = true;
            }
        }
    }
}
