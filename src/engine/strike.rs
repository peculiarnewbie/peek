//! A hint locates a small search area, never a rectangle to send. Save the
//! previous pixels only there, before Screen::update overwrites them. Use
//! the real post-damage tile mask and normalized pixels for the final test.
use super::*;

const RECENT: Duration = Duration::from_millis(250);
const CARET_MEMORY: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
pub enum Input {
    Pointer { x: f64, y: f64, down: bool },
    Typing,
    Scroll,
}

#[derive(Clone, Copy)]
struct Anchor {
    x: usize,
    y: usize,
    at: Instant,
}

#[derive(Default)]
pub(super) struct Focus {
    pointer: Option<Anchor>,
    click: Option<Anchor>,
    caret: Option<Anchor>,
    typing: Option<Instant>,
    before: Vec<Previous>,
    strike: Option<(u64, Rect)>,
    until: Option<Instant>,
}

struct Previous {
    tile: usize,
    bytes: Vec<u8>,
}

impl Focus {
    pub(super) fn active(&self, now: Instant) -> bool {
        self.until.is_some_and(|at| now <= at)
    }

    pub(super) fn input(&mut self, input: Input, (w, h): (usize, usize), now: Instant) {
        self.until = Some(now + RECENT);
        match input {
            Input::Pointer { x, y, down } if w > 0 && h > 0 => {
                let pixel = |v: f64, n| ((v.clamp(0., 1.) * n as f64) as usize).min(n - 1);
                self.pointer = Some(Anchor { x: pixel(x, w), y: pixel(y, h), at: now });
                if down {
                    self.click = self.pointer;
                    self.typing = None;
                }
            }
            Input::Typing => self.typing = Some(now),
            Input::Scroll => {
                self.until = None;
                self.caret = None;
                self.strike = None;
            }
            _ => {}
        }
    }

    pub(super) fn point(&self, now: Instant) -> Option<(usize, usize)> {
        let typing = self.typing.is_some_and(|at| now.saturating_duration_since(at) <= CARET_MEMORY);
        let focus = if typing { self.caret.or(self.pointer) } else { self.pointer.or(self.caret) };
        focus.map(|a| (a.x, a.y))
    }

    // Small adjacent edits (including a caret blink without a key event)
    // supply a spatial anchor without arming eligibility on their own; real
    // user input must arm `until`.
    pub(super) fn learn(&mut self, tiles: &[bool], cols: usize, now: Instant) {
        let Some(a) = tiles.iter().position(|&on| on) else { return };
        let b = tiles.iter().rposition(|&on| on).unwrap();
        if (a % cols).abs_diff(b % cols) <= 1 && b / cols - a / cols <= 1 {
            self.caret = Some(Anchor { x: (a % cols + b % cols + 1) * TILE / 2, y: (a / cols + b / cols + 1) * TILE / 2, at: now });
        }
    }
}

fn neighbors(t: usize, screen: &Screen) -> impl Iterator<Item = usize> + '_ {
    let (x, y) = (t % screen.cols, t / screen.cols);
    (y.saturating_sub(1)..=(y + 1).min(screen.rows - 1))
        .flat_map(move |row| (x.saturating_sub(1)..=(x + 1).min(screen.cols - 1)).map(move |col| row * screen.cols + col))
}

impl Session {
    pub(super) fn watch_input(&mut self, screen: &Screen, px: &Pixels<'_>, now: Instant) {
        self.focus.before.clear();
        if !self.wave_mode()
            || !self.focus.active(now)
            || !self.visible
            || self.dims != (px.width, px.height)
            || self.canvas_gen != Some(screen.generation)
            || (screen.width, screen.height) != self.dims
            || screen.cols == 0
            || self.pending_copy.is_some()
        {
            return;
        }
        let f = &mut self.focus;
        let recent = |a: &Anchor| now.saturating_duration_since(a.at) <= RECENT;
        let typing = f.typing.is_some_and(|at| now.saturating_duration_since(at) <= RECENT);
        let caret = f.caret.filter(|a| recent(a) || (typing && now.saturating_duration_since(a.at) <= CARET_MEMORY));
        let click = f.click.filter(recent);
        let pointer = f.pointer.filter(recent);
        let anchors = if typing { [caret, click, pointer] } else { [click, pointer, caret] };
        let mut visited = [usize::MAX; 3];
        for (i, a) in anchors.into_iter().flatten().enumerate() {
            let center = (a.y / TILE).min(screen.rows - 1) * screen.cols + (a.x / TILE).min(screen.cols - 1);
            if visited[..i].contains(&center) {
                continue;
            }
            visited[i] = center;
            // Most moves miss. Compare in place and retain at most two
            // candidate tiles per anchor, even over full-screen video.
            let mut count = 0;
            for tile in std::iter::once(center).chain(neighbors(center, screen).filter(|&t| t != center)) {
                if f.before.iter().any(|p| p.tile == tile) {
                    continue;
                }
                let r = screen.tile_box(tile % screen.cols, tile / screen.cols);
                let old = |y| &screen.buf[(y * screen.width + r.x) * 4..][..r.w * 4];
                if (r.y..r.y + r.h).all(|y| same_pixels(old(y), &source_row(px, y)[r.x * 4..][..r.w * 4], px.swap_rb)) {
                    continue;
                }
                let mut bytes = Vec::with_capacity(r.w * r.h * 4);
                for y in r.y..r.y + r.h {
                    bytes.extend_from_slice(old(y));
                }
                f.before.push(Previous { tile, bytes });
                count += 1;
                if count == 2 {
                    break;
                }
            }
        }
    }

    pub(super) fn locate_strike(&mut self, screen: &Screen) {
        let f = &mut self.focus;
        f.strike = None;
        let before = std::mem::take(&mut f.before);
        if before.is_empty()
            || self.pending_copy.is_some()
            || self.tiles.dirty.contains(&true)
            || screen.changed.iter().filter(|&&on| on).nth(16).is_none()
        {
            return;
        }
        let changed = |t: &usize| screen.changed[*t];
        for p in &before {
            if !changed(&p.tile) {
                continue;
            }
            let mut adjacent = neighbors(p.tile, screen).filter(|&t| t != p.tile && changed(&t));
            let other = adjacent.next();
            if adjacent.next().is_some()
                || other.is_some_and(|t| {
                    !before.iter().any(|b| b.tile == t) || neighbors(t, screen).any(|n| n != p.tile && n != t && changed(&n))
                })
            {
                continue;
            }
            let (mut left, mut top, mut right, mut bottom) = (screen.width, screen.height, 0, 0);
            for prev in before.iter().filter(|b| b.tile == p.tile || Some(b.tile) == other) {
                let r = screen.tile_box(prev.tile % screen.cols, prev.tile / screen.cols);
                for (dy, old) in prev.bytes.chunks_exact(r.w * 4).enumerate() {
                    let y = r.y + dy;
                    let new = &screen.buf[(y * screen.width + r.x) * 4..][..old.len()];
                    if same_pixels(old, new, false) {
                        continue;
                    }
                    for (dx, (a, b)) in old.as_chunks::<4>().0.iter().zip(new.as_chunks::<4>().0).enumerate() {
                        if a[..3] != b[..3] {
                            left = left.min(r.x + dx);
                            right = right.max(r.x + dx + 1);
                            top = top.min(y);
                            bottom = bottom.max(y + 1);
                        }
                    }
                }
            }
            if right > left && (right - left) * (bottom - top) <= TILE * TILE {
                f.strike = Some((screen.generation, Rect { x: left, y: top, w: right - left, h: bottom - top }));
                break;
            }
        }
    }

    /// A partial patch never populates the atlas or completes an older
    /// repair. Guard it against coalescing into the following moving JPEG.
    pub(super) fn first_strike(&mut self, screen: &Screen, now: Instant) -> Option<Vec<u8>> {
        let (generation, mut r) = self.focus.strike.take()?;
        if !self.wave_mode()
            || !self.focus.active(now)
            || generation != screen.generation
            || self.dims != (screen.width, screen.height)
            || self.moving_ready_at().is_some_and(|at| at > now)
            || self.in_flight() >= PACED_MAX_INFLIGHT - 1
        {
            return None;
        }
        let scale = self.view.scale;
        if scale == 2 {
            let end = |x: usize, n: usize| (x + n).next_multiple_of(2);
            let (right, bottom) = (end(r.x, r.w).min(screen.width), end(r.y, r.h).min(screen.height));
            r.x &= !1;
            r.y &= !1;
            r.w = right - r.x;
            r.h = bottom - r.y;
        }
        if let Some(pending) = &self.pending_copy {
            // A copy in the background must still read its original pixels,
            // and must not undo this edit when it lands.
            for op in &pending.copies {
                let c = op.copy;
                let overlaps = |x, y| x < r.x + r.w && r.x < x + c.w && y < r.y + r.h && r.y < y + c.h;
                if overlaps(c.src_x, c.src_y) || overlaps(c.dst_x, c.dst_y) {
                    return None;
                }
            }
        }
        // Diagonal edits can enclose unchanged pixels. Encode the gap
        // verbatim too, never the photo placeholder colour.
        let (at, bytes) = encode_lossless(screen, r, scale, &vec![true; screen.changed.len()]);
        if bytes.len() > 8 * 1024 {
            return None;
        }
        self.detail_edges.resize(self.tiles.dirty.len(), false);
        for y in r.y / TILE..(r.y + r.h).div_ceil(TILE) {
            for x in r.x / TILE..(r.x + r.w).div_ceil(TILE) {
                let t = y * screen.cols + x;
                if self.tiles.dirty[t] {
                    self.tiles.dirty[t] = false;
                    let tb = screen.tile_box(x, y);
                    let covers = r.x <= tb.x && r.y <= tb.y && r.x + r.w >= tb.x + tb.w && r.y + r.h >= tb.y + tb.h;
                    if self.tiles.lossy[t] || !covers {
                        self.detail_edges[t] = true;
                    }
                }
            }
        }
        // Track typing as it advances, without arming another strike
        // indefinitely from motion alone.
        self.focus.caret = Some(Anchor { x: r.x + r.w / 2, y: r.y + r.h / 2, at: now });
        self.seq = self.seq.wrapping_add(1);
        Some(wire_message(screen, scale, self.view.quality.moving(), FLAG_LOSSLESS, self.seq, &[], None, &[(at, FMT_WEBP, bytes)]))
    }
}
