//! The capture and encode loop.
//!
//! One thread owns the screen buffers and every session's "what does this
//! client still need" state. It only captures while at least one client tab
//! is visible; otherwise it sleeps on its command channel.
//!
//! The screen is cut into 64-pixel tiles. Each captured frame is compared
//! against the previous one tile by tile, changed tiles are merged into
//! rectangles, and each rectangle is sent as a JPEG. With the "lossless"
//! setting, tiles that look like text or flat UI go out as lossless WebP
//! instead, and only photo-like tiles as JPEG.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use jpeg_encoder::{
    ChromaSubsamplingMethod, ColorType, Encoder, ImageBuffer, JpegColorType, SamplingFactor, rgb_to_ycbcr,
};
use rayon::prelude::*;

use crate::cache::{self, CacheDelta, CacheOp, TileCache};
use crate::palette;
use crate::platform::{self, Capture, DamageRect, Pixels};
use crate::screen::{Shared, Sink};
use crate::webp;
use crate::webp_lossy;

pub(crate) mod opfs_cache;
mod recovery;
mod strike;
mod viewport;
mod waves;
pub use strike::Input;

/// Tile edge in pixels. A multiple of 16 so JPEG blocks line up at the seams.
pub const TILE: usize = 64;
/// Frames sent but not yet drawn by the client while large frames are in
/// flight. Bounds latency on slow links.
const MAX_INFLIGHT: u32 = 2;
/// Frames in flight allowed on a healthy link while what is in flight is
/// small (typing, hovers), so high-RTT links do not stutter in 2-frame bursts.
const MAX_INFLIGHT_SMALL: u32 = 4;
/// In-flight bytes below which `MAX_INFLIGHT_SMALL` applies.
const SMALL_INFLIGHT_BYTES: usize = 32 * 1024;
/// Excess send-to-ack delay above the session's baseline RTT that signals TCP
/// queueing (drops to 1 in-flight frame and steps down moving JPEG quality)
/// and the threshold where the pipe is clear again.
const CONGESTED_EXCESS: Duration = Duration::from_millis(100);
const CLEAR_EXCESS: Duration = Duration::from_millis(50);
/// Excess delay that counts as a whole congested streak on its own.
const SEVERE_EXCESS: Duration = Duration::from_millis(250);
/// Consecutive congested acks needed before shrinking in-flight / quality.
const CONGESTED_STREAK: u8 = 2;
/// Consecutive burst acks with sustained queueing (`CLEAR_EXCESS..CONGESTED_EXCESS`)
/// before stepping moving quality down proactively, before queues drop packets.
const MODERATE_STREAK: u8 = 4;
/// Healthy time required before stepping backed-off moving quality back up.
const BACKOFF_RECOVER: Duration = Duration::from_millis(1500);
/// Ceiling on recovery hold when stepping back up repeatedly re-triggers congestion.
const BACKOFF_RECOVER_MAX: Duration = Duration::from_secs(16);
/// Window after a recovery within which another congestion event counts as
/// flapping (doubling the recovery hold), and healthy time at backoff 0 to reset it.
const BACKOFF_FLAP_WINDOW: Duration = Duration::from_secs(10);
/// Minimum frame size considered a bandwidth burst for quality backoff and
/// throughput samples.
const LARGE_FRAME_BYTES: usize = 12 * 1024;
/// Frames this small can slip through a queue of large ones, so their clean
/// acks say nothing about whether the queue has drained.
const TINY_FRAME_BYTES: usize = 8 * 1024;
/// Without congested acks for this long, tiny frames' clean acks count again.
const CLEAN_HOLD: Duration = Duration::from_millis(400);
/// A frame expected to take this long on the wire at the measured
/// throughput counts as a bandwidth burst whatever its size.
const SLOW_WIRE: Duration = Duration::from_millis(50);
/// Wire times below this are too short to measure throughput from; such
/// samples may only raise the estimate.
const BW_MIN_WIRE: Duration = Duration::from_millis(5);
/// Weight of a new sample in the throughput and bytes-per-tile averages.
const EWMA_GAIN: f64 = 0.25;
/// The baseline RTT is the minimum over two buckets of this length, so it
/// follows a client that roams onto a slower path.
const MIN_RTT_BUCKET: Duration = Duration::from_secs(10);
/// Sent frames remembered for ack bookkeeping (a power of two).
const SENT_RING: usize = 16;
/// Beyond `max_inflight`, another frame may go once the link, at its
/// measured throughput, will have delivered what is in flight within this,
/// so frames follow each other without a round trip between them and
/// without a queue building up.
const PACE_LEAD: Duration = Duration::from_millis(20);
/// How long a moving frame may take on the wire before its own size counts
/// as queueing: a frame's time at `MOTION_FPS`.
const MOVING_WIRE: Duration = Duration::from_millis(1000 / MOTION_FPS);
/// Most frames in flight that pacing allows (`SENT_RING` keeps their acks).
const PACED_MAX_INFLIGHT: u32 = 12;
/// Moving frames go at full size while the measured link carries this many
/// a second of them, else at half size while it carries as many of those,
/// else at quarter size (in Auto resolution): smooth motion first, and
/// sharpness once still.
const MOTION_FPS: u64 = 30;
/// How many times fewer bytes a tile takes at half the size, until measured.
const HALVING_SHRINK: f64 = 3.0;
/// Fewest tiles a moving frame needs for its bytes per tile to count.
const MOTION_SAMPLE_TILES: usize = 16;
/// Stillness needed before blurry regions are re-sent sharply. Short, so
/// text is back to full sharpness soon after a scroll stops: sharpening
/// only goes when the link has room, after a capture that shows the region
/// still, and a piece of it never holds up motion for long.
const REFINE_AFTER: Duration = Duration::from_millis(50);
/// Throughput (bytes/s) from which a healthy link sharpens in one frame.
const FAST_LINK_BPS: f64 = 10_000_000.0;
/// Otherwise a refine frame is sized to about this much wire time, within
/// these bounds: what motion that starts again may have to wait for.
const REFINE_WIRE_SECS: f64 = 0.05;
const REFINE_MIN_BYTES: f64 = 24_000.0;
const REFINE_MAX_BYTES: f64 = 200_000.0;
/// Sharp bytes per tile assumed before any sharp frame has been sent.
const DEFAULT_TILE_BYTES: f64 = 1800.0;
/// Fewest tiles a refine chunk takes.
const MIN_REFINE_TILES: usize = 16;
/// Hold off sharpening background tiles while full-screen motion (video,
/// full-screen scroll) is actively arriving, so Refine never causes mid-video
/// dips (video at 15 fps or more has shorter gaps than this) yet still snaps
/// sharp right after pausing.
const LARGE_MOTION_REFINE_HOLD: Duration = Duration::from_millis(80);
/// Short capture wait when there is no way to interrupt the OS call.
const ACQUIRE_WAIT: Duration = Duration::from_millis(10);
#[cfg(target_os = "linux")]
const WAYLAND_WAIT: Duration = Duration::from_secs(1);
#[cfg(windows)]
const INPUT_POLL: Duration = Duration::from_millis(33);
/// With nobody watching for this long, capture resources are released.
const IDLE_RELEASE: Duration = Duration::from_secs(5);
/// A client that has not acknowledged anything for this long is treated as
/// severely congested. A viewer that detects a decode failure reconnects.
const STALL: Duration = Duration::from_secs(8);
/// Pause between attempts while capture is failing (lock screen, UAC prompt).
const RETRY: Duration = Duration::from_millis(300);
/// Past this many rectangles per frame, fall back to coarser ones.
const MAX_RECTS: usize = 48;
/// Tall rectangles are split into pieces this high and encoded in parallel.
const CHUNK_ROWS: usize = 256;
/// Maximum worker threads for tile diffing and parallel JPEG/WebP encoding.
/// Enough for full-screen chunks without waking dozens of threads on high-core
/// machines and competing with foreground games.
const MAX_ENCODE_THREADS: usize = 6;
/// Scroll detection looks no further unless at least this many tiles
/// changed (on one sampled row each), over at least `SCROLL_MIN_ROWS` tile
/// rows: typing, a blinking cursor or a hover costs one sparse probe.
const SCROLL_MIN_TILES: usize = 16;
const SCROLL_MIN_ROWS: usize = 4;
/// A move the OS reports is checked only from this many pixels up.
const SCROLL_MIN_MOVE_AREA: usize = 16 * TILE * TILE;
/// A row signature occurring in more than this many rows is too repetitive to vote.
const SCROLL_MAX_MATCHES: usize = 4;
/// Matching row signatures required in a strip before checking a vertical displacement.
const SCROLL_MIN_VOTES: usize = 4;
/// Per-channel RGB tolerance and max outlier share (per mille) for fuzzy scroll fallback
/// (recovers Chromium subpixel/ClearType smooth-scroll frames; fuzzy tiles still refine sharp).
const SCROLL_FUZZY_TOL: u8 = 4;
const SCROLL_FUZZY_MAX_BAD_PM: usize = 5;
/// A copy is sent only if it saves at least this many changed tiles, and
/// at least this share (in percent) of those changed in its region.
const SCROLL_MIN_COPIED: usize = 12;
const SCROLL_MIN_SHARE: usize = 35;
/// More copies than this in one scroll go out as tiles instead.
const SCROLL_MAX_COPIES: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Quality {
    Lowest,
    Low,
    Med,
    High,
}

impl Quality {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "lowest" => Some(Self::Lowest),
            "low" => Some(Self::Low),
            "med" => Some(Self::Med),
            "high" => Some(Self::High),
            _ => None,
        }
    }

    /// As `parse` takes it.
    fn name(self) -> &'static str {
        match self {
            Self::Lowest => "lowest",
            Self::Low => "low",
            Self::Med => "med",
            Self::High => "high",
        }
    }

    /// Quality index (0 = Lowest .. 3 = High).
    fn level(self) -> u8 {
        match self {
            Self::Lowest => 0,
            Self::Low => 1,
            Self::Med => 2,
            Self::High => 3,
        }
    }

    /// Step down by `steps` levels for moving-frame congestion backoff,
    /// clamping at `Lowest` (still/refine quality is never reduced).
    fn backoff(self, steps: u8) -> Self {
        match self.level().saturating_sub(steps) {
            0 => Self::Lowest,
            1 => Self::Low,
            2 => Self::Med,
            _ => Self::High,
        }
    }

    /// JPEG quality while the region is changing.
    fn moving(self) -> u8 {
        match self {
            Self::Lowest => 30,
            Self::Low => 45,
            Self::Med => 70,
            Self::High => 85,
        }
    }

    /// JPEG quality, and whether to keep full colour resolution, once the
    /// region has settled.
    fn still(self) -> (u8, bool) {
        match self {
            Self::Lowest => (65, false),
            Self::Low => (75, false),
            Self::Med => (90, true),
            Self::High => (95, true),
        }
    }
}

/// Something for a session's socket to send.
pub enum Out {
    Text(String),
    Binary(Vec<u8>),
}

/// How a client wants to be sent the screen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct View {
    pub mon: usize,
    pub quality: Quality,
    /// 1 = full resolution, 2 = half.
    pub scale: usize,
    /// Client chose Auto resolution: allow adaptive quarter-res / q20 motion
    /// under congestion rather than holding explicit Full/Half sharpness.
    pub auto_scale: bool,
    /// Frames per second at most; 0 = as fast as the host captures.
    pub fps: u32,
    /// Send changing regions at half this resolution; they are re-sent at
    /// full resolution once still.
    pub soft: bool,
    /// Send text and flat UI losslessly (WebP), so it needs no sharp
    /// re-send; photo-like regions still go out as JPEG.
    pub lossless: bool,
    /// The client can copy part of its canvas to elsewhere in it
    /// (`FLAG_COPY`), so scrolled content need not be sent again.
    pub copy: bool,
    /// The client wants `stat` messages (`Session::send_stat`).
    pub stat: bool,
    /// Client supports self-priming stripped JPEGs (`FMT_JPEG_STRIPPED = 2`).
    pub strip: bool,
    /// Client supports batched palette+raw-deflate tiles (`FMT_PALETTE = 3`).
    pub pal: bool,
    /// Client supports the tile-hash LRU cache (`FLAG_CACHE = 32`).
    pub cache: bool,
    /// Client allows lossy WebP (`FMT_WEBP = 1`) for moving frames.
    pub webp: bool,
}

/// A partial update to a [`View`]; `None` keeps the current value.
#[derive(Default)]
pub struct ViewChange {
    pub mon: Option<usize>,
    pub quality: Option<Quality>,
    pub scale: Option<usize>,
    pub auto_scale: Option<bool>,
    pub fps: Option<u32>,
    pub soft: Option<bool>,
    pub lossless: Option<bool>,
    pub copy: Option<bool>,
    pub stat: Option<bool>,
    pub strip: Option<bool>,
    pub pal: Option<bool>,
    pub cache: Option<bool>,
    pub webp: Option<bool>,
}

pub enum Cmd {
    Inventory { id: u64, mirror: Option<Box<opfs_cache::Mirror>> },
    Add { id: u64, tx: Sink, view: View, visible: bool, pcache: u8, transport: Option<Arc<crate::screen::Transport>> },
    WaveStarted { id: u64, seq: u32, bytes: usize },
    Remove { id: u64 },
    Ack { id: u64, seq: u32, net: Option<[u32; 3]> },
    Input { id: u64, input: Input, at: Instant },
    Visible { id: u64, visible: bool },
    Viewport { id: u64, mon: usize, w: usize, h: usize, r: Option<[u8; 4]>, drag: bool },
    Configure { id: u64, change: ViewChange },
}

/// Part of the screen that moved since the previous capture: the pixels at
/// `dst` were at `src`, in screen pixels. `dst` is on tile boundaries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CopyRect {
    src_x: usize,
    src_y: usize,
    dst_x: usize,
    dst_y: usize,
    w: usize,
    h: usize,
}

impl CopyRect {
    /// The tiles `dst` covers (it is tile-aligned, clipped to the screen).
    fn dst_tiles(&self) -> TileRect {
        TileRect {
            c0: self.dst_x / TILE,
            r0: self.dst_y / TILE,
            c1: (self.dst_x + self.w).div_ceil(TILE),
            r1: (self.dst_y + self.h).div_ceil(TILE),
        }
    }

    /// Whether a canvas shrunk by `scale` can do this copy pixel for pixel:
    /// both corners on whole canvas pixels, and a size that divides evenly,
    /// unless both ends lie on the same odd screen edge.
    fn fits(&self, scale: usize, width: usize, height: usize) -> bool {
        scale == 1
            || ([self.src_x, self.src_y, self.dst_x, self.dst_y].iter().all(|v| v.is_multiple_of(scale))
                && (self.w.is_multiple_of(scale) || (self.dst_x + self.w == width && self.src_x + self.w == width))
                && (self.h.is_multiple_of(scale) || (self.dst_y + self.h == height && self.src_y + self.h == height)))
    }
}

/// One canvas copy operation within a detected scroll.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CopyOp {
    copy: CopyRect,
    /// `dst = src + (dx, dy)`.
    dx: isize,
    dy: isize,
    /// Matched with small pixel tolerance (subpixel/ClearType shift):
    /// copied tiles are marked lossy so they sharpen to exact pixels once still.
    fuzzy: bool,
}

/// A scroll found in the last capture (one or more non-overlapping copies in
/// sequential `drawImage` order, plus the residual tiles still to draw).
#[derive(Clone)]
struct ScreenScroll {
    copies: Vec<CopyOp>,
    /// Tiles still to draw once `copies` are done: those that changed outside
    /// every copy's destination, plus any tile inside a copy that the copy does
    /// not reproduce.
    residual: Vec<bool>,
}

/// A candidate scroll displacement, checked against the previous picture.
struct ScrollCandidate {
    dx: isize,
    dy: isize,
    region: TileRect,
    /// Tiles in `region` whose new pixels match the old ones at `(x - dx, y - dy)` bit-exactly.
    matched_exact: Vec<bool>,
    /// Optional fuzzy-matched tiles (small per-channel ClearType tolerance), selected in
    /// `accept_scroll` only when exact matches don't already cover the changed tiles.
    matched_fuzzy: Option<Vec<bool>>,
}

/// Screen generations are unique across `Screen`s, so a session never
/// mistakes a new screen's for an old one's.
static NEXT_GEN: AtomicU64 = AtomicU64::new(1);

fn next_gen() -> u64 {
    NEXT_GEN.fetch_add(1, Ordering::Relaxed)
}

/// The latest image of one monitor, plus which tiles the last capture changed.
#[derive(Clone, Default)]
struct Screen {
    captured_at: Option<Instant>,
    width: usize,
    height: usize,
    cols: usize,
    rows: usize,
    buf: Vec<u8>,
    changed: Vec<bool>,
    /// Advances with every capture that changes something.
    generation: u64,
    /// What the last capture scrolled, if anything and if looked for.
    scroll: Option<ScreenScroll>,
    /// What looking for that scroll came to.
    probe: Probe,
}

/// What looking for a scroll in a capture came to, for the stats
/// (`Session::stat`): why a scroll went out as tiles rather than a copy.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Probe {
    /// Not looked for, or too little changed to be a scroll.
    #[default]
    None,
    /// A large block changed, but no distance moved it pixel for pixel: not
    /// a scroll, or one drawn differently where it landed.
    NoMatch,
    /// A distance matched, but a copy would save too little.
    TooLittle,
    /// A scroll: `Screen::scroll`.
    Found,
}

impl Screen {
    /// On connect, estimate the cost of a sharp picture without encoding it
    /// twice. As in looks_flat, count pixels unlike both neighbours. The
    /// 301 kB two-pane fixture has about 90k of them. Leave room for sampling
    /// variation while keeping sparse screens sharp in one frame.
    fn preview_factor(&self, scale: usize) -> Option<usize> {
        const STEP: usize = 257; // Walk across tile boundaries and text baselines.
        const PREVIEW_PIXELS: usize = 512 * 1024;
        let pixels = self.width * self.height;
        if pixels <= 1024 * 768 * scale * scale {
            return None;
        }
        let mut needed = (80_000 * scale * scale).div_ceil(STEP);
        let rgb = |i: usize| &self.buf[i * 4..i * 4 + 3];
        for i in (self.width..pixels).step_by(STEP) {
            if rgb(i) != rgb(i - 1) && rgb(i) != rgb(i - self.width) {
                needed -= 1;
                if needed == 0 {
                    // Keep the overview around half a megapixel or less up to 4K.
                    return Some(if scale == 1 && pixels <= 4 * PREVIEW_PIXELS { 2 } else { 4 });
                }
            }
        }
        None
    }

    /// Fold a captured frame into the buffer, recording changed tiles. With
    /// `detect_scroll`, also look for a scroll (see [`ScreenScroll`]).
    fn update(&mut self, px: Pixels<'_>, detect_scroll: bool) {
        let stride = px.width * 4;
        if stride == 0 || px.height == 0 {
            return;
        }
        self.scroll = None;
        self.probe = Probe::None;
        if (px.width, px.height) != (self.width, self.height) {
            self.width = px.width;
            self.height = px.height;
            self.cols = px.width.div_ceil(TILE);
            self.rows = px.height.div_ceil(TILE);
            self.changed.resize(self.cols * self.rows, true);
            self.changed.fill(true);
            self.generation = next_gen();
            let len = stride * px.height;
            self.buf.clear();
            if !px.y_invert && !px.swap_rb && px.stride == stride {
                self.buf.extend_from_slice(&px.data[..len]);
            } else {
                self.buf.resize(len, 0);
                for (y, dst) in self.buf.chunks_exact_mut(stride).enumerate() {
                    copy_pixels(dst, source_row(&px, y), px.swap_rb);
                }
            }
            return;
        }

        // Read-only against the old picture, before it is overwritten.
        let candidates = if detect_scroll { self.find_scroll(&px) } else { Err(Probe::None) };
        let damage = px.damage.filter(|rects| !rects.is_empty());
        if let Some(rects) = damage {
            self.changed.fill(false);
            for &r in rects {
                self.diff_rect(&px, r);
            }
        } else {
            self.diff_all(&px);
        }
        match candidates {
            Ok(cs) => {
                self.scroll = self.accept_scroll(&px, cs, damage.is_some());
                self.probe = if self.scroll.is_some() { Probe::Found } else { Probe::TooLittle };
            }
            Err(probe) => self.probe = probe,
        }
        if self.changed.contains(&true) {
            self.generation = next_gen();
        }
    }

    /// Compare and copy the pixels of `r`, flagging the tiles that changed.
    fn diff_rect(&mut self, px: &Pixels<'_>, r: DamageRect) {
        let stride = px.width * 4;
        let right = r.right().min(px.width);
        let bottom = r.bottom().min(px.height);
        if r.x >= right || r.y >= bottom {
            return;
        }
        for y in r.y..bottom {
            let src = source_row(px, y);
            let dst = &mut self.buf[y * stride..][..stride];
            let flags = &mut self.changed[y / TILE * self.cols..][..self.cols];
            for (col, flag) in flags.iter_mut().enumerate().take(right.div_ceil(TILE)).skip(r.x / TILE) {
                let start = r.x.max(col * TILE) * 4;
                let end = right.min((col + 1) * TILE) * 4;
                diff_pixels(&mut dst[start..end], &src[start..end], flag, px.swap_rb);
            }
        }
    }

    fn diff_all(&mut self, px: &Pixels<'_>) {
        let stride = px.width * 4;
        let diff_band = |(band, (dst, flags)): (usize, (&mut [u8], &mut [bool]))| {
            flags.fill(false);
            for (row, dst) in dst.chunks_exact_mut(stride).enumerate() {
                let src = source_row(px, band * TILE + row);
                for ((dst, src), flag) in dst.chunks_mut(TILE * 4).zip(src.chunks(TILE * 4)).zip(&mut *flags) {
                    diff_pixels(dst, src, flag, px.swap_rb);
                }
            }
        };
        if self.rows >= 4 {
            self.buf.par_chunks_mut(stride * TILE)
                .zip(self.changed.par_chunks_mut(self.cols))
                .enumerate()
                .for_each(diff_band);
        } else {
            self.buf.chunks_mut(stride * TILE)
                .zip(self.changed.chunks_mut(self.cols))
                .enumerate()
                .for_each(diff_band);
        }
    }

    /// The pixel box of tile `(tx, ty)`, clipped to the screen.
    fn tile_box(&self, tx: usize, ty: usize) -> Rect {
        let (x, y) = (tx * TILE, ty * TILE);
        Rect { x, y, w: TILE.min(self.width - x), h: TILE.min(self.height - y) }
    }

    /// Candidate scrolls worth checking, from the OS's move rectangles or from an
    /// O(H) quantized row-signature probe per vertical strip. If a reported move
    /// fails pixel verification, falls back to the vertical probe rather than
    /// suppressing it.
    fn find_scroll(&self, px: &Pixels<'_>) -> Result<Vec<ScrollCandidate>, Probe> {
        if let Some((dx, dy, region)) = self.reported_move(px) {
            let (matched_exact, matched_fuzzy) = self.match_tiles(px, dx, dy, region, false);
            if matched_exact.iter().filter(|&&m| m).count() >= SCROLL_MIN_COPIED {
                return Ok(vec![ScrollCandidate { dx, dy, region, matched_exact, matched_fuzzy }]);
            }
        }
        let (dys, bbox) = self.probe_vertical(px)?;
        let mut out = Vec::with_capacity(dys.len());
        for dy in dys {
            let (matched_exact, matched_fuzzy) = self.match_tiles(px, 0, dy, bbox, true);
            let any = matched_exact.iter().any(|&m| m)
                || matched_fuzzy.as_ref().is_some_and(|f| f.iter().any(|&m| m));
            if any {
                out.push(ScrollCandidate { dx: 0, dy, region: bbox, matched_exact, matched_fuzzy });
            }
        }
        if out.is_empty() { Err(Probe::NoMatch) } else { Ok(out) }
    }

    /// The largest move the OS reported, if big enough.
    fn reported_move(&self, px: &Pixels<'_>) -> Option<(isize, isize, TileRect)> {
        let m = px.moves?.iter()
            .filter(|m| {
                m.w * m.h >= SCROLL_MIN_MOVE_AREA
                    && (m.src_x, m.src_y) != (m.dst_x, m.dst_y)
                    && m.src_x + m.w <= self.width && m.dst_x + m.w <= self.width
                    && m.src_y + m.h <= self.height && m.dst_y + m.h <= self.height
            })
            .max_by_key(|m| m.w * m.h)?;
        let region = TileRect {
            c0: m.dst_x / TILE,
            r0: m.dst_y / TILE,
            c1: (m.dst_x + m.w).div_ceil(TILE),
            r1: (m.dst_y + m.h).div_ceil(TILE),
        };
        Some((m.dst_x as isize - m.src_x as isize, m.dst_y as isize - m.src_y as isize, region))
    }

    /// Look for vertical scroll(s): fast tile-row gate, then O(H) quantized row
    /// signatures across vertical strips so small smooth-scroll deltas (`dy` 1..H),
    /// multi-pane scrolls, and ClearType subpixel jitter all vote cleanly.
    fn probe_vertical(&self, px: &Pixels<'_>) -> Result<(Vec<isize>, TileRect), Probe> {
        let stride = self.width * 4;
        // With damage, only damaged tiles can have changed: too few, and
        // nothing is read at all.
        let damaged = px.damage.filter(|rects| !rects.is_empty()).map(|rects| {
            let mut tiles = vec![false; self.cols * self.rows];
            for r in rects {
                let (right, bottom) = (r.right().min(self.width), r.bottom().min(self.height));
                if r.x >= right || r.y >= bottom {
                    continue;
                }
                for ty in r.y / TILE..bottom.div_ceil(TILE) {
                    tiles[ty * self.cols + r.x / TILE..ty * self.cols + right.div_ceil(TILE)].fill(true);
                }
            }
            tiles
        });
        if damaged.as_ref().is_some_and(|d| d.iter().filter(|&&t| t).count() < SCROLL_MIN_TILES) {
            return Err(Probe::None);
        }
        let mut count = 0;
        let mut bbox: Option<TileRect> = None;
        for ty in 0..self.rows {
            // Sample two rows per tile row (avoid missing thin text lines between blanks).
            let y_a = (ty * TILE + TILE / 3).min(self.height - 1);
            let y_b = (ty * TILE + 2 * TILE / 3).min(self.height - 1);
            let new_a = source_row(px, y_a);
            let old_a = &self.buf[y_a * stride..][..stride];
            let new_b = source_row(px, y_b);
            let old_b = &self.buf[y_b * stride..][..stride];
            for tx in 0..self.cols {
                if damaged.as_ref().is_some_and(|d| !d[ty * self.cols + tx]) {
                    continue;
                }
                let span = tx * TILE * 4..((tx + 1) * TILE).min(self.width) * 4;
                if !same_pixels(&old_a[span.clone()], &new_a[span.clone()], px.swap_rb)
                    || !same_pixels(&old_b[span.clone()], &new_b[span], px.swap_rb)
                {
                    count += 1;
                    let tile = TileRect { c0: tx, r0: ty, c1: tx + 1, r1: ty + 1 };
                    bbox = Some(bbox.map_or(tile, |b| b.union(tile)));
                }
            }
        }
        let bbox = bbox.filter(|b| count >= SCROLL_MIN_TILES && b.r1 - b.r0 >= SCROLL_MIN_ROWS).ok_or(Probe::None)?;
        let dys = self.vertical_distances(px, bbox.to_pixels(self.width, self.height));
        if dys.is_empty() { Err(Probe::NoMatch) } else { Ok((dys, bbox)) }
    }

    /// O(H) quantized row-signature voter across vertical strips of `area`.
    /// Returns up to 2 strongest nonzero vertical displacements.
    fn vertical_distances(&self, px: &Pixels<'_>, area: Rect) -> Vec<isize> {
        let stride = self.width * 4;
        // Split wide changed areas into independent vertical strips so a fixed sidebar
        // or second pane cannot cancel votes in the scrolling pane.
        let n_strips = if area.w >= 512 { (area.w / 280).clamp(2, 6) } else { 1 };
        let mut total_votes: HashMap<isize, usize> = HashMap::new();

        for s in 0..n_strips {
            let x0 = area.x + s * area.w / n_strips;
            let x1 = area.x + (s + 1) * area.w / n_strips;
            let sw = x1 - x0;
            if sw < 16 {
                continue;
            }
            // Inset strip edges slightly when single-strip to avoid scrollbar/border noise.
            let (wx0, wx1) = if n_strips == 1 && sw >= 4 * TILE {
                (x0 + sw / 8, x1 - sw / 8)
            } else {
                (x0, x1)
            };

            let mut old_map: HashMap<u64, [u16; SCROLL_MAX_MATCHES + 1]> = HashMap::with_capacity(area.h);
            for y in area.y..area.y + area.h {
                let row = &self.buf[y * stride..][..stride];
                if let Some(sig) = row_sig_quantized(row, wx0, wx1, false) {
                    let entry = old_map.entry(sig).or_insert([0; SCROLL_MAX_MATCHES + 1]);
                    let cnt = entry[0] as usize;
                    if cnt < SCROLL_MAX_MATCHES {
                        entry[cnt + 1] = y as u16;
                        entry[0] = (cnt + 1) as u16;
                    } else {
                        entry[0] = (SCROLL_MAX_MATCHES + 1) as u16;
                    }
                }
            }

            let mut local_votes: HashMap<isize, usize> = HashMap::new();
            for y in area.y..area.y + area.h {
                let row = source_row(px, y);
                if let Some(sig) = row_sig_quantized(row, wx0, wx1, px.swap_rb) {
                    if let Some(entry) = old_map.get(&sig) {
                        let cnt = entry[0] as usize;
                        if (1..=SCROLL_MAX_MATCHES).contains(&cnt) {
                            for &from in &entry[1..=cnt] {
                                let dy = y as isize - from as isize;
                                if dy != 0 {
                                    *local_votes.entry(dy).or_insert(0) += 1;
                                }
                            }
                        }
                    }
                }
            }

            if let Some((&best_dy, &best_cnt)) = local_votes.iter().max_by_key(|&(_, c)| c) {
                if best_cnt >= SCROLL_MIN_VOTES {
                    *total_votes.entry(best_dy).or_insert(0) += best_cnt;
                }
            }
        }

        let mut ranked: Vec<(isize, usize)> = total_votes.drain().collect();
        if ranked.is_empty() {
            // Fallback: boundary-free luma threshold/gradient fingerprint, immune to
            // +/-3 RGB ClearType / subpixel / gamma shifts that cross bit-shift boundaries.
            for s in 0..n_strips {
                let x0 = area.x + s * area.w / n_strips;
                let x1 = area.x + (s + 1) * area.w / n_strips;
                let sw = x1 - x0;
                if sw < 32 {
                    continue;
                }
                let (wx0, wx1) = if n_strips == 1 && sw >= 4 * TILE {
                    (x0 + sw / 8, x1 - sw / 8)
                } else {
                    (x0, x1)
                };
                let mut old_map: HashMap<u64, [u16; SCROLL_MAX_MATCHES + 1]> = HashMap::with_capacity(area.h);
                for y in area.y..area.y + area.h {
                    let row = &self.buf[y * stride..][..stride];
                    if let Some(sig) = row_sig_luma_hash(row, wx0, wx1, false) {
                        let entry = old_map.entry(sig).or_insert([0; SCROLL_MAX_MATCHES + 1]);
                        let cnt = entry[0] as usize;
                        if cnt < SCROLL_MAX_MATCHES {
                            entry[cnt + 1] = y as u16;
                            entry[0] = (cnt + 1) as u16;
                        } else {
                            entry[0] = (SCROLL_MAX_MATCHES + 1) as u16;
                        }
                    }
                }
                let mut local_votes: HashMap<isize, usize> = HashMap::new();
                for y in area.y..area.y + area.h {
                    let row = source_row(px, y);
                    if let Some(sig) = row_sig_luma_hash(row, wx0, wx1, px.swap_rb) {
                        if let Some(entry) = old_map.get(&sig) {
                            let cnt = entry[0] as usize;
                            if (1..=SCROLL_MAX_MATCHES).contains(&cnt) {
                                for &from in &entry[1..=cnt] {
                                    let dy = y as isize - from as isize;
                                    if dy != 0 {
                                        *local_votes.entry(dy).or_insert(0) += 1;
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some((&best_dy, &best_cnt)) = local_votes.iter().max_by_key(|&(_, c)| c) {
                    if best_cnt >= SCROLL_MIN_VOTES {
                        *total_votes.entry(best_dy).or_insert(0) += best_cnt;
                    }
                }
            }
            ranked = total_votes.into_iter().collect();
        }
        ranked.sort_by(|a, b| b.1.cmp(&a.1));
        ranked.into_iter().take(2).map(|(dy, _)| dy).collect()
    }

    /// Which tiles of `region` match the old picture moved by `(dx, dy)`.
    /// Evaluates bit-exact equality and (when `allow_fuzzy`) small ClearType tolerance
    /// in a single pass per tile so `accept_scroll` can pick exact vs fuzzy based on
    /// actual changed tiles (never fooled by unchanged background tiles).
    fn match_tiles(
        &self,
        px: &Pixels<'_>,
        dx: isize,
        dy: isize,
        region: TileRect,
        allow_fuzzy: bool,
    ) -> (Vec<bool>, Option<Vec<bool>>) {
        let stride = self.width * 4;
        let region_cols = region.c1 - region.c0;
        let check = |i: usize| -> (bool, bool) {
            let b = self.tile_box(region.c0 + i % region_cols, region.r0 + i / region_cols);
            let (sx, sy) = (b.x as isize - dx, b.y as isize - dy);
            if sx < 0 || sy < 0 || sx as usize + b.w > self.width || sy as usize + b.h > self.height {
                return (false, false);
            }
            let (sx, sy) = (sx as usize, sy as usize);
            let mut exact = true;
            let max_bad = (b.w * b.h * SCROLL_FUZZY_MAX_BAD_PM) / 1000;
            let mut bad = 0usize;
            for r in 0..b.h {
                let old = &self.buf[(sy + r) * stride + sx * 4..][..b.w * 4];
                let new = &source_row(px, b.y + r)[b.x * 4..(b.x + b.w) * 4];
                if exact && same_pixels(old, new, px.swap_rb) {
                    continue;
                }
                exact = false;
                if !allow_fuzzy {
                    return (false, false);
                }
                for (o, n) in old.chunks_exact(4).zip(new.chunks_exact(4)) {
                    let (nb, ng, nr) = if px.swap_rb { (n[2], n[1], n[0]) } else { (n[0], n[1], n[2]) };
                    let md = o[0].abs_diff(nb).max(o[1].abs_diff(ng)).max(o[2].abs_diff(nr));
                    if md > SCROLL_FUZZY_TOL {
                        bad += 1;
                        if bad > max_bad {
                            return (false, false);
                        }
                    }
                }
            }
            (exact, true)
        };
        let pairs: Vec<(bool, bool)> = if region.area() >= 32 {
            (0..region.area()).into_par_iter().map(check).collect()
        } else {
            (0..region.area()).map(check).collect()
        };
        let mut matched_exact = vec![false; self.cols * self.rows];
        let mut matched_fuzzy = allow_fuzzy.then(|| vec![false; self.cols * self.rows]);
        for (i, (ex, fz)) in pairs.into_iter().enumerate() {
            let t = (region.r0 + i / region_cols) * self.cols + region.c0 + i % region_cols;
            matched_exact[t] = ex;
            if let Some(f) = matched_fuzzy.as_mut() {
                f[t] = fz;
            }
        }
        (matched_exact, matched_fuzzy)
    }

    /// Once `changed` is known: extract one or more clean copy rectangles (per
    /// connected component, or row-stacked runs when L-shaped around static
    /// chrome), sort them in sequential `drawImage` order, and compute what
    /// residual tiles still need drawing, including any a copy reads after
    /// an earlier one wrote there ([`repair_copy_reads`]).
    fn accept_scroll(&mut self, px: &Pixels<'_>, candidates: Vec<ScrollCandidate>, damaged: bool) -> Option<ScreenScroll> {
        let total_tiles = self.cols * self.rows;
        let mut residual = self.changed.clone();
        let mut copies: Vec<CopyOp> = Vec::new();
        let mut total_saved = 0usize;
        let mut total_region_changed = 0usize;
        let mut claimed = vec![false; total_tiles];

        for c in candidates {
            let mut reg_changed = 0usize;
            let mut exact_saved = 0usize;
            let mut fuzzy_saved = 0usize;
            for ty in c.region.r0..c.region.r1 {
                for tx in c.region.c0..c.region.c1 {
                    let t = ty * self.cols + tx;
                    if !claimed[t] && self.changed[t] {
                        reg_changed += 1;
                        if c.matched_exact[t] {
                            exact_saved += 1;
                        }
                        if c.matched_fuzzy.as_ref().is_some_and(|f| f[t]) {
                            fuzzy_saved += 1;
                        }
                    }
                }
            }
            let exact_ok = exact_saved >= SCROLL_MIN_COPIED && exact_saved * 100 >= reg_changed * SCROLL_MIN_SHARE;
            let fuzzy_ok = fuzzy_saved >= SCROLL_MIN_COPIED && fuzzy_saved * 100 >= reg_changed * SCROLL_MIN_SHARE;
            let (matched, fuzzy) = if exact_ok && fuzzy_saved <= exact_saved + 4 {
                (&c.matched_exact, false)
            } else if fuzzy_ok {
                (c.matched_fuzzy.as_ref().unwrap(), true)
            } else {
                continue;
            };
            total_region_changed += reg_changed;

            // Connected components of newly-saved tiles avoid spanning across static sidebars/gaps.
            let mut visited = vec![false; total_tiles];
            let mut comp_ops: Vec<CopyOp> = Vec::new();
            for ty0 in c.region.r0..c.region.r1 {
                for tx0 in c.region.c0..c.region.c1 {
                    let start = ty0 * self.cols + tx0;
                    if claimed[start] || visited[start] || !(self.changed[start] && matched[start]) {
                        continue;
                    }
                    let mut stack = vec![start];
                    visited[start] = true;
                    let mut comp_tiles = Vec::new();
                    let mut bbox = TileRect { c0: tx0, r0: ty0, c1: tx0 + 1, r1: ty0 + 1 };
                    while let Some(cur) = stack.pop() {
                        comp_tiles.push(cur);
                        let (tx, ty) = (cur % self.cols, cur / self.cols);
                        bbox = bbox.union(TileRect { c0: tx, r0: ty, c1: tx + 1, r1: ty + 1 });
                        for (nx, ny) in [
                            (tx.wrapping_sub(1), ty),
                            (tx + 1, ty),
                            (tx, ty.wrapping_sub(1)),
                            (tx, ty + 1),
                        ] {
                            if nx >= c.region.c0 && nx < c.region.c1 && ny >= c.region.r0 && ny < c.region.r1 {
                                let ni = ny * self.cols + nx;
                                if !claimed[ni] && !visited[ni] && self.changed[ni] && matched[ni] {
                                    visited[ni] = true;
                                    stack.push(ni);
                                }
                            }
                        }
                    }
                    if comp_tiles.len() < 6 {
                        continue;
                    }
                    // Dense rectangular component (>=75% filled): 1 CopyRect (same as classic single copy,
                    // keeping floating-button/scrollbar overlays clean). Sparse L-shaped component:
                    // split into maximal horizontal tile-row runs so static sidebars are never overwritten.
                    if comp_tiles.len() * 100 >= bbox.area() * 75 {
                        let dst = bbox.to_pixels(self.width, self.height);
                        let (sx, sy) = (dst.x as isize - c.dx, dst.y as isize - c.dy);
                        if sx < 0 || sy < 0 || sx as usize + dst.w > self.width || sy as usize + dst.h > self.height {
                            continue;
                        }
                        let copy = CopyRect { src_x: sx as usize, src_y: sy as usize, dst_x: dst.x, dst_y: dst.y, w: dst.w, h: dst.h };
                        comp_ops.push(CopyOp { copy, dx: c.dx, dy: c.dy, fuzzy });
                        for ty in bbox.r0..bbox.r1 {
                            for tx in bbox.c0..bbox.c1 {
                                let t = ty * self.cols + tx;
                                claimed[t] = true;
                                if matched[t] {
                                    residual[t] = false;
                                    if self.changed[t] {
                                        total_saved += 1;
                                    }
                                } else {
                                    residual[t] = true;
                                }
                            }
                        }
                    } else {
                        let mut runs: Vec<(usize, usize, usize, usize)> = Vec::new();
                        let mut cur_run: Option<(usize, usize, usize, usize)> = None;
                        for ty in bbox.r0..bbox.r1 {
                            let mut tx = bbox.c0;
                            while tx < bbox.c1 {
                                let t = ty * self.cols + tx;
                                if claimed[t] || !(self.changed[t] && matched[t]) {
                                    tx += 1;
                                    continue;
                                }
                                let c0 = tx;
                                while tx < bbox.c1 {
                                    let ti = ty * self.cols + tx;
                                    if claimed[ti] || !(self.changed[ti] && matched[ti]) {
                                        break;
                                    }
                                    tx += 1;
                                }
                                let c1 = tx;
                                match cur_run {
                                    Some((rc0, rc1, r0, r1)) if rc0 == c0 && rc1 == c1 && r1 == ty => {
                                        cur_run = Some((rc0, rc1, r0, ty + 1));
                                    }
                                    Some(prev) => {
                                        runs.push(prev);
                                        cur_run = Some((c0, c1, ty, ty + 1));
                                    }
                                    None => cur_run = Some((c0, c1, ty, ty + 1)),
                                }
                            }
                        }
                        if let Some(prev) = cur_run {
                            runs.push(prev);
                        }
                        for (c0, c1, r0, r1) in runs {
                            let tr = TileRect { c0, r0, c1, r1 };
                            if tr.area() < 4 {
                                continue;
                            }
                            let dst = tr.to_pixels(self.width, self.height);
                            let (sx, sy) = (dst.x as isize - c.dx, dst.y as isize - c.dy);
                            if sx < 0 || sy < 0 || sx as usize + dst.w > self.width || sy as usize + dst.h > self.height {
                                continue;
                            }
                            let copy = CopyRect { src_x: sx as usize, src_y: sy as usize, dst_x: dst.x, dst_y: dst.y, w: dst.w, h: dst.h };
                            comp_ops.push(CopyOp { copy, dx: c.dx, dy: c.dy, fuzzy });
                            for ty in tr.r0..tr.r1 {
                                for tx in tr.c0..tr.c1 {
                                    let t = ty * self.cols + tx;
                                    claimed[t] = true;
                                    residual[t] = false;
                                    if self.changed[t] {
                                        total_saved += 1;
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Order copies so sequential canvas self-drawImage never clobbers a later copy's source:
            // dy < 0 (moving up) -> top-to-bottom; dy > 0 (moving down) -> bottom-to-top.
            if c.dy < 0 {
                comp_ops.sort_by_key(|op| (op.copy.dst_y, op.copy.dst_x));
            } else if c.dy > 0 {
                comp_ops.sort_by_key(|op| (std::cmp::Reverse(op.copy.dst_y), op.copy.dst_x));
            } else if c.dx < 0 {
                comp_ops.sort_by_key(|op| (op.copy.dst_x, op.copy.dst_y));
            } else {
                comp_ops.sort_by_key(|op| (std::cmp::Reverse(op.copy.dst_x), op.copy.dst_y));
            }
            copies.extend(comp_ops);
        }

        if copies.is_empty() || total_saved < SCROLL_MIN_COPIED || total_saved * 100 < total_region_changed * SCROLL_MIN_SHARE {
            return None;
        }
        // Matching sees the full image, even with partial damage. Read
        // every matched destination before dropping copies or falling back
        // to tiles, so those tiles also come from the current image.
        if damaged {
            for op in &copies {
                let d = op.copy;
                self.diff_rect(px, DamageRect { x: d.dst_x, y: d.dst_y, w: d.w, h: d.h });
            }
        }
        if copies.len() > 1 {
            // Exceptional fragmentation goes out as tiles rather than
            // checking every pair of copies.
            if copies.len() > SCROLL_MAX_COPIES {
                return None;
            }
            let saved = total_saved.saturating_sub(repair_copy_reads(&copies, &mut residual, &self.changed, self.cols));
            if saved < SCROLL_MIN_COPIED || saved * 100 < total_region_changed * SCROLL_MIN_SHARE {
                return None;
            }
            // Skip a copy if every destination tile will be redrawn.
            // Removing a write cannot introduce a new read conflict.
            copies.retain(|op| {
                let d = op.copy.dst_tiles();
                (d.r0..d.r1).any(|ty| residual[ty * self.cols + d.c0..ty * self.cols + d.c1].contains(&false))
            });
        }
        Some(ScreenScroll { copies, residual })
    }
}

/// Copies run one after another on one canvas, so each reads what the ones
/// before it wrote, though every copy was matched against the picture before
/// any of them. Mark for drawing after the copies each destination tile whose
/// source an earlier copy wrote over, mapping only the overlap onto it (and
/// so also catching any copy that reads one already spoiled). A copy reads
/// its own source before writing (`drawImage` of a canvas onto itself), so it
/// never spoils itself. Returns how many changed tiles the copies no longer
/// save.
fn repair_copy_reads(ops: &[CopyOp], residual: &mut [bool], changed: &[bool], cols: usize) -> usize {
    let mut lost = 0;
    for (i, later) in ops.iter().enumerate().skip(1) {
        let b = later.copy;
        for earlier in &ops[..i] {
            let a = earlier.copy;
            let (x, y) = (a.dst_x.max(b.src_x), a.dst_y.max(b.src_y));
            let right = (a.dst_x + a.w).min(b.src_x + b.w);
            let bottom = (a.dst_y + a.h).min(b.src_y + b.h);
            if x >= right || y >= bottom {
                continue;
            }
            let (c0, c1) = ((b.dst_x + x - b.src_x) / TILE, (b.dst_x + right - b.src_x).div_ceil(TILE));
            let (r0, r1) = ((b.dst_y + y - b.src_y) / TILE, (b.dst_y + bottom - b.src_y).div_ceil(TILE));
            for t in (r0..r1).flat_map(|r| r * cols + c0..r * cols + c1) {
                if !residual[t] {
                    residual[t] = true;
                    lost += usize::from(changed[t]);
                }
            }
        }
    }
    lost
}

/// 64-bit FNV-1a signature of 16 evenly spaced pixels across `[x0, x1)` of `row`,
/// quantized `>> 2` per channel for +/-3 RGB ClearType jitter tolerance.
/// Returns `None` for uniform (blank/solid) rows.
#[inline]
fn row_sig_quantized(row: &[u8], x0: usize, x1: usize, swap_rb: bool) -> Option<u64> {
    let w = x1.saturating_sub(x0);
    if w < 16 {
        return None;
    }
    let step = (w / 16).max(1);
    let mut h: u64 = 0xcbf29ce484222325;
    let mut first = 0u32;
    let mut uniform = true;
    for i in 0..16 {
        let x = x0 + (i * step).min(w - 1);
        let p = &row[x * 4..x * 4 + 4];
        let (b, g, r) = if swap_rb { (p[2], p[1], p[0]) } else { (p[0], p[1], p[2]) };
        let q = ((b >> 2) as u32) | (((g >> 2) as u32) << 8) | (((r >> 2) as u32) << 16);
        if i == 0 {
            first = q;
        } else if q != first {
            uniform = false;
        }
        h = (h ^ (q as u64)).wrapping_mul(0x100000001b3);
    }
    (!uniform).then_some(h)
}

/// 64-bit shift-invariant luma fingerprint across `[x0, x1)` of `row`:
/// low 32 bits = above row mean, high 32 bits = greater than previous sample.
/// Immune to uniform +/-RGB ClearType/subpixel jitter; returns `None` for flat rows.
#[inline]
fn row_sig_luma_hash(row: &[u8], x0: usize, x1: usize, swap_rb: bool) -> Option<u64> {
    let w = x1.saturating_sub(x0);
    if w < 32 {
        return None;
    }
    let mut lumas = [0u32; 32];
    let mut sum = 0u32;
    let mut min_y = u32::MAX;
    let mut max_y = 0u32;
    for (i, slot) in lumas.iter_mut().enumerate() {
        let x = x0 + (i * w) / 32;
        let p = &row[x * 4..x * 4 + 4];
        let (b, g, r) = if swap_rb { (p[2], p[1], p[0]) } else { (p[0], p[1], p[2]) };
        let y = b as u32 + (g as u32) * 2 + r as u32;
        *slot = y;
        sum += y;
        min_y = min_y.min(y);
        max_y = max_y.max(y);
    }
    if max_y - min_y < 24 {
        return None;
    }
    let mean = sum / 32;
    let mut bits = 0u64;
    for i in 0..32 {
        if lumas[i] > mean {
            bits |= 1u64 << i;
        }
        let prev = if i == 0 { lumas[31] } else { lumas[i - 1] };
        if lumas[i] > prev + 8 {
            bits |= 1u64 << (32 + i);
        }
    }
    Some(bits)
}

const RGB_MASK: u32 = 0x00FF_FFFF;

fn source_row<'a>(px: &Pixels<'a>, y: usize) -> &'a [u8] {
    let y = if px.y_invert { px.height - 1 - y } else { y };
    &px.data[y * px.stride..][..px.width * 4]
}

fn copy_pixels(dst: &mut [u8], src: &[u8], swap_rb: bool) {
    if swap_rb {
        for (d, s) in dst.as_chunks_mut::<4>().0.iter_mut().zip(src.as_chunks::<4>().0) {
            *d = [s[2], s[1], s[0], s[3]];
        }
    } else {
        dst.copy_from_slice(src);
    }
}

/// Whether two runs of pixels are the same colours (`new` as captured).
fn same_pixels(old: &[u8], new: &[u8], swap_rb: bool) -> bool {
    if swap_rb {
        old.as_chunks::<4>().0.iter().zip(new.as_chunks::<4>().0).all(|(o, n)| [o[0], o[1], o[2]] == [n[2], n[1], n[0]])
    } else {
        let difference = old.as_chunks::<4>().0.iter().zip(new.as_chunks::<4>().0)
            .fold(0, |bits, (&o, &n)| bits | (u32::from_le_bytes(o) ^ u32::from_le_bytes(n)));
        difference & RGB_MASK == 0
    }
}

fn diff_pixels(dst: &mut [u8], src: &[u8], changed: &mut bool, swap_rb: bool) {
    let different = if swap_rb {
        dst.as_chunks::<4>().0.iter().zip(src.as_chunks::<4>().0)
            .any(|(d, s)| [d[0], d[1], d[2]] != [s[2], s[1], s[0]])
    } else {
        // A reduction lets the compiler compare several pixels at once,
        // while the mask removes the undefined byte from every comparison.
        let difference = dst.as_chunks::<4>().0.iter().zip(src.as_chunks::<4>().0)
            .fold(0, |bits, (&d, &s)| bits | (u32::from_le_bytes(d) ^ u32::from_le_bytes(s)));
        difference & RGB_MASK != 0
    };
    if different {
        copy_pixels(dst, src, swap_rb);
        *changed = true;
    }
}

/// A frame sent and not yet known to be acknowledged.
#[derive(Clone, Copy, Debug)]
struct Sent {
    seq: u32,
    at: Instant,
    bytes: usize,
    pass: Pass,
    /// Sent while a fresh picture was on its way, and so queued behind it.
    behind_fresh: bool,
}

/// The lowest RTT over the last one to two `MIN_RTT_BUCKET`s: the path's
/// baseline, forgetting a faster path the client has roamed away from.
#[derive(Clone, Copy, Debug, Default)]
struct MinRtt {
    current: Option<Duration>,
    previous: Option<Duration>,
    since: Option<Instant>,
}

impl MinRtt {
    fn get(&self) -> Option<Duration> {
        match (self.current, self.previous) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }

    fn update(&mut self, rtt: Duration, now: Instant) {
        let since = *self.since.get_or_insert(now);
        let age = now.saturating_duration_since(since);
        if age >= MIN_RTT_BUCKET * 2 {
            *self = Self { since: Some(now), ..Self::default() };
        } else if age >= MIN_RTT_BUCKET {
            self.previous = self.current.take();
            self.since = Some(now);
        }
        self.current = Some(self.current.map_or(rtt, |c| c.min(rtt)));
    }
}

fn ewma(old: Option<f64>, sample: f64) -> f64 {
    old.map_or(sample, |old| old + EWMA_GAIN * (sample - old))
}

struct Session {
    id: u64,
    tx: Sink,
    view: View,
    /// The requested monitor in `view` clamped to the current layout, as input is.
    mon: usize,
    visible: bool,
    /// Screen size this session's tile state was built for; (0, 0) forces a
    /// full resend.
    dims: (usize, usize),
    transport: Option<Arc<crate::screen::Transport>>,
    service_info: Option<(Instant, crate::tcp_tune::Info)>,
    wave: Option<waves::Pending>,
    wave_retry: Option<Instant>,
    recovery: recovery::Recovery,
    focus: strike::Focus,
    viewport: Option<viewport::Viewport>,
    /// The new canvas becomes eligible for hints only after its own draw.
    viewport_waiting_for: Option<u32>,
    pending_detail: Option<viewport::Detail>,
    /// Partly exact tiles that must finish losslessly, even after a pan or zoom out.
    detail_edges: Vec<bool>,
    tiles: Tiles,
    /// When the oldest change this client has not been sent yet was
    /// captured; reported per frame so the client can show latency.
    pending_since: Option<Instant>,
    seq: u32,
    acked: u32,
    /// Bytes of the frames sent but not yet acknowledged.
    inflight_bytes: usize,
    /// Acks are arriving late: 1 frame in flight, slower refines.
    congested: bool,
    /// Baseline send-to-ack round trip.
    min_rtt: MinRtt,
    /// Consecutive acks above `CONGESTED_EXCESS` before backing off.
    slow_acks: u8,
    /// Consecutive burst acks in `CLEAR_EXCESS..CONGESTED_EXCESS` before
    /// stepping down proactively.
    moderate_acks: u8,
    /// Temporary quality reduction steps applied only to `Pass::Moving` under
    /// sustained queueing delay; recovers gradually once ACKs are clean.
    quality_backoff: u8,
    /// When ACKs last became consistently clean while backed off.
    clear_since: Option<Instant>,
    /// Current clean hold required before stepping `quality_backoff` back up;
    /// doubles up to `BACKOFF_RECOVER_MAX` when recovery flaps back into congestion.
    recover_hold: Duration,
    /// When `quality_backoff` last stepped down (for flap detection).
    last_recover_at: Option<Instant>,
    /// When the session last became clean at `quality_backoff == 0`.
    healthy_since: Option<Instant>,
    /// When the last ack above `CONGESTED_EXCESS` arrived.
    last_congested_ack: Option<Instant>,
    /// When the last acknowledged frame finished arriving.
    last_ack_at: Option<Instant>,
    /// Smoothed delivery throughput in bytes per second, once measured.
    bw_bps: Option<f64>,
    /// When the link will have delivered every frame sent so far, at
    /// `bw_bps`; None with nothing in flight or no measure yet.
    link_free: Option<Instant>,
    /// Smoothed bytes per tile of sharp (fresh and refine) frames.
    tile_bytes: Option<f64>,
    /// Smoothed bytes per tile of moving frames at full, half and quarter of
    /// the screen's size.
    motion_bytes: [Option<f64>; 3],
    /// Recent frames, indexed by `seq % SENT_RING`.
    sent_at: [Option<Sent>; SENT_RING],
    last_send: Instant,
    last_moving: Option<Instant>,
    /// When the last full-screen (>50% tiles) moving frame was sent.
    last_large_motion: Option<Instant>,
    cursor: &'static str,
    blocked: bool,
    /// The screen generation the client's canvas shows once it has drawn
    /// every frame sent so far (lossy tiles aside); None when unknown.
    canvas_gen: Option<u64>,
    /// A scroll to send as a copy with the next moving frame.
    pending_copy: Option<PendingCopy>,
    /// What the next `stat` reports, and when the last went out.
    diag: Diag,
    last_stat: Option<Instant>,
    /// JPEG `(quality, full_chroma)` templates already sent in full (`FMT_JPEG`)
    /// on this session so later JPEGs with matching tables go as `FMT_JPEG_STRIPPED`.
    jpeg_primed: HashSet<(u8, bool)>,
    /// Mirror of the client's tile atlas when `view.cache` is enabled.
    tile_cache: TileCache,
    persistent: Option<Box<opfs_cache::Mirror>>,
    cache_pending: bool,
    seed: Option<opfs_cache::Seed>,
}

/// One or more copies waiting for the next moving frame, with what to send
/// instead if they cannot go out as they are.
struct PendingCopy {
    copies: Vec<CopyOp>,
    /// Tiles still dirty if `copies` go out (tracked explicitly so composition
    /// works even while `ready_for_scale == false` and `tiles.dirty` holds `fallback`).
    residual: Vec<bool>,
    /// Union of every tile changed since the client's `canvas_gen`, for fallback.
    fallback: Vec<bool>,
    /// Screen generation produced when `copies` + `residual` are applied.
    gen_after: u64,
    /// False when held briefly at `scale > 1` on an odd displacement so a second
    /// scroll can compose (`odd + odd = even`) before the next frame leaves.
    ready_for_scale: bool,
}

/// How often a session's `stat` goes out while frames flow, at most. A
/// step of motion quality goes out at once.
const STAT_EVERY: Duration = Duration::from_secs(1);

/// Why a scroll that was found went out as tiles rather than a copy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Refusal {
    /// The client cannot do copies.
    Off,
    /// A copy found before had not gone out yet, so it was dropped and the
    /// canvas will not be as this one expects.
    Superseded,
    /// The client's canvas will not show the capture before this one.
    Behind,
    /// Tiles from before were still to be sent.
    Pending,
    /// A canvas at half size cannot do this copy pixel for pixel (an odd distance).
    Scale,
}

/// `Refusal`s as `stat` names them, in order.
const REFUSALS: [&str; 5] = ["off", "superseded", "behind", "pending", "scale"];

/// What a session's `stat` message reports, counted since the last one, so
/// the client's stats can show why motion looks as it does.
#[derive(Default)]
struct Diag {
    /// Acks by excess delay over the baseline: up to `CLEAR_EXCESS`, short
    /// of `CONGESTED_EXCESS`, short of `SEVERE_EXCESS`, and beyond.
    acks: [u32; 4],
    max_excess: Duration,
    /// Frames sent and their bytes, by pass: moving, refine, fresh.
    frames: [u32; 3],
    bytes: [usize; 3],
    /// Captures where a large block changed that no distance matched; where
    /// one matched, but a copy would save too little; that scrolled.
    missed: u32,
    too_little: u32,
    found: u32,
    /// Frames sent with a copy; scrolls found but sent as tiles, by
    /// `Refusal`; copies dropped as another capture came before they went out.
    copied: u32,
    refused: [u32; REFUSALS.len()],
    dropped: u32,
    /// Why moving quality last stepped, if it did.
    why: Option<&'static str>,
}

impl Diag {
    fn active(&self) -> bool {
        self.why.is_some() || self.frames.iter().any(|&n| n > 0) || self.acks.iter().any(|&n| n > 0)
    }

    fn ack(&mut self, excess: Duration) {
        let band = if excess <= CLEAR_EXCESS {
            0
        } else if excess < CONGESTED_EXCESS {
            1
        } else if excess < SEVERE_EXCESS {
            2
        } else {
            3
        };
        self.acks[band] += 1;
        self.max_excess = self.max_excess.max(excess);
    }

    fn sent(&mut self, pass: Pass, bytes: usize, copy: bool) {
        let i = match pass {
            Pass::Moving => 0,
            Pass::Refine => 1,
            Pass::Fresh => 2,
        };
        self.frames[i] += 1;
        self.bytes[i] += bytes;
        self.copied += u32::from(copy);
    }
}

impl Session {
    fn new(id: u64, tx: Sink, view: View, visible: bool, now: Instant) -> Self {
        Self {
            id,
            tx,
            view,
            mon: 0,
            visible,
            dims: (0, 0),
            transport: None,
            service_info: None,
            wave: None,
            wave_retry: None,
            recovery: recovery::Recovery::default(),
            focus: strike::Focus::default(),
            viewport: None,
            viewport_waiting_for: None,
            pending_detail: None,
            detail_edges: Vec::new(),
            tiles: Tiles::default(),
            pending_since: None,
            seq: 0,
            acked: 0,
            inflight_bytes: 0,
            congested: false,
            min_rtt: MinRtt::default(),
            slow_acks: 0,
            moderate_acks: 0,
            quality_backoff: 0,
            clear_since: None,
            recover_hold: BACKOFF_RECOVER,
            last_recover_at: None,
            healthy_since: None,
            last_congested_ack: None,
            last_ack_at: None,
            bw_bps: None,
            link_free: None,
            tile_bytes: None,
            motion_bytes: [None; 3],
            sent_at: [None; SENT_RING],
            last_send: now,
            last_moving: None,
            last_large_motion: None,
            cursor: "",
            blocked: false,
            canvas_gen: None,
            pending_copy: None,
            diag: Diag::default(),
            last_stat: None,
            jpeg_primed: HashSet::new(),
            tile_cache: TileCache::default(),
            persistent: None,
            cache_pending: false,
            seed: None,
        }
    }

    /// Take in a capture that changed `screen` from generation `prev_gen`:
    /// as a copy (possibly composed with a pending copy not yet sent) plus
    /// what is left, when this client's canvas is known to show `prev_gen`,
    /// or else as changed tiles.
    fn note_capture(&mut self, screen: &Screen, prev_gen: u64) {
        if self.wave.is_some() || self.wave_retry.is_some() {
            self.cancel_wave(Instant::now());
        }
        self.locate_strike(screen);
        self.pending_detail = None;
        if let Some(v) = &mut self.viewport {
            v.covered = None;
        }
        match screen.probe {
            Probe::None => {}
            Probe::NoMatch => self.diag.missed += 1,
            Probe::TooLittle => self.diag.too_little += 1,
            Probe::Found => self.diag.found += 1,
        }

        // If a previous scroll copy is still waiting to go out, try composing this
        // capture's scroll directly onto it (eliminating `Superseded` drops on slow
        // links and composing consecutive odd deltas at `scale=2` into even ones).
        if let Some(prev) = self.pending_copy.take() {
            if self.view.copy
                && self.dims == (screen.width, screen.height)
                && prev.gen_after == prev_gen
                && let Some(sc) = screen.scroll.as_ref()
                && let Some(composed) = compose_pending(&prev, sc, screen, self.view.scale)
            {
                if composed.ready_for_scale {
                    self.tiles.dirty.copy_from_slice(&composed.residual);
                } else {
                    self.tiles.dirty.copy_from_slice(&composed.fallback);
                }
                self.pending_copy = Some(composed);
                return;
            }
            // Could not compose: restore the pending copy's fallback tiles and record drop.
            for (d, f) in self.tiles.dirty.iter_mut().zip(&prev.fallback) {
                *d |= *f;
            }
            if prev.ready_for_scale {
                self.diag.dropped += 1;
            } else {
                self.diag.refused[Refusal::Scale as usize] += 1;
            }
            if screen.scroll.is_some() {
                self.diag.refused[Refusal::Superseded as usize] += 1;
            }
            for (d, c) in self.tiles.dirty.iter_mut().zip(&screen.changed) {
                *d |= *c;
            }
            return;
        }

        let Some(sc) = screen.scroll.as_ref() else {
            for (d, c) in self.tiles.dirty.iter_mut().zip(&screen.changed) {
                *d |= *c;
            }
            return;
        };

        let refusal = if !self.view.copy {
            Some(Refusal::Off)
        } else if self.dims != (screen.width, screen.height) || self.canvas_gen != Some(prev_gen) {
            Some(Refusal::Behind)
        } else if self.tiles.dirty.contains(&true) {
            Some(Refusal::Pending)
        } else {
            None
        };
        if let Some(r) = refusal {
            self.diag.refused[r as usize] += 1;
            for (d, c) in self.tiles.dirty.iter_mut().zip(&screen.changed) {
                *d |= *c;
            }
            return;
        }

        let fits_all = sc.copies.iter().all(|op| op.copy.fits(self.view.scale, screen.width, screen.height));
        if fits_all {
            self.tiles.dirty.copy_from_slice(&sc.residual);
            self.pending_copy = Some(PendingCopy {
                copies: sc.copies.clone(),
                residual: sc.residual.clone(),
                fallback: screen.changed.clone(),
                gen_after: screen.generation,
                ready_for_scale: true,
            });
        } else {
            // Odd displacement at `scale > 1`: hold as a pending composition base so a
            // second odd scroll before `next_frame` can turn it even. Meanwhile `tiles.dirty`
            // holds `screen.changed`, so if `next_frame` runs first it sends tiles cleanly.
            self.tiles.dirty.copy_from_slice(&screen.changed);
            self.pending_copy = Some(PendingCopy {
                copies: sc.copies.clone(),
                residual: sc.residual.clone(),
                fallback: screen.changed.clone(),
                gen_after: screen.generation,
                ready_for_scale: false,
            });
        }
    }

    /// Drop a copy not yet sent; its changes go out as tiles instead.
    fn cancel_copy(&mut self) -> bool {
        let Some(p) = self.pending_copy.take() else { return false };
        for (d, f) in self.tiles.dirty.iter_mut().zip(&p.fallback) {
            *d |= *f;
        }
        p.ready_for_scale
    }

    /// Something for a moving frame to send.
    fn has_motion(&self) -> bool {
        self.pending_copy.as_ref().is_some_and(|p| p.ready_for_scale) || self.tiles.dirty.contains(&true)
    }

    fn in_flight(&self) -> u32 {
        self.seq.wrapping_sub(self.acked)
    }

    /// One frame in flight while congested; on a healthy link up to
    /// `MAX_INFLIGHT_SMALL` small frames, or `MAX_INFLIGHT` once what is in
    /// flight is large.
    fn max_inflight(&self) -> u32 {
        if self.congested || self.quality_backoff > 0 {
            1
        } else if self.inflight_bytes < SMALL_INFLIGHT_BYTES {
            MAX_INFLIGHT_SMALL
        } else {
            MAX_INFLIGHT
        }
    }

    /// How far moving quality may be backed off: at least two steps, so
    /// every preset can reach soft motion under congestion.
    fn max_backoff(&self) -> u8 {
        (self.view.quality.level() + 1).max(2)
    }

    /// When pacing lets a frame go beyond `max_inflight`: once the link, at
    /// its measured throughput, will have delivered what is in flight within
    /// `PACE_LEAD` (now, at the earliest). So frames sized to the link
    /// follow each other without a round trip in between, and without a
    /// queue. None while congested, at `PACED_MAX_INFLIGHT`, or before the
    /// link is measured: then only an ack makes room.
    fn paced_at(&self, now: Instant) -> Option<Instant> {
        if self.congested || self.in_flight() >= PACED_MAX_INFLIGHT || self.bw_bps.is_none() {
            return None;
        }
        Some(self.link_free.and_then(|at| at.checked_sub(PACE_LEAD)).map_or(now, |at| at.max(now)))
    }

    /// When a frame may next go out, if not now: once pacing allows, or
    /// after `STALL` without acks.
    fn send_ready_at(&self, now: Instant) -> Option<Instant> {
        if self.in_flight() < self.max_inflight() {
            return None;
        }
        let stall = self.last_send + STALL;
        match self.paced_at(now) {
            Some(at) if at <= now => None,
            Some(at) => Some(at.min(stall)),
            None => Some(stall),
        }
    }

    /// Normally refine with nothing in flight, or paced. The only repair
    /// owed immediately after packet one is for a startup preview. Let it
    /// follow while the preview is on the wire, saving a round trip.
    fn refine_room_at(&self, now: Instant) -> Option<Instant> {
        if self.wave.is_some() { return None; }
        let now = self.wave_retry.map_or(now, |at| at.max(now));
        if self.in_flight() == 0 || (self.seq == 1 && self.last_ack_at.is_none()) {
            Some(now)
        } else {
            self.paced_at(now)
        }
    }

    /// How long `bytes` take on the wire at the measured throughput.
    fn wire_time(&self, bytes: usize) -> Duration {
        self.bw_bps.map_or(Duration::ZERO, |bw| Duration::from_secs_f64(bytes as f64 / bw))
    }

    /// Whether a capture may update this session now: when it can send what
    /// the capture finds. Not while a copy waits to go out: another capture
    /// would replace it with all it changed as tiles.
    fn can_capture(&self, now: Instant) -> bool {
        self.visible
            && (self.dims == (0, 0) || (self.pending_copy.is_none() && self.send_ready_at(now).is_none_or(|at| at <= now)))
    }

    fn moving_interval(&self) -> Option<Duration> {
        (self.view.fps > 0).then(|| Duration::from_secs_f64(1.0 / self.view.fps as f64))
    }

    fn moving_ready_at(&self) -> Option<Instant> {
        self.last_moving.zip(self.moving_interval()).map(|(last, interval)| last + interval)
    }

    /// Record when a moving frame was paced: on the steady cadence slot when
    /// one just came due, or else anchored at capture time (`since`, if recent)
    /// so `moving_ready_at` stays aligned with `last_capture` and does not
    /// reject the next scheduled capture when diffing runs faster.
    fn note_moving(&mut self, now: Instant, since: Option<Instant>) {
        self.last_moving = Some(match self.moving_interval() {
            Some(interval) => {
                let anchor = since.filter(|&at| now.saturating_duration_since(at) < interval).unwrap_or(now);
                pace_slot(self.last_moving, interval, now, anchor)
            }
            None => now,
        });
    }

    /// Wait at least `REFINE_AFTER`, or two frame intervals when the client
    /// explicitly capped FPS low (e.g. 10 fps -> 200 ms) so motion does not
    /// prematurely refine between slow frames.
    fn refine_after(&self) -> Duration {
        if self.view.fps == 0 {
            return REFINE_AFTER;
        }
        REFINE_AFTER.max(Duration::from_secs_f64(2.0 / self.view.fps as f64))
    }

    /// Most tiles one refine frame may sharpen. Unlimited on a fast, healthy
    /// link; otherwise about `REFINE_WIRE_SECS` of wire time, so a big refine
    /// never holds up the next interaction for long.
    fn refine_budget(&self) -> usize {
        let healthy = !self.congested && self.quality_backoff == 0;
        if healthy && self.bw_bps.is_none_or(|bw| bw >= FAST_LINK_BPS) {
            return usize::MAX;
        }
        let per_tile = self.tile_bytes.unwrap_or(DEFAULT_TILE_BYTES).max(1.0);
        ((self.refine_target() / per_tile) as usize).max(MIN_REFINE_TILES)
    }

    fn refine_target(&self) -> f64 {
        self.bw_bps.map_or(REFINE_MIN_BYTES, |bw| (bw * REFINE_WIRE_SECS).clamp(REFINE_MIN_BYTES, REFINE_MAX_BYTES))
    }

    fn large_motion_hold_until(&self) -> Option<Instant> {
        self.last_large_motion.map(|at| at + LARGE_MOTION_REFINE_HOLD.max(self.refine_after()))
    }

    /// Bytes per tile of a moving frame `halvings` times smaller than the
    /// screen, from what was measured at that size or the nearest. Before
    /// any motion, sharp frames show what full size costs, so even the first
    /// moving frame fits the link.
    fn motion_tile_bytes(&self, halvings: usize) -> Option<f64> {
        (0..3)
            .filter_map(|h| self.motion_bytes[h].map(|b| (h, b)))
            .min_by_key(|&(h, _)| h.abs_diff(halvings))
            .or(self.tile_bytes.map(|b| (0, b)))
            .map(|(h, b)| b * HALVING_SHRINK.powi(h as i32 - halvings as i32))
    }

    /// How many times smaller than the view a moving frame of `dirty` tiles
    /// should go for the measured link to carry `MOTION_FPS` of them: 0
    /// (full), 1 (half, soft), else 2 (quarter, in Auto resolution only). 0
    /// until the link and the frames' sizes are measured.
    fn fit_halvings(&self, dirty: usize) -> u8 {
        let Some(bw) = self.bw_bps else { return 0 };
        let base = self.view.scale.trailing_zeros() as usize;
        let budget = bw / MOTION_FPS as f64;
        let fits = |h: usize| self.motion_tile_bytes((base + h).min(2)).is_none_or(|b| b * dirty as f64 <= budget);
        if fits(0) {
            0
        } else if fits(1) || !self.view.auto_scale {
            1
        } else {
            2
        }
    }

    fn note_motion_bytes(&mut self, factor: usize, bytes: usize, tiles: usize) {
        // A mixed overview and full-size patch estimates none of the ordinary scales.
        if factor == 8 {
            return;
        }
        if tiles >= MOTION_SAMPLE_TILES {
            let h = (factor.trailing_zeros() as usize).min(2);
            self.motion_bytes[h] = Some(ewma(self.motion_bytes[h], bytes as f64 / tiles as f64));
        }
    }

    /// JPEG quality and frame flags for a frame of `dirty` of `total` tiles.
    fn frame_params(&self, pass: Pass, dirty: usize, total: usize) -> (u8, u8) {
        // Tiny updates (typing, menus, hovers) stay crisp immediately even in
        // soft mode, while large motion (video, full-screen scroll) skips WebP
        // during the moving pass and refines losslessly once still.
        let small_update = dirty <= 16 && dirty * 20 <= total;
        let large_motion = dirty * 4 > total;
        let (quality, mut flags) = match pass {
            Pass::Fresh | Pass::Refine => {
                let (quality, full_chroma) = self.view.quality.still();
                (quality, FLAG_REFINE | if full_chroma { FLAG_FULL_CHROMA } else { 0 })
            }
            Pass::Moving => {
                // Under congestion, motion also goes out soft, whatever the
                // view asked for. In Auto resolution, step JPEG down one last
                // notch to q20 at maximum backoff once already at quarter-res.
                // And so does motion too big for the link at full size.
                let quality = self.view.quality.backoff(self.quality_backoff);
                let auto_soft = self.quality_backoff >= 2 || (quality == Quality::Lowest && self.quality_backoff >= 1);
                let soft = (self.view.soft || auto_soft || self.fit_halvings(dirty) >= 1) && !small_update;
                let extra_low = self.view.auto_scale
                    && soft
                    && self.quality_backoff >= self.max_backoff()
                    && (self.view.scale >= 2 || (self.view.quality == Quality::Lowest && self.view.soft));
                let q = if extra_low { 20 } else { quality.moving() };
                (q, if soft { FLAG_SOFT } else { 0 })
            }
        };
        // Soft motion is the cheaper way to send what keeps changing; the
        // lossless re-send follows once it stops. Large motion, and any
        // non-tiny motion under congestion, also uses JPEG while moving and
        // refines losslessly once still.
        let defer = pass == Pass::Moving && (large_motion || (self.quality_backoff >= 1 && !small_update));
        if self.view.lossless && flags & FLAG_SOFT == 0 && !defer {
            flags |= FLAG_LOSSLESS;
        }
        (quality, flags)
    }

    /// JPEG downscale factor for a frame of `dirty` tiles. In Auto
    /// resolution, severe congestion (or step 1 when already on `Lowest +
    /// soft`), or motion too big for the link at half size, drops moving
    /// frames to quarter resolution (`factor = 4`, ~3x smaller than half) and
    /// stretches them onto the existing canvas; explicit Full/Half keep their
    /// sharpness.
    fn encode_factor(&self, pass: Pass, flags: u8, dirty: usize) -> usize {
        let base = if flags & FLAG_SOFT != 0 { self.view.scale * 2 } else { self.view.scale };
        if !self.view.auto_scale || pass != Pass::Moving || flags & FLAG_SOFT == 0 {
            return base;
        }
        let quarter = self.quality_backoff >= self.max_backoff()
            || (self.view.quality == Quality::Lowest && self.view.soft && self.quality_backoff >= 1)
            || self.fit_halvings(dirty) >= 2;
        if quarter { (base * 2).min(4) } else { base }
    }

    fn record_sent(&mut self, seq: u32, at: Instant, bytes: usize, pass: Pass) {
        let behind_fresh = (1..self.in_flight()).any(|k| {
            let seq = self.acked.wrapping_add(k);
            self.sent_at[seq as usize % SENT_RING].is_some_and(|sent| sent.seq == seq && sent.pass == Pass::Fresh)
        });
        self.sent_at[seq as usize % SENT_RING] = Some(Sent { seq, at, bytes, pass, behind_fresh });
        self.inflight_bytes += bytes;
        if self.bw_bps.is_some() {
            let start = self.link_free.map_or(at, |free| free.max(at));
            self.link_free = Some(start + self.wire_time(bytes));
        }
    }

    /// Fold a sharp frame's size into the bytes-per-tile average.
    fn note_tile_bytes(&mut self, bytes: usize, tiles: usize) {
        if tiles > 0 {
            self.tile_bytes = Some(ewma(self.tile_bytes, bytes as f64 / tiles as f64));
        }
    }

    /// The client drew everything up to `seq` (acks are cumulative).
    fn ack(&mut self, seq: u32, now: Instant) {
        let covered = seq.wrapping_sub(self.acked).min(SENT_RING as u32);
        for k in 0..covered {
            let s = seq.wrapping_sub(k);
            if let Some(sent) = self.sent_at[s as usize % SENT_RING].filter(|sent| sent.seq == s) {
                self.inflight_bytes = self.inflight_bytes.saturating_sub(sent.bytes);
            }
        }
        self.acked = seq;
        if self.viewport_waiting_for.is_some_and(|fresh| seq.wrapping_sub(fresh) as i32 >= 0) {
            self.viewport_waiting_for = None;
        }
        if self.in_flight() == 0 {
            self.inflight_bytes = 0;
            self.link_free = None;
        }
        self.note_ack(seq, now);
    }

    /// Step moving quality down under congestion, doubling the recovery hold
    /// if a recent step back up quickly re-triggered congestion. `why` is
    /// for the stats.
    fn step_backoff(&mut self, now: Instant, why: &'static str) {
        if self.last_recover_at.is_some_and(|at| now.saturating_duration_since(at) < BACKOFF_FLAP_WINDOW) {
            self.recover_hold = (self.recover_hold * 2).min(BACKOFF_RECOVER_MAX);
            self.last_recover_at = None;
        }
        self.healthy_since = None;
        if self.quality_backoff < self.max_backoff() {
            self.quality_backoff += 1;
            self.diag.why = Some(why);
        }
    }

    /// No ack for `STALL`: forget what is in flight and back off as far as
    /// possible, as for severe congestion.
    fn stalled(&mut self, now: Instant) {
        self.recovery = recovery::Recovery::default();
        self.acked = self.seq;
        self.inflight_bytes = 0;
        self.link_free = None;
        self.congested = true;
        if self.last_recover_at.is_some_and(|at| now.saturating_duration_since(at) < BACKOFF_FLAP_WINDOW) {
            self.recover_hold = (self.recover_hold * 2).min(BACKOFF_RECOVER_MAX);
            self.last_recover_at = None;
        }
        self.quality_backoff = self.max_backoff();
        self.slow_acks = 0;
        self.moderate_acks = 0;
        self.clear_since = None;
        self.healthy_since = None;
        self.last_congested_ack = Some(now);
        self.diag.why = Some("stall");
    }

    fn note_ack(&mut self, seq: u32, now: Instant) {
        let Some(sent) = self.sent_at[seq as usize % SENT_RING].filter(|sent| sent.seq == seq) else {
            return;
        };
        let rtt = now.saturating_duration_since(sent.at);
        // A fresh picture is the biggest frame there is; its RTT is mostly
        // serialization and would hide later queueing if taken as baseline.
        // So is the RTT of a frame that waited behind it.
        if sent.pass != Pass::Fresh && !sent.behind_fresh {
            self.min_rtt.update(rtt, now);
        }
        let baseline = self.min_rtt.get();
        // What this frame should have taken on the wire, as the link was
        // measured before it.
        let wire = self.wire_time(sent.bytes);

        // Delivery throughput: this frame's bytes arrived once the previous
        // frame had, and no sooner than one baseline RTT after sending. Not
        // when this frame's own round trip is the baseline: that leaves it no
        // time on the wire, and the link would look fast.
        let start = (sent.at + baseline.unwrap_or_default()).max(self.last_ack_at.unwrap_or(sent.at));
        self.last_ack_at = Some(now);
        if sent.bytes >= LARGE_FRAME_BYTES && baseline.is_none_or(|b| b < rtt) {
            let wire = now.saturating_duration_since(start);
            let sample = sent.bytes as f64 / wire.max(BW_MIN_WIRE).as_secs_f64();
            // Too short to time: it shows the link is at least this fast.
            let floor_only = wire < BW_MIN_WIRE && self.bw_bps.is_some_and(|bw| bw >= sample);
            if !floor_only {
                self.bw_bps = Some(ewma(self.bw_bps, sample));
            }
        }

        let Some(baseline) = baseline else { return };
        let excess = rtt.saturating_sub(baseline);
        if self.view.auto_scale || self.transport.is_some() {
            self.recovery_ack(sent, now, excess);
        }
        self.diag.ack(excess);
        // Frames are sized and paced to the measured link, so a frame's own
        // time on the wire is expected: only waiting beyond it is queueing.
        // (A link slower than measured shows as queueing until the estimate
        // follows.) A moving frame that takes longer than `MOVING_WIRE` is
        // late for its size, and that counts: quality steps down for it.
        let own = if sent.pass == Pass::Moving { wire.min(MOVING_WIRE) } else { wire };
        let excess = excess.saturating_sub(own);
        let slow_on_link = self.bw_bps.is_some_and(|bw| sent.bytes as f64 / bw > SLOW_WIRE.as_secs_f64());
        let burst = sent.pass == Pass::Moving && (sent.bytes >= LARGE_FRAME_BYTES || slow_on_link);
        if excess >= CONGESTED_EXCESS {
            self.clear_since = None;
            self.healthy_since = None;
            self.moderate_acks = 0;
            self.last_congested_ack = Some(now);
            let severe = excess >= SEVERE_EXCESS;
            self.slow_acks = self.slow_acks.saturating_add(if severe { CONGESTED_STREAK } else { 1 });
            if self.slow_acks >= CONGESTED_STREAK {
                self.congested = true;
                if burst && self.quality_backoff < self.max_backoff() {
                    self.step_backoff(now, if severe { "severe" } else { "congested" });
                    self.slow_acks = 0;
                }
            }
            return;
        }
        // A tiny frame can slip past a queue of large ones; its clean ack
        // only counts once nothing has been congested for a while.
        if sent.bytes < TINY_FRAME_BYTES
            && self.last_congested_ack.is_some_and(|at| now.saturating_duration_since(at) < CLEAN_HOLD)
        {
            return;
        }
        self.slow_acks = 0;
        if excess <= CLEAR_EXCESS {
            self.moderate_acks = 0;
            self.congested = false;
            if self.quality_backoff > 0 {
                self.healthy_since = None;
                let since = *self.clear_since.get_or_insert(now);
                if now.duration_since(since) >= self.recover_hold {
                    self.quality_backoff -= 1;
                    self.last_recover_at = Some(now);
                    self.diag.why = Some("recover");
                    self.clear_since = (self.quality_backoff > 0).then_some(now);
                }
            } else {
                let since = *self.healthy_since.get_or_insert(now);
                if now.duration_since(since) >= BACKOFF_FLAP_WINDOW {
                    self.recover_hold = BACKOFF_RECOVER;
                }
            }
        } else {
            self.clear_since = None;
            self.healthy_since = None;
            // Sustained moderate queueing (50..100 ms): step moving quality down
            // before the router queue fills into packet drops and TCP RTO stalls.
            if burst && self.quality_backoff < self.max_backoff() {
                self.moderate_acks = self.moderate_acks.saturating_add(1);
                if self.moderate_acks >= MODERATE_STREAK {
                    self.moderate_acks = 0;
                    self.step_backoff(now, "moderate");
                }
            }
        }
    }

    fn next_tiles(&mut self, screen: &Screen, now: Instant, fresh: bool, moving_ready: bool) -> Option<(Vec<bool>, Pass)> {
        let room = self.refine_room_at(now).is_some_and(|at| at <= now);
        if (self.effective_viewport().is_some() || !self.detail_edges.is_empty()) && !(moving_ready && self.has_motion()) {
            if !room {
                return None;
            }
            if self.pending_detail.is_some() {
                // The VP8L bytes are ready. Run the ordinary frame and atlas
                // accounting with no additional tiles to encode.
                return Some((vec![false; self.tiles.dirty.len()], Pass::Refine));
            }
            return self.viewport_repairs(screen, now);
        }
        let refine_ready = room && self.large_motion_hold_until().is_none_or(|at| at <= now);
        let refine_after = self.refine_after();
        let max_tiles = self.refine_budget();
        self.tiles.next(now, fresh, moving_ready, refine_ready, refine_after, max_tiles)
    }

    /// The next frame this client is owed of `screen`, if any, with its
    /// tile state updated as though it were sent.
    fn next_frame(&mut self, screen: &Screen, now: Instant) -> Option<Built> {
        let fresh = self.dims != (screen.width, screen.height);
        if fresh {
            self.dims = (screen.width, screen.height);
            self.viewport_waiting_for = Some(self.seq.wrapping_add(1));
            self.viewport = None;
            self.pending_detail = None;
            self.detail_edges.clear();
            self.tiles.reset(screen.cols * screen.rows, screen.cols, now);
            self.pending_copy = None;
            self.seed = None;
            if self.persistent.is_none() || self.view.scale != 1 {
                self.tile_cache.reset();
            }
        }

        self.check_detail(screen, now);

        let moving_ready = self.moving_ready_at().is_none_or(|at| at <= now);
        // If an odd-delta copy at `scale > 1` wasn't composed to even before the
        // frame leaves, drop it now and count `Refusal::Scale` (tiles.dirty already
        // holds its fallback tiles).
        let ready_copies: Option<Vec<CopyOp>> = match self.pending_copy.as_ref() {
            Some(p) if p.ready_for_scale => Some(p.copies.clone()),
            Some(_) => {
                if moving_ready {
                    self.pending_copy = None;
                    self.diag.refused[Refusal::Scale as usize] += 1;
                }
                None
            }
            None => None,
        };
        // A pending copy goes out with the next moving frame, even one with
        // nothing else in it, and nothing may change the canvas before it.
        let (tiles, pass, before) = if ready_copies.is_some() {
            if !moving_ready {
                return None;
            }
            let before = self.tiles.lossy.clone();
            (self.tiles.take_moving(now), Pass::Moving, Some(before))
        } else {
            let (tiles, pass) = self.next_tiles(screen, now, fresh, moving_ready)?;
            (tiles, pass, None)
        };
        let total = tiles.len();
        let since = if pass == Pass::Refine { None } else { self.pending_since.take() };
        self.seq = self.seq.wrapping_add(1);
        if fresh && self.seq == 1 && self.last_ack_at.is_none()
            && let Some(factor) = screen.preview_factor(self.view.scale)
        {
            if self.view.cache && self.view.scale == 1
                && let Some(cache) = &mut self.persistent
                && let Some(frame) = cache.full_recall(screen, self.seq)
            {
                self.canvas_gen = Some(screen.generation);
                return Some(Built { frame, pass, dirty_count: total, total, since, factor: 1 });
            }
            // The entire canvas gets a plain JPEG. Skip tile puts and leave
            // the atlas reset pending for the first frame with sharp tiles.
            let frame = frame_message_with_factor(
                screen, &tiles, self.view.scale, factor, Quality::Lowest.moving(), FLAG_SOFT,
                self.seq, &[], &mut FrameOpts::default(),
            );
            self.canvas_gen = Some(screen.generation);
            self.tiles.lossy.fill(true);
            // Make these tiles due now. Motion still takes priority and
            // starts its own stillness timer on the tiles it changes.
            let changed_at = now.checked_sub(self.refine_after()).unwrap_or(now);
            self.tiles.changed_at.fill(changed_at);
            return Some(Built { frame, pass, dirty_count: total, total, since, factor });
        }
        let dirty_count = tiles.iter().filter(|&&t| t).count();
        if pass == Pass::Moving && ready_copies.is_none() && (1..=2).contains(&dirty_count) {
            self.focus.learn(&tiles, screen.cols, now);
        }
        let (quality, flags) = self.frame_params(pass, dirty_count, total);
        let factor = self.encode_factor(pass, flags, dirty_count);
        let copy_rects: Vec<CopyRect> = ready_copies.as_ref().map(|ops| ops.iter().map(|o| o.copy).collect()).unwrap_or_default();
        let use_pal = self.view.pal && self.view.lossless && flags & FLAG_SOFT == 0 && factor == self.view.scale;
        let use_webp_lossy = self.view.webp && webp_lossy::AVAILABLE && pass == Pass::Moving;
        let use_cache = self.view.cache && tiles.len() <= u16::MAX as usize;
        let candidate = self.effective_viewport().filter(|_| {
            pass == Pass::Moving && ready_copies.is_none() && dirty_count * 2 > total
        }).and_then(|v| v.candidate(self, now));
        if pass == Pass::Moving && ready_copies.is_none() && candidate.is_none()
            && let Some((frame, factor)) = self.scale_probe(screen, &tiles, dirty_count, factor, quality, now)
        {
            self.tiles.sent(&frame, true, now);
            self.canvas_gen = Some(screen.generation);
            return Some(Built { frame, pass, dirty_count, total, since, factor });
        }
        let mut encode_tiles = tiles;
        let mut cache_ctx = if use_cache {
            let mut persistent = self.persistent.as_deref_mut().filter(|_| self.view.scale == 1);
            let use_persistent = persistent.is_some();
            let reset = !use_persistent && self.tile_cache.take_reset();
            let dirty_idx: Vec<usize> = encode_tiles
                .iter()
                .enumerate()
                .filter_map(|(t, &on)| on.then_some(t))
                .collect();
            let hashed: Vec<(usize, u64)> = dirty_idx
                .par_iter()
                .map(|&t| (t, cache::hash_tile(&screen.buf, screen.width, screen.height, screen.cols, t)))
                .collect();
            let mut hashes = vec![None; encode_tiles.len()];
            let mut hits = Vec::new();
            let mut lookup = |t: usize, h, protected: bool| {
                hashes[t] = Some(h);
                if protected { return; }
                let slot = match persistent.as_deref_mut() {
                    Some(m) => m.get(h),
                    None => self.tile_cache.get(h),
                };
                if let Some(slot) = slot {
                    hits.push(CacheOp { tile: t as u16, slot });
                    encode_tiles[t] = false;
                }
            };
            // A protected edge must be repaired by a complete, exact draw.
            if (pass == Pass::Refine || use_persistent) && !self.detail_edges.is_empty() {
                for (t, h) in hashed {
                    lookup(t, h, self.detail_edges[t]);
                }
            } else {
                for (t, h) in hashed {
                    lookup(t, h, false);
                }
            }
            Some(CacheCtx {
                cache: &mut self.tile_cache,
                reset,
                allow_all_drawn: !use_persistent && pass != Pass::Moving,
                persistent,
                hits,
                hashes,
            })
        } else {
            None
        };
        let (patch, factor, flags, use_pal) = match candidate.and_then(|p| p.encode(screen, &encode_tiles)) {
            Some(viewport::Delivery::Separate(detail)) => {
                self.pending_detail = Some(detail);
                (None, 8, FLAG_SOFT, false)
            }
            Some(viewport::Delivery::Inline(r, data)) => (Some((r, data)), 8, FLAG_SOFT, false),
            None if self.pending_detail.is_some() => {
                debug_assert!(pass == Pass::Refine && dirty_count == 0);
                (self.pending_detail.take().map(viewport::Detail::payload), 1, FLAG_REFINE, false)
            }
            None => (None, factor, flags, use_pal),
        };
        if let Some((r, _)) = &patch && let Some(v) = &mut self.viewport {
            v.covered = Some(*r);
        }
        let mut opts = FrameOpts {
            edges: (patch.is_some() || !self.detail_edges.is_empty()).then_some(&mut self.detail_edges),
            patch: patch.map(|(r, bytes)| (r, bytes, self.tiles.lossy.as_slice())),
            pal: use_pal,
            strip: self.view.strip,
            webp_lossy: use_webp_lossy,
            jpeg_primed: self.view.strip.then_some(&mut self.jpeg_primed),
            cache: cache_ctx.as_mut(),
        };
        let frame = frame_message_with_factor(screen, &encode_tiles, self.view.scale, factor, quality, flags, self.seq, &copy_rects, &mut opts);
        if let (Some(ops), Some(lossy)) = (ready_copies, before) {
            self.tiles.carry_all(&ops, &frame.drawn, &lossy, now, screen.width, screen.height);
        }
        self.tiles.sent(&frame, pass == Pass::Moving, now);
        if pass == Pass::Moving && !self.detail_edges.is_empty() {
            for (edge, &lossy) in self.detail_edges.iter_mut().zip(&self.tiles.lossy) {
                if *edge && !lossy {
                    *edge = false;
                }
            }
            if !self.detail_edges.contains(&true) {
                self.detail_edges.clear();
            }
        }
        if pass != Pass::Refine {
            // Everything this client lacked is on its way.
            self.canvas_gen = Some(screen.generation);
            self.pending_copy = None;
        }
        Some(Built { frame, pass, dirty_count, total, since, factor })
    }

    fn send_text(&self, text: String) {
        (self.tx)(Out::Text(text));
    }

    /// When this session's `stat` is due, if the client wants them and there
    /// is anything to report: at once for a step of motion quality, else
    /// `STAT_EVERY` after the last, and never while nothing is sent or
    /// acknowledged.
    fn stat_at(&self, now: Instant) -> Option<Instant> {
        if !self.view.stat {
            return None;
        }
        if self.diag.why.is_some() {
            return Some(now);
        }
        self.diag.active().then(|| self.last_stat.map_or(now, |at| at + STAT_EVERY))
    }

    /// Tell the client what was counted since the last `stat`, and the state
    /// behind motion quality: how far it is backed off and why, and what the
    /// link looks like from here.
    fn send_stat(&mut self, now: Instant) {
        let d = std::mem::take(&mut self.diag);
        self.last_stat = Some(now);
        let ms = |d: Duration| (d.as_secs_f64() * 10_000.0).round() / 10.0;
        let mut scroll = serde_json::json!({
            "missed": d.missed, "small": d.too_little, "found": d.found, "copied": d.copied, "dropped": d.dropped,
        });
        for (name, n) in REFUSALS.iter().zip(d.refused) {
            scroll[*name] = n.into();
        }
        let budget = self.refine_budget();
        let v = &self.view;
        self.send_text(
            serde_json::json!({
                "t": "stat",
                "bo": self.quality_backoff,
                "max": self.max_backoff(),
                "why": d.why,
                "cong": self.congested,
                "bw": self.bw_bps.map(f64::round),
                "rtt0": self.min_rtt.get().map(ms),
                "hold": ms(self.recover_hold),
                "inflight": self.max_inflight(),
                "budget": (budget != usize::MAX).then_some(budget),
                "tile": self.tile_bytes.map(f64::round),
                "acks": d.acks,
                "xmax": ms(d.max_excess),
                "frames": d.frames,
                "bytes": d.bytes,
                "scroll": scroll,
                "view": {
                    "q": v.quality.name(), "scale": v.scale, "auto": v.auto_scale, "fps": v.fps,
                    "soft": v.soft, "lossless": v.lossless, "copy": v.copy,
                },
            })
            .to_string(),
        );
    }
}

/// A frame built for a session (`Session::next_frame`).
struct Built {
    frame: Frame,
    pass: Pass,
    /// Tiles asked for, of `total`.
    dirty_count: usize,
    total: usize,
    /// When the oldest change in it was captured.
    since: Option<Instant>,
    /// How many times smaller than the screen it was encoded.
    factor: usize,
}

/// What one client has of each tile, and so what it should be sent next.
#[derive(Default)]
struct Tiles {
    /// Tiles the client does not have the current content of.
    dirty: Vec<bool>,
    /// Tiles the client has only as a preview or at moving quality.
    lossy: Vec<bool>,
    /// When each tile last went out as a moving update.
    changed_at: Vec<Instant>,
    /// Tiles per row.
    cols: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Pass {
    /// The whole picture on connect or a view change. May be a preview on connect.
    Fresh,
    /// Regions that changed, at the "moving" quality.
    Moving,
    /// Regions that went out blurry and have since been still, sharp.
    Refine,
}

impl Tiles {
    fn reset(&mut self, count: usize, cols: usize, now: Instant) {
        self.dirty = vec![true; count];
        self.lossy = vec![false; count];
        self.changed_at = vec![now; count];
        self.cols = cols;
    }

    fn refine_deadlines(&self, refine_after: Duration) -> impl Iterator<Item = (usize, Instant)> + '_ {
        self.lossy.iter().zip(&self.dirty).zip(&self.changed_at).enumerate()
            .filter(|&(_, ((lossy, dirty), _))| *lossy && !*dirty)
            .map(move |(t, (_, changed_at))| (t, *changed_at + refine_after))
    }

    /// Pick the next frame's tiles. Live motion always takes priority over
    /// sharpening, and sharpening only runs when `refine_ready` (pipe idle)
    /// so heavy motion never triggers a large-refine congestion spiral. A
    /// refine takes whole tile rows, top first, up to about `max_tiles`; the
    /// rest wait for later refines, which motion can still preempt.
    fn next(
        &mut self,
        now: Instant,
        fresh: bool,
        moving_ready: bool,
        refine_ready: bool,
        refine_after: Duration,
        max_tiles: usize,
    ) -> Option<(Vec<bool>, Pass)> {
        if fresh {
            self.lossy.fill(false);
            let blank = vec![false; self.dirty.len()];
            return Some((std::mem::replace(&mut self.dirty, blank), Pass::Fresh));
        }
        if moving_ready && self.dirty.contains(&true) {
            return Some((self.take_moving(now), Pass::Moving));
        }
        if refine_ready {
            let ready: Vec<usize> =
                self.refine_deadlines(refine_after).filter(|&(_, at)| at <= now).map(|(t, _)| t).collect();
            if ready.is_empty() {
                return None;
            }
            let mut settled = vec![false; self.dirty.len()];
            let take = if ready.len() <= max_tiles { ready.len() } else { self.rows_within(&ready, max_tiles) };
            for &t in &ready[..take] {
                settled[t] = true;
                self.lossy[t] = false;
            }
            return Some((settled, Pass::Refine));
        }
        None
    }

    /// Every dirty tile, for a moving frame.
    fn take_moving(&mut self, now: Instant) -> Vec<bool> {
        for t in 0..self.dirty.len() {
            if self.dirty[t] {
                self.lossy[t] = true;
                self.changed_at[t] = now;
            }
        }
        let blank = vec![false; self.dirty.len()];
        std::mem::replace(&mut self.dirty, blank)
    }

    /// Propagate lossy state across all copy ops in a frame. Any fuzzy-matched
    /// copy marks its destination tiles lossy so they snap back exact on refine.
    fn carry_all(&mut self, ops: &[CopyOp], drawn: &[bool], lossy: &[bool], now: Instant, width: usize, height: usize) {
        for op in ops {
            self.carry(&op.copy, op.dx, op.dy, op.fuzzy, drawn, lossy, now, width, height);
        }
    }

    /// Tiles `copy` reproduces (inside its destination, not drawn by the
    /// frame: not in `drawn`) take on the quality of where they came from,
    /// as it was before the frame (`lossy`): blurry if any tile they overlap
    /// there was (or if `fuzzy`), timestamped at `now` so sharpening waits
    /// until scrolling stops.
    #[allow(clippy::too_many_arguments)]
    fn carry(&mut self, copy: &CopyRect, dx: isize, dy: isize, fuzzy: bool, drawn: &[bool], lossy: &[bool], now: Instant, width: usize, height: usize) {
        let cols = self.cols;
        let inside = copy.dst_tiles();
        for ty in inside.r0..inside.r1 {
            for tx in inside.c0..inside.c1 {
                let t = ty * cols + tx;
                if drawn[t] {
                    continue;
                }
                let (x, y) = (tx * TILE, ty * TILE);
                let (w, h) = (TILE.min(width - x), TILE.min(height - y));
                let (sx, sy) = ((x as isize - dx) as usize, (y as isize - dy) as usize);
                let mut blurry = fuzzy;
                if !blurry {
                    'src: for sty in sy / TILE..=(sy + h - 1) / TILE {
                        for stx in sx / TILE..=(sx + w - 1) / TILE {
                            if lossy[sty * cols + stx] {
                                blurry = true;
                                break 'src;
                            }
                        }
                    }
                }
                self.lossy[t] = blurry;
                if blurry {
                    self.changed_at[t] = now;
                }
            }
        }
    }

    /// How many of `ready` (ascending tile indices) make up whole rows of at
    /// most `max_tiles` tiles, or the first row if that alone is more.
    fn rows_within(&self, ready: &[usize], max_tiles: usize) -> usize {
        let cols = self.cols.max(1);
        let mut taken = 0;
        while taken < ready.len() {
            let row = ready[taken] / cols;
            let end = ready[taken..].iter().position(|&t| t / cols != row).map_or(ready.len(), |n| taken + n);
            if taken > 0 && end > max_tiles {
                break;
            }
            taken = end;
        }
        taken
    }

    /// Record what a frame drew (see [`Frame`]): drawn tiles now have that
    /// frame's quality, blurry for a moving pass unless drawn losslessly or
    /// recalled from the client's atlas, which holds only sharp tiles.
    fn sent(&mut self, frame: &Frame, moving: bool, now: Instant) {
        let flag = |v: &[bool], t: usize| v.get(t).copied().unwrap_or(false);
        for t in (0..frame.drawn.len()).filter(|&t| frame.drawn[t]) {
            let lossy = moving && !flag(&frame.exact, t) && !flag(&frame.recalled, t);
            if lossy && !self.lossy[t] {
                self.changed_at[t] = now;
            }
            self.lossy[t] = lossy;
        }
    }
}

/// A rectangle in pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rect {
    x: usize,
    y: usize,
    w: usize,
    h: usize,
}

/// A rectangle in tile coordinates (half-open `[c0, c1) x [r0, r1)`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct TileRect {
    c0: usize,
    r0: usize,
    c1: usize,
    r1: usize,
}

impl TileRect {
    fn area(self) -> usize {
        (self.c1 - self.c0) * (self.r1 - self.r0)
    }

    fn union(self, other: Self) -> Self {
        Self {
            c0: self.c0.min(other.c0),
            r0: self.r0.min(other.r0),
            c1: self.c1.max(other.c1),
            r1: self.r1.max(other.r1),
        }
    }

    fn extra_tiles(self, other: Self) -> usize {
        let u = self.union(other);
        let iw = self.c1.min(other.c1).saturating_sub(self.c0.max(other.c0));
        let ih = self.r1.min(other.r1).saturating_sub(self.r0.max(other.r0));
        u.area() - (self.area() + other.area() - iw * ih)
    }

    fn to_pixels(self, width: usize, height: usize) -> Rect {
        let (x, y) = (self.c0 * TILE, self.r0 * TILE);
        Rect {
            x,
            y,
            w: (self.c1 * TILE).min(width) - x,
            h: (self.r1 * TILE).min(height) - y,
        }
    }
}

/// Merge flagged tiles into rectangles: horizontal runs per tile row, then
/// runs with identical extents on consecutive rows are stacked.
#[cfg(test)]
fn merge(tiles: &[bool], cols: usize, rows: usize, width: usize, height: usize) -> Vec<Rect> {
    merge_with_coalesce(tiles, cols, rows, width, height, false)
}

/// Like [`merge`], optionally coalescing nearby fragmented rectangles so
/// video/scrolling does not send dozens of tiny JPEGs with repeated headers.
fn merge_with_coalesce(tiles: &[bool], cols: usize, rows: usize, width: usize, height: usize, do_coalesce: bool) -> Vec<Rect> {
    let mut rects = stack_tiles(tiles, cols, rows, false);
    if rects.len() > MAX_RECTS {
        rects = stack_tiles(tiles, cols, rows, true);
    }
    if do_coalesce && rects.len() > 1 {
        coalesce(&mut rects);
    }
    rects.into_iter().map(|r| r.to_pixels(width, height)).collect()
}

/// Merge nearby tile rectangles when dropping an extra JPEG header (~630 B),
/// seam, and browser decode call costs less than encoding a few unchanged tiles.
fn coalesce(rects: &mut Vec<TileRect>) {
    loop {
        let mut best: Option<(usize, usize, usize)> = None;
        for i in 0..rects.len() {
            for j in (i + 1)..rects.len() {
                let u = rects[i].union(rects[j]);
                let extra = rects[i].extra_tiles(rects[j]);
                if extra <= 4 || (extra <= 24 && extra * 5 <= u.area()) {
                    if best.is_none_or(|(b_extra, _, _)| extra < b_extra) {
                        best = Some((extra, i, j));
                        if extra == 0 {
                            break;
                        }
                    }
                }
            }
            if best.is_some_and(|(e, _, _)| e == 0) {
                break;
            }
        }
        let Some((_, i, j)) = best else { break };
        rects[i] = rects[i].union(rects[j]);
        rects.swap_remove(j);
    }
}

/// Rectangles of flagged tiles: runs per tile row (`coarse`: one run from the
/// first flagged tile to the last), stacked while consecutive rows match.
fn stack(tiles: &[bool], cols: usize, rows: usize, width: usize, height: usize, coarse: bool) -> Vec<Rect> {
    stack_tiles(tiles, cols, rows, coarse)
        .into_iter()
        .map(|r| r.to_pixels(width, height))
        .collect()
}

fn stack_tiles(tiles: &[bool], cols: usize, rows: usize, coarse: bool) -> Vec<TileRect> {
    let mut done: Vec<TileRect> = Vec::new();
    let mut open: Vec<(usize, usize, usize)> = Vec::new(); // (col0, col1, row0)
    for r in 0..=rows {
        let mut runs: Vec<(usize, usize)> = Vec::new();
        if r < rows {
            let row = &tiles[r * cols..(r + 1) * cols];
            if coarse {
                let first = row.iter().position(|&t| t);
                let last = row.iter().rposition(|&t| t);
                if let (Some(a), Some(b)) = (first, last) {
                    runs.push((a, b + 1));
                }
            } else {
                let mut c = 0;
                while c < cols {
                    if row[c] {
                        let start = c;
                        while c < cols && row[c] {
                            c += 1;
                        }
                        runs.push((start, c));
                    } else {
                        c += 1;
                    }
                }
            }
        }
        let mut next = Vec::with_capacity(runs.len());
        for &(c0, c1, r0) in &open {
            if runs.contains(&(c0, c1)) {
                next.push((c0, c1, r0));
            } else {
                done.push(TileRect { c0, r0, c1, r1: r });
            }
        }
        for &(c0, c1) in &runs {
            if !open.iter().any(|&(a, b, _)| (a, b) == (c0, c1)) {
                next.push((c0, c1, r));
            }
        }
        open = next;
    }
    done
}

/// Visit one row of rounded block averages. Full blocks use a constant
/// divisor of 4 or 16, and only partial edge blocks need a dynamic divisor.
fn downscale_row<const F: usize>(screen: &Screen, r: Rect, oy: usize, mut emit: impl FnMut([u8; 3])) {
    let stride = screen.width * 4;
    let y = r.y + oy * F;
    let rows = F.min(r.y + r.h - y);
    let first = y * stride + r.x * 4;
    let lines: [&[[u8; 4]]; F] = std::array::from_fn(|dy| {
        let offset = first + dy.min(rows - 1) * stride;
        screen.buf[offset..][..r.w * 4].as_chunks::<4>().0
    });
    let full_width = r.w / F * F;
    if rows == F {
        for x in (0..full_width).step_by(F) {
            let mut sum = [0u16; 3];
            for line in lines {
                for &[b, g, r, _] in &line[x..][..F] {
                    sum[0] += u16::from(b);
                    sum[1] += u16::from(g);
                    sum[2] += u16::from(r);
                }
            }
            let shift = (F * F).trailing_zeros();
            emit(sum.map(|v| ((v + (F * F / 2) as u16) >> shift) as u8));
        }
    }
    let edge_start = if rows == F { full_width } else { 0 };
    for x in (edge_start..r.w).step_by(F) {
        let cols = F.min(r.w - x);
        let mut sum = [0u16; 3];
        for line in &lines[..rows] {
            for &[b, g, r, _] in &line[x..x + cols] {
                sum[0] += u16::from(b);
                sum[1] += u16::from(g);
                sum[2] += u16::from(r);
            }
        }
        let count = (rows * cols) as u16;
        emit(sum.map(|v| ((v + count / 2) / count) as u8));
    }
}

/// Average blocks into packed BGRA so the JPEG encoder can use its
/// SIMD color conversion at reduced resolutions.
fn downscale(screen: &Screen, r: Rect, f: usize) -> (Vec<u8>, usize, usize) {
    let (ow, oh) = (r.w.div_ceil(f), r.h.div_ceil(f));
    let mut out = Vec::with_capacity(ow * oh * 4);
    for oy in 0..oh {
        let emit = |[b, g, r]: [u8; 3]| out.extend_from_slice(&[b, g, r, 255]);
        match f {
            2 => downscale_row::<2>(screen, r, oy, emit),
            4 => downscale_row::<4>(screen, r, oy, emit),
            8 => downscale_row::<8>(screen, r, oy, emit),
            _ => unreachable!("unsupported JPEG scale {f}"),
        }
    }
    (out, ow, oh)
}

/// A JPEG region borrowed from the screen, with no packed intermediate.
struct StridedBgra<'a> {
    data: &'a [u8],
    stride: usize,
    width: u16,
    height: u16,
}

impl ImageBuffer for StridedBgra<'_> {
    fn get_jpeg_color_type(&self) -> JpegColorType {
        JpegColorType::Ycbcr
    }

    fn width(&self) -> u16 {
        self.width
    }

    fn height(&self) -> u16 {
        self.height
    }

    fn fill_buffers(&self, y: u16, buffers: &mut [Vec<u8>; 4]) {
        let line = &self.data[usize::from(y) * self.stride..][..usize::from(self.width) * 4];
        let [luma, cb, cr, _] = buffers;
        for &[b, g, r, _] in line.as_chunks::<4>().0 {
            let (y, u, v) = rgb_to_ycbcr(r, g, b);
            luma.push(y);
            cb.push(u);
            cr.push(v);
        }
    }
}

/// Where a region shrunk by `scale` goes in the client's canvas.
/// Rectangles start on tile (or chunk) boundaries, so x and y divide evenly.
fn on_canvas(r: Rect, scale: usize) -> Rect {
    Rect { x: r.x / scale, y: r.y / scale, w: r.w.div_ceil(scale), h: r.h.div_ceil(scale) }
}

/// JPEG-encode one region, shrunk by `factor`. Returns where it goes in the
/// client's canvas (which is the screen shrunk by `scale`) and the bytes; the
/// client stretches the image to fill that rectangle.
fn encode_piece(screen: &Screen, r: Rect, scale: usize, factor: usize, quality: u8, full_chroma: bool) -> (Rect, Vec<u8>) {
    let (ow, oh) = (r.w.div_ceil(factor), r.h.div_ceil(factor));
    let mut out = Vec::with_capacity(ow * oh / 3 + 1024);
    let mut encoder = Encoder::new(&mut out, quality);
    encoder.set_sampling_factor(if full_chroma {
        SamplingFactor::R_4_4_4
    } else {
        SamplingFactor::R_4_2_0
    });
    encoder.set_chroma_subsampling_method(ChromaSubsamplingMethod::Average);
    let stride = screen.width * 4;
    let data = &screen.buf[r.y * stride + r.x * 4..];
    let result = if factor != 1 {
        let (pixels, _, _) = downscale(screen, r, factor);
        encoder.encode(&pixels, ow as u16, oh as u16, ColorType::Bgra)
    } else if r.w == screen.width {
        // Full-width rows are already packed, so keep SIMD colour conversion.
        encoder.encode(data, ow as u16, oh as u16, ColorType::Bgra)
    } else {
        encoder.encode_image(StridedBgra { data, stride, width: ow as u16, height: oh as u16 })
    };
    result.expect("JPEG encoding into memory cannot fail");
    (on_canvas(r, scale), out)
}

/// Encode one region as fast lossy VP8 WebP (`method = 0`), shrunk by `factor`.
fn encode_lossy_webp(screen: &Screen, r: Rect, scale: usize, factor: usize, quality: u8) -> Option<(Rect, Vec<u8>)> {
    let (ow, oh) = (r.w.div_ceil(factor), r.h.div_ceil(factor));
    let wq = webp_lossy::quality_for_moving(quality);
    let data = if factor != 1 {
        let (pixels, _, _) = downscale(screen, r, factor);
        webp_lossy::encode_bgra(&pixels, ow, oh, ow * 4, wq)?
    } else {
        let stride = screen.width * 4;
        let start = r.y * stride + r.x * 4;
        webp_lossy::encode_bgra(&screen.buf[start..], ow, oh, stride, wq)?
    };
    Some((on_canvas(r, scale), data))
}

/// Colour of tiles painted over in a lossless piece (they go out as JPEG).
const FLAT: [u8; 3] = [128, 128, 128];

/// Losslessly encode one region at the canvas scale as WebP. Read each exact
/// tile span in place, or average it at half size. JPEG covers the flat spans.
fn encode_lossless(screen: &Screen, r: Rect, scale: usize, exact: &[bool]) -> (Rect, Vec<u8>) {
    let (ow, oh) = (r.w.div_ceil(scale), r.h.div_ceil(scale));
    let out = webp::encode(ow, oh, |oy, row| {
        let y = r.y + oy * scale;
        let tiles = &exact[y / TILE * screen.cols + r.x / TILE..];
        for (col, (span, &is_exact)) in row.chunks_mut(TILE / scale).zip(tiles).enumerate() {
            if !is_exact {
                span.fill(FLAT);
                continue;
            }
            let x = r.x + col * TILE;
            if scale == 1 {
                let line = &screen.buf[(y * screen.width + x) * 4..][..span.len() * 4];
                for (dst, &[b, g, r, _]) in span.iter_mut().zip(line.as_chunks::<4>().0) {
                    *dst = [r, g, b];
                }
            } else {
                let tile = Rect { x, w: TILE.min(r.x + r.w - x), ..r };
                let mut dst = span.iter_mut();
                downscale_row::<2>(screen, tile, oy, |[b, g, r]| *dst.next().unwrap() = [r, g, b]);
            }
        }
    });
    (on_canvas(r, scale), out)
}

/// Compose an incoming scroll `sc` onto an unsent `PendingCopy` `prev` so that
/// consecutive captures while a frame is waiting to leave collapse into a single
/// direct shift `(dx1 + dx2, dy1 + dy2)` from the client's current canvas.
/// Also lets consecutive odd deltas at `scale > 1` compose into an even delta.
fn compose_pending(prev: &PendingCopy, sc: &ScreenScroll, screen: &Screen, scale: usize) -> Option<PendingCopy> {
    let first_prev = prev.copies.first()?;
    let first_sc = sc.copies.first()?;
    if !prev.copies.iter().all(|op| (op.dx, op.dy) == (first_prev.dx, first_prev.dy)) {
        return None;
    }
    if !sc.copies.iter().all(|op| (op.dx, op.dy) == (first_sc.dx, first_sc.dy)) {
        return None;
    }
    let dx = first_prev.dx + first_sc.dx;
    let dy = first_prev.dy + first_sc.dy;
    if dx == 0 && dy == 0 {
        return None;
    }
    let fuzzy = prev.copies.iter().any(|op| op.fuzzy) || sc.copies.iter().any(|op| op.fuzzy);
    let cols = screen.cols;
    let rows = screen.rows;
    let total = cols * rows;

    // Tiles in G1 that were cleanly reproduced from G0 by `(dx1, dy1)`.
    let mut prev_shifted = vec![false; total];
    for op in &prev.copies {
        let inside = op.copy.dst_tiles();
        for ty in inside.r0..inside.r1 {
            for tx in inside.c0..inside.c1 {
                let t = ty * cols + tx;
                if !prev.residual[t] {
                    prev_shifted[t] = true;
                }
            }
        }
    }

    // Tiles in G2 reproduced cleanly from G1 by `(dx2, dy2)` whose G1 source came
    // cleanly from G0 by `(dx1, dy1)` — so G2[t] == G0[t - (dx, dy)]!
    let mut survived = vec![false; total];
    let mut survived_count = 0usize;
    let mut bbox: Option<TileRect> = None;
    for op in &sc.copies {
        let inside = op.copy.dst_tiles();
        for ty in inside.r0..inside.r1 {
            for tx in inside.c0..inside.c1 {
                let t = ty * cols + tx;
                if sc.residual[t] {
                    continue;
                }
                let b = screen.tile_box(tx, ty);
                // Check G1 source rectangle stays inside prev_shifted tiles.
                let (s1x, s1y) = (b.x as isize - first_sc.dx, b.y as isize - first_sc.dy);
                let (s0x, s0y) = (b.x as isize - dx, b.y as isize - dy);
                if s1x < 0
                    || s1y < 0
                    || s1x as usize + b.w > screen.width
                    || s1y as usize + b.h > screen.height
                    || s0x < 0
                    || s0y < 0
                    || s0x as usize + b.w > screen.width
                    || s0y as usize + b.h > screen.height
                {
                    continue;
                }
                let (s1x, s1y) = (s1x as usize, s1y as usize);
                let mut ok = true;
                'check: for sty in s1y / TILE..=(s1y + b.h - 1) / TILE {
                    for stx in s1x / TILE..=(s1x + b.w - 1) / TILE {
                        if !prev_shifted[sty * cols + stx] {
                            ok = false;
                            break 'check;
                        }
                    }
                }
                if ok {
                    survived[t] = true;
                    survived_count += 1;
                    let tr = TileRect { c0: tx, r0: ty, c1: tx + 1, r1: ty + 1 };
                    bbox = Some(bbox.map_or(tr, |u| u.union(tr)));
                }
            }
        }
    }
    if survived_count < SCROLL_MIN_COPIED {
        return None;
    }

    let fallback: Vec<bool> = prev.fallback.iter().zip(&screen.changed).map(|(&a, &b)| a || b).collect();
    let mut residual = fallback.clone();
    let dst = bbox?.to_pixels(screen.width, screen.height);
    let (sx, sy) = (dst.x as isize - dx, dst.y as isize - dy);
    if sx < 0 || sy < 0 || sx as usize + dst.w > screen.width || sy as usize + dst.h > screen.height {
        return None;
    }
    let copy = CopyRect { src_x: sx as usize, src_y: sy as usize, dst_x: dst.x, dst_y: dst.y, w: dst.w, h: dst.h };
    let inside = copy.dst_tiles();
    for ty in inside.r0..inside.r1 {
        for tx in inside.c0..inside.c1 {
            let t = ty * cols + tx;
            residual[t] = !survived[t];
        }
    }
    let ready_for_scale = copy.fits(scale, screen.width, screen.height);
    Some(PendingCopy {
        copies: vec![CopyOp { copy, dx, dy, fuzzy }],
        residual,
        fallback,
        gen_after: screen.generation,
        ready_for_scale,
    })
}

/// Whether at least three quarters of a tile's pixels repeat the one to
/// their left or above, estimated via a fast strided local-neighbour sample
/// (4-8x fewer reads than scanning all 4096 pixels). Ignore the fourth byte.
fn looks_flat(screen: &Screen, tile: usize) -> bool {
    let (x0, y0) = (tile % screen.cols * TILE, tile / screen.cols * TILE);
    let (w, h) = (TILE.min(screen.width - x0), TILE.min(screen.height - y0));
    let stride = screen.width * 4;
    let read = |p: &[u8]| u32::from_le_bytes([p[0], p[1], p[2], 0]);
    let step_y = if h >= 16 { 2 } else { 1 };
    let step_x = if w >= 16 { 2 } else { 1 };
    let sample_rows = h.div_ceil(step_y);
    let sample_cols = w.div_ceil(step_x);
    let total = sample_rows * sample_cols;
    let max_misses = total / 4;
    let min_repeats = total - max_misses;
    let mut misses = 0;
    let mut repeats = 0;

    for ly in (0..h).step_by(step_y) {
        let y = y0 + ly;
        let row = &screen.buf[y * stride + x0 * 4..][..w * 4];
        let above = (ly > 0).then(|| &screen.buf[(y - 1) * stride + x0 * 4..][..w * 4]);
        for lx in (0..w).step_by(step_x) {
            let v = read(&row[lx * 4..lx * 4 + 4]);
            let eq_left = lx > 0 && v == read(&row[(lx - 1) * 4..lx * 4]);
            let eq_above = above.is_some_and(|a| v == read(&a[lx * 4..lx * 4 + 4]));
            if eq_left || eq_above {
                repeats += 1;
                if repeats >= min_repeats {
                    return true;
                }
            } else {
                misses += 1;
                if misses > max_misses {
                    return false;
                }
            }
        }
    }
    repeats >= min_repeats
}

/// Bridge small flat gaps between photo tiles within a covered row run.
fn photo_spans(covered: &[bool], photo: &[bool], cols: usize) -> Vec<bool> {
    const MAX_PHOTO_GAP: usize = 2;
    let mut spans = vec![false; covered.len()];
    for row in (0..covered.len()).step_by(cols) {
        let mut last_photo = None;
        for t in row..row + cols {
            if !covered[t] {
                last_photo = None;
            } else if photo[t] {
                let from = last_photo.filter(|&last| t - last <= MAX_PHOTO_GAP + 1).unwrap_or(t);
                spans[from..=t].fill(true);
                last_photo = Some(t);
            }
        }
    }
    spans
}

/// Tight tile-aligned bounds of the exact pixels within a lossless chunk.
fn exact_bounds(r: Rect, exact: &[bool], cols: usize) -> Option<Rect> {
    let mut left = r.x + r.w;
    let mut top = r.y + r.h;
    let mut right = r.x;
    let mut bottom = r.y;
    for y in (r.y..r.y + r.h).step_by(TILE) {
        for x in (r.x..r.x + r.w).step_by(TILE) {
            if exact[y / TILE * cols + x / TILE] {
                left = left.min(x);
                top = top.min(y);
                right = right.max((x + TILE).min(r.x + r.w));
                bottom = bottom.max((y + TILE).min(r.y + r.h));
            }
        }
    }
    (left < right).then(|| Rect { x: left, y: top, w: right - left, h: bottom - top })
}

/// Mark the tiles a list of rectangles covers.
fn cover(rects: &[Rect], cols: usize, tiles: &mut [bool]) {
    for r in rects {
        for ty in r.y / TILE..(r.y + r.h).div_ceil(TILE) {
            tiles[ty * cols + r.x / TILE..ty * cols + (r.x + r.w).div_ceil(TILE)].fill(true);
        }
    }
}

/// Cut rectangles into pieces at most `max_rows` high, to encode in parallel.
fn chunks(rects: Vec<Rect>, max_rows: usize) -> Vec<Rect> {
    let mut pieces = Vec::new();
    for r in rects {
        let mut y = r.y;
        while y < r.y + r.h {
            let h = max_rows.min(r.y + r.h - y);
            pieces.push(Rect { y, h, ..r });
            y += h;
        }
    }
    pieces
}

/// Bytes before the first rectangle.
const HEADER: usize = 17;
/// Frame flag: colour kept at full resolution (JPEG 4:4:4 instead of 4:2:0).
const FLAG_FULL_CHROMA: u8 = 1;
/// Frame flag: a sharp re-send of regions that went out blurry.
const FLAG_REFINE: u8 = 2;
/// Frame flag: encoded below canvas resolution, to be stretched.
const FLAG_SOFT: u8 = 4;
/// Frame flag: each rectangle carries a format byte (0 JPEG, 1 WebP,
/// 2 stripped JPEG, 3 palette+deflate batch) between its position and its length.
const FLAG_LOSSLESS: u8 = 8;
/// Frame flag: before the rectangles, a u16 count of copies within the
/// canvas, each u16 source x, y, destination x, y, width, height, done in
/// order before anything is drawn. Only for a client that asked (`copy=1`).
const FLAG_COPY: u8 = 16;
/// Frame flag: after any copies and before the rectangles, a tile-cache delta
/// (`u8 hdr`, `u16 hits`, `(u16 tile, u16 slot)*`, `u16 puts`, `(u16 tile, u16 slot)*`).
/// Only for a client that asked (`cache=1`). Header bit 2 identifies a
/// negotiated OPFS delta, with a little-endian u64 hash after each put.
const FLAG_CACHE: u8 = 32;

/// Rectangle format codes (sent per rect whenever `FLAG_LOSSLESS` is set).
const FMT_JPEG: u8 = 0;
const FMT_WEBP: u8 = 1;
const FMT_JPEG_STRIPPED: u8 = 2;
const FMT_PALETTE: u8 = 3;

/// Fixed layout of `jpeg-encoder`'s baseline header (`SOI + APP0 + SOF0 + DQT + DHT + SOS`)
/// and trailing `EOI (0xFF 0xD9)`.
const JPEG_HDR_LEN: usize = 623;
const JPEG_DIMS_OFF: usize = 25;

/// True when `jpg` matches `jpeg-encoder`'s fixed 623-byte baseline header so
/// its DQT/DHT/SOS tables can be cached once per `(quality, full_chroma)`.
fn is_strippable_jpeg(jpg: &[u8]) -> bool {
    jpg.len() >= JPEG_HDR_LEN + 2
        && jpg[0] == 0xFF
        && jpg[1] == 0xD8
        && jpg[20] == 0xFF
        && jpg[21] == 0xC0
        && jpg[39] == 0xFF
        && jpg[40] == 0xDB
        && jpg[609] == 0xFF
        && jpg[610] == 0xDA
        && jpg[611] == 0x00
        && jpg[612] == 0x0C
        && jpg[jpg.len() - 2] == 0xFF
        && jpg[jpg.len() - 1] == 0xD9
}

/// Strip the 623-byte baseline header and 2-byte EOI, leaving `[H_hi, H_lo, W_hi, W_lo, scan...]`.
fn strip_jpeg_payload(jpg: &[u8]) -> Vec<u8> {
    let scan = &jpg[JPEG_HDR_LEN..jpg.len() - 2];
    let mut out = Vec::with_capacity(4 + scan.len());
    out.extend_from_slice(&jpg[JPEG_DIMS_OFF..JPEG_DIMS_OFF + 4]);
    out.extend_from_slice(scan);
    out
}

struct CacheCtx<'a> {
    cache: &'a mut TileCache,
    persistent: Option<&'a mut opfs_cache::Mirror>,
    reset: bool,
    /// Only the volatile atlas accepts sharp JPEGs from Fresh/Refine.
    allow_all_drawn: bool,
    /// Recalls found for tiles left out of `tiles`; a frame keeps only those
    /// no encoded rectangle covers.
    hits: Vec<CacheOp>,
    hashes: Vec<Option<u64>>,
}

/// Optional bandwidth features negotiated for a single frame build.
#[derive(Default)]
struct FrameOpts<'a> {
    patch: Option<(Rect, Vec<u8>, &'a [bool])>,
    edges: Option<&'a mut Vec<bool>>,
    pal: bool,
    strip: bool,
    webp_lossy: bool,
    jpeg_primed: Option<&'a mut HashSet<(u8, bool)>>,
    cache: Option<&'a mut CacheCtx<'a>>,
}

/// One frame message, and what it does to the client's picture.
struct Frame {
    msg: Vec<u8>,
    /// Tiles the frame draws: those asked for, and more when a coarse merge
    /// takes in whole rows.
    drawn: Vec<bool>,
    /// Of those, the ones drawn losslessly (none without FLAG_LOSSLESS):
    /// RGB-exact at the canvas scale.
    exact: Vec<bool>,
    /// Of those, the ones recalled from the client's tile atlas (empty
    /// without recalls). Sharp, since only sharp tiles are put there, but
    /// not certified exact: a sharp pass may have drawn them as JPEG.
    recalled: Vec<bool>,
}

/// Build one frame message for a canvas of the screen shrunk by `scale`.
///
/// Layout (little-endian): u8 kind = 1, u32 seq, u16 width, u16 height,
/// u16 count, u32 host time in microseconds (filled in by the caller once
/// encoding is done), u8 JPEG quality, u8 flags; then per rectangle u16 x,
/// u16 y, u16 w, u16 h (where to draw it on the canvas), with FLAG_LOSSLESS
/// a u8 format (0 JPEG, 1 WebP), then u32 length and the image bytes. A JPEG
/// may be smaller than w x h; it is stretched to fit. Rectangles are drawn
/// in order: lossless pieces come first, with their photo-like tiles painted
/// flat, and JPEG rectangles over those tiles after. With `copy`, FLAG_COPY
/// is set and the copy, in canvas pixels, comes before the rectangles.
#[cfg(test)]
fn frame_message(screen: &Screen, tiles: &[bool], scale: usize, quality: u8, flags: u8, seq: u32, copy: Option<CopyRect>) -> Frame {
    let factor = if flags & FLAG_SOFT != 0 { scale * 2 } else { scale };
    let copies: Vec<CopyRect> = copy.into_iter().collect();
    frame_message_with_factor(screen, tiles, scale, factor, quality, flags, seq, &copies, &mut FrameOpts::default())
}

#[allow(clippy::too_many_arguments)]
fn frame_message_with_factor(
    screen: &Screen,
    tiles: &[bool],
    scale: usize,
    factor: usize,
    quality: u8,
    flags: u8,
    seq: u32,
    copies: &[CopyRect],
    opts: &mut FrameOpts<'_>,
) -> Frame {
    let mut wire_flags = if !copies.is_empty() { flags | FLAG_COPY } else { flags };
    let full_chroma = flags & FLAG_FULL_CHROMA != 0;
    let lossless = flags & FLAG_LOSSLESS != 0;
    let use_vp8l = lossless || (flags & FLAG_REFINE != 0 && opts.edges.is_some());
    let use_pal = opts.pal && factor == scale;
    let jpeg_only = !use_vp8l && !use_pal;
    // Bridging a gap between misses would re-encode an exact persistent
    // hit, and on a moving pass may replace it with lossy pixels.
    let rects = if opts.cache.as_ref().is_some_and(|c| c.persistent.is_some() && !c.hits.is_empty()) {
        stack(tiles, screen.cols, screen.rows, screen.width, screen.height, false)
    } else {
        merge_with_coalesce(tiles, screen.cols, screen.rows, screen.width, screen.height, jpeg_only)
    };
    let mut covered = vec![false; tiles.len()];
    cover(&rects, screen.cols, &mut covered);
    // Merging can bridge clean tiles. Never overwrite a partial lossless
    // patch in such a gap, even temporarily or after the viewer zooms out.
    let rects = if let Some(edges) = opts.edges.as_deref()
        && viewport::exclude_clean_edges(edges, tiles, &mut covered)
    {
        stack(&covered, screen.cols, screen.rows, screen.width, screen.height, false)
    } else {
        rects
    };
    let jpeg_chunk_rows = CHUNK_ROWS * factor;

    // 1. Optional bit-exact palette+deflate batch on tiles with <= 16 distinct
    //    colors. Palette tiles are marked exact so they need no refine pass,
    //    and are drawn last so they cleanly overwrite any `FLAT` hole left
    //    inside a VP8L chunk's bounding box.
    let (pal_bytes, pal_mask) = if use_pal {
        palette::encode_batch(&screen.buf, screen.width, screen.height, screen.cols, scale, &covered)
    } else {
        (Vec::new(), vec![false; tiles.len()])
    };

    // 2. Partition remaining tiles (`covered && !pal_mask`):
    //    When `use_vp8l` is active, flat tiles with >16 distinct colors (e.g.
    //    ClearType text, colored icons, syntax highlighting) still go through
    //    lossless VP8L while photo tiles go through JPEG/lossy-WebP.
    let (lossless, jpeg, vp8l_exact, mut exact) = if use_vp8l {
        let mut vp8l_exact: Vec<bool> = (0..tiles.len())
            .into_par_iter()
            .map(|t| lossless && covered[t] && !pal_mask[t] && looks_flat(screen, t))
            .collect();
        let photo: Vec<bool> = (0..tiles.len())
            .map(|t| covered[t] && !pal_mask[t] && !vp8l_exact[t])
            .collect();
        let mut spans = photo_spans(&covered, &photo, screen.cols);
        if flags & FLAG_REFINE != 0 && let Some(edges) = opts.edges.as_deref() {
            for (t, &edge) in edges.iter().enumerate() {
                if edge && covered[t] && !pal_mask[t] {
                    spans[t] = false;
                    vp8l_exact[t] = true;
                }
            }
        }
        let jpeg = stack(&spans, screen.cols, screen.rows, screen.width, screen.height, false);
        for (e, &d) in vp8l_exact.iter_mut().zip(&spans) {
            *e &= !d;
        }
        let lossless: Vec<Rect> = chunks(rects, CHUNK_ROWS)
            .into_iter()
            .filter_map(|r| exact_bounds(r, &vp8l_exact, screen.cols))
            .collect();
        let exact: Vec<bool> = pal_mask.iter().zip(&vp8l_exact).map(|(&p, &v)| p || v).collect();
        (lossless, chunks(jpeg, jpeg_chunk_rows), vp8l_exact, exact)
    } else if use_pal {
        let remaining: Vec<bool> = covered.iter().zip(&pal_mask).map(|(&c, &p)| c && !p).collect();
        let jpeg = stack(&remaining, screen.cols, screen.rows, screen.width, screen.height, false);
        (Vec::new(), chunks(jpeg, jpeg_chunk_rows), Vec::new(), pal_mask)
    } else {
        (Vec::new(), chunks(rects, jpeg_chunk_rows), Vec::new(), Vec::new())
    };

    // Draw order: VP8L chunks first (may contain FLAT holes), then JPEG/lossy-WebP
    // rects over photo holes, then palette batch directly onto its exact tiles.
    let use_webp_lossy = opts.webp_lossy;
    let jobs: Vec<(Rect, bool)> = lossless.iter().map(|&r| (r, true)).chain(jpeg.iter().map(|&r| (r, false))).collect();
    let mut parts: Vec<(Rect, u8, Vec<u8>)> = jobs
        .par_iter()
        .map(|&(r, webp)| {
            if webp {
                let (at, data) = encode_lossless(screen, r, scale, &vp8l_exact);
                (at, FMT_WEBP, data)
            } else if use_webp_lossy && let Some((at, data)) = encode_lossy_webp(screen, r, scale, factor, quality) {
                (at, FMT_WEBP, data)
            } else {
                let (at, data) = encode_piece(screen, r, scale, factor, quality, full_chroma);
                (at, FMT_JPEG, data)
            }
        })
        .collect();

    // Self-priming JPEG header stripping (sequential so chunk 0 primes chunks 1..N
    // in the same frame, matching client parse order).
    if opts.strip
        && let Some(primed) = opts.jpeg_primed.as_deref_mut()
    {
        let key = (quality, full_chroma);
        for (_, fmt, data) in &mut parts {
            if *fmt == FMT_JPEG && is_strippable_jpeg(data) {
                if primed.contains(&key) {
                    *data = strip_jpeg_payload(data);
                    *fmt = FMT_JPEG_STRIPPED;
                } else {
                    primed.insert(key);
                }
            }
        }
    }

    if !pal_bytes.is_empty() {
        let canvas = Rect { x: 0, y: 0, w: screen.width.div_ceil(scale), h: screen.height.div_ceil(scale) };
        parts.push((canvas, FMT_PALETTE, pal_bytes));
    }

    if let Some(edges) = opts.edges.as_deref_mut() {
        for (edge, &drawn) in edges.iter_mut().zip(&covered) {
            if drawn {
                *edge = false;
            }
        }
        if let Some((r, data, pending)) = opts.patch.take() {
            viewport::mark(screen, r, pending, &mut covered, &mut exact, edges);
            parts.push((r, FMT_WEBP, data));
        } else if !edges.contains(&true) {
            edges.clear();
        }
    }
    if parts.iter().any(|(_, fmt, _)| *fmt != FMT_JPEG) {
        wire_flags |= FLAG_LOSSLESS;
    }

    let mut recalled = Vec::new();
    let cache_delta = if let Some(ctx) = opts.cache.as_deref_mut() {
        let mut delta = CacheDelta {
            reset: ctx.reset,
            half_tile: scale == 2,
            hits: std::mem::take(&mut ctx.hits),
            persistent: ctx.persistent.is_some(),
            ..CacheDelta::default()
        };
        // Drop any hit that coalescing pulled into an encoded rectangle
        // anyway: that rectangle draws over the recall, so the tile has its
        // codec's quality, not the recall's (see the merge below).
        delta.hits.retain(|op| !covered[op.tile as usize]);
        // Only insert sharp tiles (Fresh/Refine, or single-pass exact Palette/VP8L).
        for t in 0..covered.len() {
            if !covered[t] {
                continue;
            }
            if !ctx.allow_all_drawn && !exact.get(t).copied().unwrap_or(false) {
                continue;
            }
            let h = ctx.hashes[t]
                .unwrap_or_else(|| cache::hash_tile(&screen.buf, screen.width, screen.height, screen.cols, t));
            let slot = if let Some(m) = &mut ctx.persistent {
                if opts.edges.as_deref().and_then(|edges| edges.get(t)) == Some(&true) { continue; }
                if delta.puts.len() == opfs_cache::SLOTS { break; }
                let slot = m.put(h);
                if slot.is_some() { delta.hashes.push(h); }
                slot
            } else {
                ctx.cache.put_if_new(h)
            };
            if let Some(slot) = slot {
                delta.puts.push(CacheOp { tile: t as u16, slot });
            }
        }
        // The recalls that survived draw their tiles: Session marks them
        // clean and, being recalled, sharp.
        if !delta.hits.is_empty() {
            recalled.resize(covered.len(), false);
            for op in &delta.hits {
                covered[op.tile as usize] = true;
                recalled[op.tile as usize] = true;
            }
        }
        if !delta.is_empty() {
            wire_flags |= FLAG_CACHE;
            Some(delta)
        } else {
            None
        }
    } else {
        None
    };

    let msg = wire_message(screen, scale, quality, wire_flags, seq, copies, cache_delta.as_ref(), &parts);
    Frame { msg, drawn: covered, exact, recalled }
}

#[allow(clippy::too_many_arguments)]
fn wire_message(
    screen: &Screen, scale: usize, quality: u8, wire_flags: u8, seq: u32,
    copies: &[CopyRect], cache_delta: Option<&CacheDelta>, parts: &[(Rect, u8, Vec<u8>)],
) -> Vec<u8> {
    let cache_bytes = cache_delta.map_or(0, |d| 5 + (d.hits.len() + d.puts.len()) * 4 + d.hashes.len() * 8);
    let mut msg = Vec::with_capacity(HEADER + cache_bytes + parts.iter().map(|(_, _, d)| d.len() + 13).sum::<usize>());
    msg.push(1u8);
    msg.extend_from_slice(&seq.to_le_bytes());
    msg.extend_from_slice(&(screen.width.div_ceil(scale) as u16).to_le_bytes());
    msg.extend_from_slice(&(screen.height.div_ceil(scale) as u16).to_le_bytes());
    msg.extend_from_slice(&(parts.len() as u16).to_le_bytes());
    msg.extend_from_slice(&0u32.to_le_bytes());
    msg.push(quality);
    msg.push(wire_flags);
    if !copies.is_empty() {
        msg.extend_from_slice(&(copies.len() as u16).to_le_bytes());
        for c in copies {
            let canvas = [c.src_x / scale, c.src_y / scale, c.dst_x / scale, c.dst_y / scale, c.w.div_ceil(scale), c.h.div_ceil(scale)];
            for v in canvas {
                msg.extend_from_slice(&(v as u16).to_le_bytes());
            }
        }
    }
    if let Some(d) = cache_delta {
        d.write(&mut msg);
    }
    for (r, fmt, data) in parts {
        for v in [r.x, r.y, r.w, r.h] {
            msg.extend_from_slice(&(v as u16).to_le_bytes());
        }
        if wire_flags & FLAG_LOSSLESS != 0 {
            msg.push(*fmt);
        }
        msg.extend_from_slice(&(data.len() as u32).to_le_bytes());
        msg.extend_from_slice(data);
    }
    msg
}

#[derive(Default)]
struct Stats {
    frames: u32,
    bytes: usize,
    capture: Duration,
    encode: Duration,
    since: Option<Instant>,
}

/// One recent capture may be reused for a quick return. There is no
/// screenshot route, idle capture, or timer that refreshes this image.
const WARM_TTL: Duration = Duration::from_millis(1500);
const WARM_MAX: usize = 30 * 1024;

struct WarmPreview {
    mon: usize,
    generation: u64,
    captured: Instant,
    width: usize,
    height: usize,
    quality: u8,
    jpeg: Vec<u8>,
}

impl WarmPreview {
    fn encode(mon: usize, screen: &Screen, captured: Instant) -> Option<Self> {
        let (width, height) = (screen.width, screen.height);
        let factor = match width.max(height) {
            1..=1024 => 2,
            1025..=2048 => 4,
            2049..=4096 => 8,
            _ => return None,
        };
        let (pixels, w, h) = downscale(screen, Rect { x: 0, y: 0, w: width, h: height }, factor);
        for quality in [50, 30, 18] {
            let mut jpeg = Vec::new();
            Encoder::new(&mut jpeg, quality).encode(&pixels, w as u16, h as u16, ColorType::Bgra).ok()?;
            if jpeg.len() <= WARM_MAX {
                jpeg.shrink_to_fit();
                return Some(Self { mon, generation: screen.generation, captured, width, height, quality, jpeg });
            }
        }
        None
    }

    fn send(&self, s: &mut Session, screen: &Screen, now: Instant) -> bool {
        if !s.visible || s.seq != 0 || s.mon != self.mon || s.view.mon != self.mon
            || screen.generation != self.generation || (screen.width, screen.height) != (self.width, self.height)
            || now.saturating_duration_since(self.captured) >= WARM_TTL
        {
            return false;
        }
        let w = self.width.div_ceil(s.view.scale) as u16;
        let h = self.height.div_ceil(s.view.scale) as u16;
        let mut msg = Vec::with_capacity(HEADER + 12 + self.jpeg.len());
        msg.push(1);
        msg.extend(1u32.to_le_bytes());
        msg.extend(w.to_le_bytes());
        msg.extend(h.to_le_bytes());
        msg.extend(1u16.to_le_bytes());
        msg.extend(0u32.to_le_bytes()); // already encoded
        msg.extend([self.quality, FLAG_SOFT]);
        msg.extend([0; 4]);
        msg.extend(w.to_le_bytes());
        msg.extend(h.to_le_bytes());
        msg.extend((self.jpeg.len() as u32).to_le_bytes());
        msg.extend(&self.jpeg);

        // No tile, copy or viewport state belongs to the thumbnail. Leaving
        // dims empty queues a full sharp capture immediately, before ACK 1.
        s.seq = 1;
        s.last_send = now;
        s.record_sent(1, now, msg.len(), Pass::Fresh);
        s.diag.sent(Pass::Fresh, msg.len(), false);
        (s.tx)(Out::Binary(msg));
        true
    }
}

#[derive(Default)]
struct WarmCache {
    preview: Option<WarmPreview>,
    // Invalidates both completed and in-flight work, including a queued
    // disconnect for the browser whose token was just revoked.
    invalid_through: u64,
    busy: bool,
}

impl WarmCache {
    fn invalidate(&mut self) {
        self.preview = None;
        self.invalid_through = next_gen();
    }

    fn publish(&mut self, preview: WarmPreview) -> bool {
        if preview.generation <= self.invalid_through || preview.captured.elapsed() >= WARM_TTL {
            return false;
        }
        self.preview = Some(preview);
        true
    }
}

// Only the host with an in-process screen can synchronously invalidate the
// slot on unpair. Standalone providers continue using normal progressive boot.
static WARM: std::sync::OnceLock<std::sync::Mutex<WarmCache>> = std::sync::OnceLock::new();

pub fn enable_warm_preview() {
    WARM.get_or_init(Default::default);
}

pub fn invalidate_preview() {
    if let Some(cache) = WARM.get() {
        cache.lock().unwrap().invalidate();
    }
}

/// Fail closed on a different session, Winlogon, UAC or a locked desktop.
/// input_blocked() alone only detects an elevated foreground process.
#[cfg(windows)]
fn desktop_available() -> bool {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::RemoteDesktop::{ProcessIdToSessionId, WTSGetActiveConsoleSessionId};
    use windows::Win32::System::StationsAndDesktops::{
        CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetUserObjectInformationW, OpenInputDesktop, UOI_NAME,
    };
    use windows::Win32::System::Threading::GetCurrentProcessId;
    unsafe {
        let mut session = 0;
        if ProcessIdToSessionId(GetCurrentProcessId(), &mut session).is_err()
            || session == 0 || session != WTSGetActiveConsoleSessionId() || platform::input_blocked()
        {
            return false;
        }
        let Ok(input) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) else { return false };
        let mut name = [0u16; 128];
        let ok = GetUserObjectInformationW(
            HANDLE(input.0), UOI_NAME, Some(name.as_mut_ptr().cast()), size_of_val(&name) as u32, None,
        ).is_ok();
        let _ = CloseDesktop(input);
        ok && name.split(|&v| v == 0).next().is_some_and(|s| s.iter().copied().eq("Default".encode_utf16()))
    }
}

/// Subscribe before checking the logind session. Any subsequent login1
/// signal (lock, switch, logout, sleep), bus error or expiry ends the lease.
/// All calls, including the initial property reads, run off the engine thread.
/// Load libsystemd optionally so other Wayland systems retain ordinary startup.
#[cfg(target_os = "linux")]
fn while_unlocked(publish: impl FnOnce() -> Option<Duration>) -> Option<()> {
    use libc::{c_char, c_int, c_void};
    use std::ptr::null_mut;
    type Bus = *mut c_void;
    type Str = *const c_char;
    type Handler = Option<unsafe extern "C" fn(Bus, Bus, Bus) -> c_int>;
    let id = std::env::var("XDG_SESSION_ID").ok()?;
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) { return None; }
    // A leading digit is escaped in logind's D-Bus session object path.
    let path = std::ffi::CString::new(format!("/org/freedesktop/login1/session/_3{id}")).ok()?;
    struct Library(*mut c_void);
    impl Drop for Library {
        fn drop(&mut self) { unsafe { libc::dlclose(self.0); } }
    }
    // SAFETY: the functions have the signatures from sd-bus.h, are used on
    // this thread only, and the bus is closed before unloading its library.
    unsafe {
        let handle = libc::dlopen(c"libsystemd.so.0".as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
        if handle.is_null() { return None; }
        let lib = Library(handle);
        macro_rules! symbol {
            ($name:literal, $ty:ty) => {{
                let p = libc::dlsym(lib.0, $name.as_ptr());
                if p.is_null() { return None; }
                std::mem::transmute::<*mut c_void, $ty>(p)
            }};
        }
        let open = symbol!(c"sd_bus_open_system", unsafe extern "C" fn(*mut Bus) -> c_int);
        let close = symbol!(c"sd_bus_close_unref", unsafe extern "C" fn(Bus) -> Bus);
        let timeout = symbol!(c"sd_bus_set_method_call_timeout", unsafe extern "C" fn(Bus, u64) -> c_int);
        let subscribe = symbol!(c"sd_bus_add_match", unsafe extern "C" fn(Bus, *mut Bus, Str, Handler, Bus) -> c_int);
        let property = symbol!(c"sd_bus_get_property_trivial",
            unsafe extern "C" fn(Bus, Str, Str, Str, Str, Bus, c_char, Bus) -> c_int);
        let process = symbol!(c"sd_bus_process", unsafe extern "C" fn(Bus, *mut Bus) -> c_int);
        let wait = symbol!(c"sd_bus_wait", unsafe extern "C" fn(Bus, u64) -> c_int);
        let mut bus = null_mut();
        if open(&mut bus) < 0 { return None; }
        let result = (|| {
            if timeout(bus, 100_000) < 0
                || subscribe(bus, null_mut(), c"type='signal',sender='org.freedesktop.login1'".as_ptr(), None, null_mut()) < 0
            {
                return None;
            }
            // Discard the connection's own initial NameAcquired.
            while process(bus, null_mut()) > 0 {}
            let read = |name: Str| {
                let mut value: c_int = 0;
                let result = property(bus, c"org.freedesktop.login1".as_ptr(), path.as_ptr(),
                    c"org.freedesktop.login1.Session".as_ptr(), name, null_mut(), b'b' as c_char, (&raw mut value).cast());
                (result >= 0).then_some(value != 0)
            };
            if !read(c"Active".as_ptr())? || read(c"LockedHint".as_ptr())? || process(bus, null_mut()) != 0 {
                return None;
            }
            let left = publish()?;
            wait(bus, left.as_micros() as u64);
            Some(())
        })();
        close(bus);
        result
    }
}

#[cfg(windows)]
fn while_unlocked(publish: impl FnOnce() -> Option<Duration>) -> Option<()> {
    use windows::Win32::System::RemoteDesktop::{
        NOTIFY_FOR_THIS_SESSION, WTSRegisterSessionNotification, WTSUnRegisterSessionNotification,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, HWND_MESSAGE, MWMO_INPUTAVAILABLE, MsgWaitForMultipleObjectsEx, QS_ALLINPUT,
    };
    use windows::core::w;
    // A message-only window on this worker has no other duties. Treat any
    // wakeup as invalidation, including a lock or console disconnect, even
    // when nobody connects again before expiry.
    unsafe {
        let hwnd = CreateWindowExW(
            Default::default(), w!("STATIC"), w!(""), Default::default(), 0, 0, 0, 0,
            Some(HWND_MESSAGE), None, None, None,
        ).ok()?;
        let registered = WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION).is_ok();
        if registered {
            if desktop_available() && let Some(left) = publish() {
                let _ = MsgWaitForMultipleObjectsEx(None, left.as_millis() as u32, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
            }
            let _ = WTSUnRegisterSessionNotification(hwnd);
        }
        let _ = DestroyWindow(hwnd);
        registered.then_some(())
    }
}

fn warm_on_idle(mon: usize, screen: &Arc<Screen>) {
    let Some(cache) = WARM.get() else { return };
    let Some(captured) = screen.captured_at else { return };
    if captured.elapsed() >= WARM_TTL { return; }
    {
        let mut slot = cache.lock().unwrap();
        if slot.busy || screen.generation <= slot.invalid_through { return; }
        slot.busy = true;
    }
    let screen = screen.clone();
    // No queue of work and never a wait on connect. The worker only borrows
    // the already retained capture during downsampling and encoding.
    let job = std::thread::Builder::new().name("preview".into()).spawn(move || {
        let preview = WarmPreview::encode(mon, &screen, captured);
        drop(screen);
        if let Some(preview) = preview {
            while_unlocked(|| {
                if !cache.lock().unwrap().publish(preview) { return None; }
                Some(WARM_TTL.saturating_sub(captured.elapsed()))
            });
        }
        let mut slot = cache.lock().unwrap();
        slot.preview = None;
        slot.busy = false;
    });
    if job.is_err() { cache.lock().unwrap().busy = false; }
}

struct Engine {
    cap: Capture,
    screens: HashMap<usize, Screen>,
    warm_from: Option<usize>,
    sessions: Vec<Session>,
    shared: Arc<Shared>,
    interval: Duration,
    last_capture: Option<Instant>,
    wanted: Vec<usize>,
    poll_capture: bool,
    #[cfg(windows)]
    input_poll_at: Option<Instant>,
    retry_at: Option<Instant>,
    failing: bool,
    stats: Stats,
}

/// The fastest any watching client wants (0 = no cap), but never faster
/// than the host's own limit.
fn capture_interval(host: Duration, caps: impl Iterator<Item = u32>) -> Duration {
    caps.map(|fps| if fps == 0 { host } else { Duration::from_secs_f64(1.0 / fps as f64) })
        .min()
        .unwrap_or(host)
        .max(host)
}

/// Advance a periodic anchor by `interval` when `now` landed within one
/// interval after the due slot, so small timer overshoots do not accumulate
/// into frame-rate drift; otherwise reset to `fallback` (first frame, after
/// idle or a stall, or an early wake) so we never burst to catch up.
fn pace_slot(prev: Option<Instant>, interval: Duration, now: Instant, fallback: Instant) -> Instant {
    match prev.map(|last| last + interval) {
        Some(slot) if slot <= now && now.duration_since(slot) < interval => slot,
        _ => fallback,
    }
}

pub fn run(rx: Receiver<Cmd>, shared: Arc<Shared>, fps: u32) {
    if std::env::var_os("RAYON_NUM_THREADS").is_none() {
        let threads = std::thread::available_parallelism().map_or(1, usize::from).min(MAX_ENCODE_THREADS);
        let _ = rayon::ThreadPoolBuilder::new().num_threads(threads).build_global();
    }
    let mut e = Engine {
        cap: Capture::new(),
        screens: HashMap::new(),
        warm_from: None,
        sessions: Vec::new(),
        shared,
        interval: Duration::from_secs_f64(1.0 / fps as f64),
        last_capture: None,
        wanted: Vec::new(),
        poll_capture: false,
        #[cfg(windows)]
        input_poll_at: None,
        retry_at: None,
        failing: false,
        stats: Stats::default(),
    };
    #[cfg(windows)]
    let mut high_res_timer: Option<platform::HighResTimer> = None;
    #[cfg(target_os = "linux")]
    e.cap.set_wakeup(e.shared.engine.wakeup.clone());
    e.publish_monitors();
    loop {
        #[cfg(target_os = "linux")]
        if let Some(wakeup) = &e.shared.engine.wakeup {
            wakeup.clear();
        }
        while let Ok(cmd) = rx.try_recv() {
            e.handle(cmd);
        }
        if !e.sessions.iter().any(|s| s.visible) {
            #[cfg(windows)]
            {
                high_res_timer = None;
            }
            let parked = e.prepare_preview();
            let cmd = match rx.recv_timeout(IDLE_RELEASE) {
                Ok(cmd) => {
                    if let Some((mon, screen)) = parked {
                        // Usually the worker has already released the raw
                        // screen. Even an immediate return never joins it.
                        e.screens.insert(mon, Arc::unwrap_or_clone(screen));
                    }
                    cmd
                }
                Err(RecvTimeoutError::Timeout) => {
                    drop(parked);
                    e.release_idle();
                    match rx.recv() {
                        Ok(cmd) => cmd,
                        Err(_) => return,
                    }
                }
                Err(RecvTimeoutError::Disconnected) => return,
            };
            e.handle(cmd);
            continue;
        }
        #[cfg(windows)]
        if high_res_timer.is_none() {
            high_res_timer = Some(platform::HighResTimer::new());
        }

        let mut now = Instant::now();
        e.send_stats(now);
        let room = e.sessions.iter().any(|s| s.can_capture(now));
        let mut send_at = e.send_deadline(now);
        if send_at.is_some_and(|at| at <= now) {
            // Always poll live capture before flushing a due refine or
            // backlog so we never mistake an un-polled video for a still screen.
            let captured = if room && e.retry_at.is_none_or(|at| at <= now) {
                e.capture(Duration::ZERO, now)
            } else {
                false
            };
            e.flush_all(captured);
            now = Instant::now();
            send_at = e.send_deadline(now);
        }
        let room = e.sessions.iter().any(|s| s.can_capture(now));
        let first = e.sessions.iter().any(|s| s.visible && s.dims == (0, 0) && !e.has_pixels(s.mon));
        let poll_capture = e.poll_capture;
        let ready_at = e.retry_at.or_else(|| {
            e.last_capture.filter(|_| !first && !poll_capture).map(|last| last + e.capture_interval())
        });
        if !room || ready_at.is_some_and(|at| at > now) {
            // Acknowledgements can wake this wait immediately when all
            // clients are backed up, including on Windows.
            let mut wait = if room { ready_at.unwrap() - now } else { ACQUIRE_WAIT };
            // Pacing may let a frame go before any ack comes.
            let paced = if room { None } else { e.paced_capture_at(now) };
            for at in send_at.into_iter().chain(e.stat_deadline(now)).chain(paced) {
                wait = wait.min(at.saturating_duration_since(now));
            }
            #[cfg(windows)]
            {
                e.poll_input(now, false);
                wait = wait.min(e.input_poll_at.unwrap().saturating_duration_since(now));
            }
            match rx.recv_timeout(wait) {
                Ok(cmd) => e.handle(cmd),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            continue;
        }

        e.retry_at = None;
        let poll_capture = std::mem::take(&mut e.poll_capture);
        let mut wait = if first || poll_capture { Duration::ZERO } else { e.capture_wait() };
        for at in send_at.into_iter().chain(e.stat_deadline(now)) {
            wait = wait.min(at.saturating_duration_since(now));
        }
        let captured = e.capture(wait, now);
        if captured || poll_capture {
            e.flush_all(captured);
        }
        #[cfg(windows)]
        if !captured {
            e.poll_input(Instant::now(), false);
        }
    }
}

impl Engine {
    fn release_idle(&mut self) {
        invalidate_preview();
        self.cap.release();
        self.screens.clear();
        self.last_capture = None;
    }

    /// Share the existing pixels only across the idle wait. Active capture
    /// never has to check a reference count or copy a screen for the cache.
    fn prepare_preview(&mut self) -> Option<(usize, Arc<Screen>)> {
        let mon = self.warm_from.take()?;
        WARM.get()?;
        let screen = self.screens.get(&mon)?;
        if self.failing || screen.captured_at?.elapsed() >= WARM_TTL { return None; }
        // A very short visit may close before Wayland arms copy_with_damage.
        // Finish that single request interruptibly. The compositor watches
        // for damage while the engine sleeps, without an idle capture loop.
        #[cfg(target_os = "linux")]
        if !matches!(self.cap.acquire(mon, Duration::from_millis(2), |_| {}), Ok(false)) {
            // A dropped damage report also invalidates the retained base.
            self.release_idle();
            return None;
        }
        let screen = Arc::new(self.screens.remove(&mon)?);
        warm_on_idle(mon, &screen);
        Some((mon, screen))
    }

    /// Time between captures: the host's limit, or slower if every client
    /// watching asked for fewer frames. Changes accumulate in between, so a
    /// slower rate sends less without losing anything.
    fn capture_interval(&self) -> Duration {
        capture_interval(self.interval, self.sessions.iter().filter(|s| s.visible).map(|s| s.view.fps))
    }

    fn has_pixels(&self, mon: usize) -> bool {
        self.screens.get(&mon).is_some_and(|screen| screen.width > 0)
    }

    fn capture_wait(&self) -> Duration {
        #[cfg(target_os = "linux")]
        if self.shared.engine.wakeup.is_some() {
            // A single monitor's pending request can wait for the Wayland
            // fd. With several, periodically check each one's queue state.
            let mut visible = self.sessions.iter().filter(|s| s.visible);
            if let Some(first) = visible.next() {
                if visible.all(|s| s.mon == first.mon) {
                    return WAYLAND_WAIT;
                }
            }
        }
        ACQUIRE_WAIT
    }

    /// When the next session's `stat` is due.
    fn stat_deadline(&self, now: Instant) -> Option<Instant> {
        self.sessions.iter().filter_map(|s| s.stat_at(now)).min()
    }

    /// Send each session's `stat` that is due.
    fn send_stats(&mut self, now: Instant) {
        for s in &mut self.sessions {
            if s.stat_at(now).is_some_and(|at| at <= now) {
                s.send_stat(now);
            }
        }
    }

    /// When pacing next lets a session that may not capture now take a frame.
    fn paced_capture_at(&self, now: Instant) -> Option<Instant> {
        self.sessions.iter().filter(|s| s.visible && s.pending_copy.is_none()).filter_map(|s| s.send_ready_at(now)).min()
    }

    /// The next pending send, including a capture-independent refine.
    fn send_deadline(&self, now: Instant) -> Option<Instant> {
        self.sessions.iter().filter(|s| s.visible).filter_map(|s| {
            let screen = self.screens.get(&s.mon).filter(|screen| screen.width > 0)?;
            let ready = s.send_ready_at(now).unwrap_or(now);
            if s.dims != (screen.width, screen.height) {
                return Some(ready);
            }
            let moving = s.has_motion().then(|| s.moving_ready_at().unwrap_or(now).max(ready));
            // A pending copy needs the canvas as it is: no refine first. A
            // refine may be paced ahead of acks (`refine_room_at`).
            let refine = (s.pending_copy.is_none() && !(moving.is_some() && s.wave_mode())).then(|| {
                let room = s.refine_room_at(now)?;
                if s.effective_viewport().is_some() {
                    if s.pending_detail.is_some() {
                        return Some(room);
                    }
                    return s.viewport_deadlines(now).map(|(_, at)| at).min().map(|due| due.max(room));
                }
                let due = s.tiles.refine_deadlines(s.refine_after()).map(|(_, at)| at).min()?;
                Some(s.large_motion_hold_until().map_or(due, |hold| due.max(hold)).max(room))
            });
            moving.into_iter().chain(refine.flatten()).min()
        }).min()
    }

    /// Returns true when the layout changed and there is a display to capture.
    fn publish_monitors(&mut self) -> bool {
        let monitors = self.cap.monitors();
        let mut shared = self.shared.monitors.write().unwrap();
        if *shared == monitors {
            return false;
        }
        crate::log!(
            "monitors: {}",
            monitors
                .iter()
                .map(|m| format!("{}x{}@{},{}", m.width, m.height, m.x, m.y))
                .collect::<Vec<_>>()
                .join(", ")
        );
        let available = !monitors.is_empty();
        *shared = monitors;
        drop(shared);
        // Cached frames belong to the old layout. An index may even refer to
        // a different screen now, so wait for a new capture before flushing.
        invalidate_preview();
        self.screens.clear();
        for i in 0..self.sessions.len() {
            self.hello(i);
        }
        available
    }

    fn hello(&mut self, index: usize) {
        let monitors = self.shared.monitors.read().unwrap().clone();
        let s = &mut self.sessions[index];
        s.mon = s.view.mon.min(monitors.len().saturating_sub(1));
        s.cancel_wave(Instant::now());
        s.dims = (0, 0);
        s.focus = strike::Focus::default();
        s.pending_since = None;
        s.canvas_gen = None;
        s.pending_copy = None;
        s.viewport = None;
        s.pending_detail = None;
        let list: Vec<_> = monitors
            .iter()
            .map(|m| serde_json::json!({ "w": m.width, "h": m.height }))
            .collect();
        let mut hello = serde_json::json!({
            "t": "hello",
            "monitors": list,
            "mon": s.mon,
            "viewOnly": self.shared.view_only,
            "clipboard": self.shared.clipboard,
            "version": env!("PEEK_VERSION"),
            "viewport": 2,
        });
        if s.cache_pending || s.persistent.is_some() {
            hello["pcache"] = 1.into();
        }
        s.send_text(hello.to_string());
    }

    fn flush_fresh(&mut self, index: usize, was_watching: bool, now: Instant) {
        self.start_picture(index, was_watching, now, false);
    }

    fn start_picture(&mut self, index: usize, was_watching: bool, now: Instant, preview_only: bool) {
        if !self.sessions[index].visible {
            return;
        }
        let mon = self.sessions[index].mon;
        if !self.has_pixels(mon) {
            return;
        }
        // If no visible session was watching this monitor, poll once without
        // blocking so a warm cached buffer picks up any change since it paused.
        if !was_watching {
            // The Add that woke the idle engine must not itself interrupt
            // this zero-time damage check. Other commands remain queued.
            #[cfg(target_os = "linux")]
            if let Some(wakeup) = &self.shared.engine.wakeup {
                wakeup.clear();
            }
            self.capture(Duration::ZERO, now);
        }
        let mut sent_warm = false;
        if self.sessions[index].seq == 0 && !self.failing
            && let Some(cache) = WARM.get() && let Some(screen) = self.screens.get(&mon)
        {
            let mut slot = cache.lock().unwrap();
            if let Some(preview) = &slot.preview {
                #[cfg(windows)]
                let valid = desktop_available();
                #[cfg(target_os = "linux")]
                let valid = true; // the worker holds the logind subscription
                if !valid || preview.mon != mon || preview.generation != screen.generation {
                    slot.invalidate();
                } else {
                    sent_warm = preview.send(&mut self.sessions[index], screen, Instant::now());
                }
            }
        }
        if preview_only { return; }
        self.flush(index, Instant::now());
        if sent_warm {
            // The sharp full resend has the same geometry. As with normal
            // progressive startup, ACK 1 already validates this canvas.
            self.sessions[index].viewport_waiting_for = Some(1);
        }
    }

    fn handle(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Inventory { id, mirror } => {
                if let Some(s) = self.sessions.iter_mut().find(|s| s.id == id && s.cache_pending) {
                    if let Some(mirror) = mirror {
                        s.activate_cache(mirror, self.screens.get(&s.mon), Instant::now());
                    } else {
                        s.cache_pending = false;
                    }
                }
            }
            Cmd::Add { id, tx, view, visible, pcache, transport } => {
                let now = Instant::now();
                self.sessions.push(Session::new(id, tx, view, visible, now));
                let i = self.sessions.len() - 1;
                self.sessions[i].transport = transport;
                self.sessions[i].cache_pending = pcache != 0;
                self.hello(i);
                let mon = self.sessions[i].mon;
                let was_watching = self.sessions[..i].iter().any(|s| s.visible && s.mon == mon);
                // A hinted viewer restates visibility immediately after the
                // inventory (or the bounded worker fallback). A ready boot
                // thumbnail can still go out with hello, before either.
                self.start_picture(i, was_watching, now, pcache == 2);
                if pcache == 2 { self.sessions[i].visible = false; }
            }
            Cmd::Remove { id } => {
                if let Some(i) = self.sessions.iter().position(|s| s.id == id) {
                    let s = self.sessions.remove(i);
                    if s.visible && !self.sessions.iter().any(|s| s.visible) {
                        self.warm_from = Some(s.mon);
                    }
                }
            }
            Cmd::Ack { id, seq, net } => {
                if let Some(i) = self.sessions.iter().position(|s| s.id == id) {
                    let now = Instant::now();
                    let s = &mut self.sessions[i];
                    // Acks can only move forward (seq wraps after 4 billion frames).
                    let mut unblocked = false;
                    if (seq.wrapping_sub(s.acked) as i32) > 0 && (s.seq.wrapping_sub(seq) as i32) >= 0 {
                        let was_blocked = s.in_flight() >= s.max_inflight();
                        if s.transport.is_none() && net.is_some() {
                            s.service_info = net.map(|[rtt, min_rtt, bytes]| (now, crate::tcp_tune::Info {
                                rtt: Duration::from_micros(rtt as u64),
                                min_rtt: Duration::from_micros(min_rtt as u64),
                                outstanding: bytes as usize,
                                ..Default::default()
                            }));
                        }
                        s.ack(seq, now);
                        unblocked = s.visible && was_blocked && s.in_flight() < s.max_inflight();
                        self.poll_capture |= unblocked;
                    }
                    // If this client was backed up (so capture was paused), let the
                    // loop poll live capture first rather than refining stale tiles.
                    if !unblocked && self.sessions[i].has_motion() {
                        self.flush(i, now);
                    }
                }
            }
            Cmd::WaveStarted { id, seq, bytes } => {
                self.stats.frames += 1;
                self.stats.bytes += bytes;
                if let Some(s) = self.sessions.iter_mut().find(|s| s.id == id && s.seq.wrapping_add(1) == seq) {
                    s.commit_wave(Instant::now());
                }
            }
            Cmd::Input { id, input, at } => {
                if let Some(s) = self.sessions.iter_mut().find(|s| s.id == id && s.visible) {
                    if !matches!(input, Input::Pointer { down: false, .. }) {
                        s.cancel_wave(at);
                        s.pending_detail = None;
                        s.wave_retry = Some(at + REFINE_AFTER);
                    }
                    s.focus.input(input, s.dims, at);
                }
            }
            Cmd::Viewport { id, mon, w, h, r, drag } => {
                if let Some(s) = self.sessions.iter_mut().find(|s| s.id == id) {
                    s.set_viewport(mon, (w, h), r, drag, Instant::now());
                }
            }
            Cmd::Visible { id, visible } => {
                if let Some(i) = self.sessions.iter().position(|s| s.id == id) {
                    let mon = self.sessions[i].mon;
                    let was_watching = self.sessions.iter().enumerate().any(|(j, s)| j != i && s.visible && s.mon == mon);
                    let was_visible = self.sessions[i].visible;
                    let s = &mut self.sessions[i];
                    s.cancel_wave(Instant::now());
                    s.visible = visible;
                    if !visible {
                        s.viewport = None;
                        s.pending_detail = None;
                    }
                    // Changes from while it was asleep are not latency.
                    s.pending_since = None;
                    if !visible && was_visible && !self.sessions.iter().any(|s| s.visible) {
                        self.warm_from = Some(mon);
                    }
                    if visible && !was_visible {
                        self.flush_fresh(i, was_watching, Instant::now());
                    }
                }
            }
            Cmd::Configure { id, change } => {
                if let Some(i) = self.sessions.iter().position(|s| s.id == id) {
                    self.sessions[i].cancel_wave(Instant::now());
                    let prev_mon = self.sessions[i].mon;
                    let was_visible = self.sessions[i].visible;
                    let v = &mut self.sessions[i].view;
                    let before = *v;
                    v.mon = change.mon.unwrap_or(v.mon);
                    v.quality = change.quality.unwrap_or(v.quality);
                    v.scale = change.scale.unwrap_or(v.scale);
                    v.auto_scale = change.auto_scale.unwrap_or(v.auto_scale);
                    v.fps = change.fps.unwrap_or(v.fps);
                    v.soft = change.soft.unwrap_or(v.soft);
                    v.lossless = change.lossless.unwrap_or(v.lossless);
                    v.copy = change.copy.unwrap_or(v.copy);
                    v.stat = change.stat.unwrap_or(v.stat);
                    v.strip = change.strip.unwrap_or(v.strip);
                    v.pal = change.pal.unwrap_or(v.pal);
                    v.cache = change.cache.unwrap_or(v.cache);
                    v.webp = change.webp.unwrap_or(v.webp);
                    if !v.copy {
                        self.sessions[i].cancel_copy();
                    }
                    if self.sessions[i].view.stat && !before.stat {
                        // Count from now, not from whenever they were last asked for.
                        self.sessions[i].diag = Diag::default();
                    }
                    let v = &self.sessions[i].view;
                    let resend = |v: &View| (v.mon, v.quality, v.scale, v.lossless);
                    let reset_backoff = resend(v) != resend(&before) || v.auto_scale != before.auto_scale;
                    let reset_cache = v.cache != before.cache || resend(v) != resend(&before);
                    if reset_backoff {
                        let s = &mut self.sessions[i];
                        s.recovery = recovery::Recovery::default();
                        s.quality_backoff = 0;
                        s.slow_acks = 0;
                        s.moderate_acks = 0;
                        s.clear_since = None;
                        s.recover_hold = BACKOFF_RECOVER;
                        s.last_recover_at = None;
                        s.healthy_since = None;
                    }
                    if reset_cache {
                        let s = &mut self.sessions[i];
                        if s.persistent.is_some() && s.view.scale == 1 {
                            s.tile_cache.release();
                        } else {
                            s.tile_cache.reset();
                        }
                    }
                    if resend(&self.sessions[i].view) != resend(&before) {
                        self.hello(i); // clamps the monitor index and forces a full resend
                        let mon = self.sessions[i].mon;
                        if mon != prev_mon { invalidate_preview(); }
                        let was_watching = (was_visible && mon == prev_mon)
                            || self.sessions.iter().enumerate().any(|(j, s)| j != i && s.visible && s.mon == mon);
                        self.flush_fresh(i, was_watching, Instant::now());
                    }
                }
            }
        }
    }

    /// Capture monitors with a session ready to receive new pixels.
    fn capture(&mut self, timeout: Duration, now: Instant) -> bool {
        self.wanted.clear();
        self.wanted.extend(self.sessions.iter().filter(|s| s.can_capture(now)).map(|s| s.mon));
        self.wanted.sort_unstable();
        self.wanted.dedup();

        let mut first_captured: Option<Instant> = None;
        for (n, &mon) in self.wanted.iter().enumerate() {
            let timeout = if n == 0 { timeout } else { Duration::ZERO };
            // Look for scrolls only for a client that can use them.
            let mut detect = false;
            let mut watch = false;
            for s in self.sessions.iter().filter(|s| s.mon == mon && s.visible) {
                detect |= s.view.copy;
                watch |= s.focus.active(now);
            }
            let screen = self.screens.entry(mon).or_default();
            let prev_gen = screen.generation;
            match self.cap.acquire(mon, timeout, |px| {
                if watch {
                    let captured = Instant::now();
                    for s in self.sessions.iter_mut().filter(|s| s.mon == mon) {
                        s.watch_input(screen, &px, captured);
                    }
                }
                screen.update(px, detect);
            }) {
                Ok(true) => {
                    let now = Instant::now();
                    self.stats.capture += self.cap.last_cost;
                    // The image is as of just before it was copied off the GPU.
                    let captured = now.checked_sub(self.cap.last_cost).unwrap_or(now);
                    screen.captured_at = Some(captured);
                    first_captured.get_or_insert(captured);
                    if self.failing {
                        self.failing = false;
                        crate::log!("capture recovered");
                    }
                    if screen.changed.contains(&true) {
                        for s in self.sessions.iter_mut().filter(|s| s.mon == mon) {
                            if s.dims == (screen.width, screen.height) {
                                s.note_capture(screen, prev_gen);
                            } else if s.wave.is_some() {
                                s.cancel_wave(now);
                            }
                            if s.visible {
                                s.pending_since.get_or_insert(captured);
                            }
                        }
                    }
                }
                Ok(false) => {}
                Err(err) => {
                    invalidate_preview();
                    // A failed poll cannot vouch for the old raw pixels either.
                    self.screens.clear();
                    if !self.failing {
                        self.failing = true;
                        crate::log!("capture unavailable ({err}); retrying until it comes back");
                    }
                    self.cap.refresh();
                    // A new layout can be captured immediately. Back off if
                    // re-enumerating found no change or no available display.
                    if !self.publish_monitors() {
                        self.retry_at = Some(Instant::now() + RETRY);
                    }
                    break;
                }
            }
        }
        if let Some(captured) = first_captured {
            self.last_capture = Some(pace_slot(self.last_capture, self.capture_interval(), captured, captured));
            true
        } else {
            false
        }
    }

    fn poll_input(&mut self, now: Instant, captured: bool) {
        #[cfg(windows)]
        {
            if !captured && self.input_poll_at.is_some_and(|at| at > now) {
                return;
            }
            self.input_poll_at = Some(now + INPUT_POLL);
        }
        #[cfg(target_os = "linux")]
        let _ = (now, captured);
        let cursor = platform::cursor_name();
        let blocked = platform::input_blocked();
        for i in 0..self.sessions.len() {
            let s = &mut self.sessions[i];
            if !s.visible {
                continue;
            }
            if s.cursor != cursor {
                s.cursor = cursor;
                s.send_text(serde_json::json!({ "t": "cur", "c": cursor }).to_string());
            }
            if s.blocked != blocked {
                s.blocked = blocked;
                s.send_text(serde_json::json!({ "t": "blocked", "v": blocked }).to_string());
            }
        }
    }

    fn flush_all(&mut self, captured: bool) {
        self.poll_input(Instant::now(), captured);
        for i in 0..self.sessions.len() {
            self.flush(i, Instant::now());
        }
        self.report(Instant::now());
    }

    /// Send session `index` whatever it is owed, if it has room for a frame.
    fn flush(&mut self, index: usize, now: Instant) {
        if self.flush_once(index, now) == Some(Pass::Refine)
            && self.sessions[index].tiles.dirty.contains(&true)
        {
            self.flush_once(index, Instant::now());
        }
    }

    fn flush_once(&mut self, index: usize, now: Instant) -> Option<Pass> {
        let s = &mut self.sessions[index];
        let screen = self.screens.get(&s.mon)?;
        Self::send_frame(s, screen, &mut self.stats, now)
    }

    fn send_frame(s: &mut Session, screen: &Screen, stats: &mut Stats, now: Instant) -> Option<Pass> {
        if !s.visible || screen.width == 0 {
            return None;
        }
        if let Some(at) = s.send_ready_at(now) {
            if at > now {
                return None;
            }
            s.stalled(now);
        }
        let started = Instant::now();
        if s.dims == (screen.width, screen.height) && s.wave_mode()
            && !(s.persistent.is_some() && s.seq == 1)
        {
            if s.has_motion() || s.pending_copy.is_some() {
                if s.moving_ready_at().is_some_and(|at| at > now) { return None; }
            } else {
                s.check_detail(screen, now);
                if s.pending_detail.is_none() {
                    let bytes = s.repair_wave(screen, now)?;
                    stats.encode += started.elapsed();
                    if s.transport.is_none() {
                        stats.frames += 1;
                        stats.bytes += bytes;
                    }
                    return Some(Pass::Refine);
                }
            }
        }
        if let Some(mut msg) = s.first_strike(screen, now) {
            let done = Instant::now();
            let host = done.duration_since(s.pending_since.unwrap_or(started).min(started));
            msg[11..15].copy_from_slice(&(host.as_micros().min(u32::MAX as u128) as u32).to_le_bytes());
            stats.frames += 1;
            stats.bytes += msg.len();
            s.record_sent(s.seq, done, msg.len(), Pass::Moving);
            s.diag.sent(Pass::Moving, msg.len(), false);
            (s.tx)(Out::Binary(msg));
        }
        let Built { frame, pass, dirty_count, total, since, factor } = s.next_frame(screen, now)?;
        // Neither a reduced preview nor a standalone viewport patch with
        // partial tiles measures the cost of sharpening a whole tile.
        let sharp_tiles = if pass == Pass::Moving || factor > s.view.scale || dirty_count == 0 {
            0
        } else {
            frame.drawn.iter().filter(|&&d| d).count()
        };
        if s.cache_pending && s.seq <= 2 && s.view.scale == 1 && !frame.exact.is_empty()
            && frame.exact.len() <= u16::MAX as usize
        {
            s.seed = Some(opfs_cache::Seed { seq: s.seq, generation: screen.generation, exact: frame.exact });
        }
        let mut msg = frame.msg;
        let done = Instant::now();
        let host = done.duration_since(since.unwrap_or(started).min(started));
        msg[11..15].copy_from_slice(&(host.as_micros().min(u32::MAX as u128) as u32).to_le_bytes());
        stats.encode += done - started;
        stats.frames += 1;
        stats.bytes += msg.len();
        s.last_send = done;
        s.record_sent(s.seq, done, msg.len(), pass);
        s.diag.sent(pass, msg.len(), msg[16] & FLAG_COPY != 0);
        s.note_tile_bytes(msg.len(), sharp_tiles);
        if pass == Pass::Moving {
            s.note_motion_bytes(factor, msg.len(), dirty_count);
            s.note_moving(now, since);
            if dirty_count * 2 > total {
                s.last_large_motion = Some(now);
            }
        }
        (s.tx)(Out::Binary(msg));
        Some(pass)
    }

    /// With --verbose, summarise throughput every couple of seconds.
    fn report(&mut self, now: Instant) {
        if !self.shared.verbose {
            return;
        }
        let since = *self.stats.since.get_or_insert(now);
        let elapsed = now.duration_since(since);
        if elapsed < Duration::from_secs(2) {
            return;
        }
        if self.stats.frames > 0 {
            let n = self.stats.frames as f64;
            crate::log!(
                "stats: {:.1} frames/s, {:.0} KB/s, capture {:.2} ms, encode {:.2} ms per frame",
                n / elapsed.as_secs_f64(),
                self.stats.bytes as f64 / 1024.0 / elapsed.as_secs_f64(),
                self.stats.capture.as_secs_f64() * 1000.0 / n,
                self.stats.encode.as_secs_f64() * 1000.0 / n,
            );
        }
        self.stats = Stats { since: Some(now), ..Stats::default() };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    mod phase3;
    mod zoom;

    fn screen(width: usize, height: usize) -> Screen {
        let mut s = Screen::default();
        let data = vec![0u8; width * height * 4];
        s.update(Pixels::bgra(width, height, width * 4, &data), false);
        s
    }

    fn frame(height: usize, stride: usize, paint: &[(usize, usize)]) -> Vec<u8> {
        let mut data = vec![0u8; stride * height];
        for &(x, y) in paint {
            data[y * stride + x * 4] = 200;
        }
        data
    }

    #[test]
    fn first_frame_marks_everything() {
        let s = screen(200, 100);
        assert_eq!((s.cols, s.rows), (4, 2));
        assert!(s.changed.iter().all(|&c| c));
    }

    #[test]
    fn update_flags_only_touched_tiles_and_honours_stride() {
        let mut s = screen(200, 100);
        let stride = 200 * 4 + 32; // padded rows, as GPUs like to hand out
        let data = frame(100, stride, &[(70, 10), (199, 99)]);
        s.update(Pixels::bgra(200, 100, stride, &data), false);
        let flagged: Vec<usize> = (0..8).filter(|&i| s.changed[i]).collect();
        assert_eq!(flagged, vec![1, 7]); // tile (1,0) and the partial tile (3,1)
        s.update(Pixels::bgra(200, 100, stride, &data), false);
        assert!(s.changed.iter().all(|&c| !c), "identical frame changes nothing");
        assert_eq!(s.buf[10 * 800 + 70 * 4], 200);
    }

    #[test]
    fn full_diff_normalizes_layout_and_ignores_alpha() {
        let (width, height) = (70, TILE * 4 + 1);
        let mut s = painted(width, height, |x, y| [x as u8, y as u8, 123]);
        let stride = width * 4 + 8;
        let mut data = vec![0; stride * height];
        for y in 0..height {
            for x in 0..width {
                let at = (height - 1 - y) * stride + x * 4;
                data[at..at + 4].copy_from_slice(&[123, y as u8, x as u8, 255]);
            }
        }
        fn pixels(data: &[u8], width: usize, height: usize, stride: usize) -> Pixels<'_> {
            Pixels { y_invert: true, swap_rb: true, ..Pixels::bgra(width, height, stride, data) }
        }
        s.update(pixels(&data, width, height, stride), false);
        assert!(!s.changed.contains(&true));

        data[66 * 4] = 42;
        s.update(pixels(&data, width, height, stride), false);
        assert_eq!(s.changed.iter().position(|&changed| changed), Some(9));
        assert_eq!(s.changed.iter().filter(|&&changed| changed).count(), 1);
        let at = ((height - 1) * width + 66) * 4;
        assert_eq!(&s.buf[at..at + 3], &[66, 0, 42]);

        let mut fresh = Screen::default();
        fresh.update(pixels(&data, width, height, stride), false);
        assert!(fresh.changed.iter().all(|&changed| changed));
        assert_eq!(&fresh.buf[at..at + 3], &[66, 0, 42]);
    }

    #[test]
    fn damage_reads_only_reported_pixels_and_marks_intersecting_tiles() {
        use crate::platform::DamageRect;

        let mut s = screen(130, 65);
        let stride = s.width * 4;
        let data = frame(s.height, stride, &[(62, 63), (63, 63), (64, 64), (129, 64)]);
        let damage = [
            DamageRect { x: 63, y: 63, w: 2, h: 2 },
            DamageRect { x: 129, y: 64, w: 20, h: 20 },
            DamageRect { x: 200, y: 100, w: 20, h: 20 },
        ];
        s.update(Pixels { damage: Some(&damage), ..Pixels::bgra(130, 65, stride, &data) }, false);
        assert_eq!(s.changed, [true, false, false, false, true, true]);
        assert_eq!(s.buf[63 * stride + 62 * 4], 0);
        assert_eq!(s.buf[63 * stride + 63 * 4], 200);

        let mut alpha = s.buf.clone();
        for px in alpha.chunks_exact_mut(4) {
            px[3] = 255;
        }
        s.update(Pixels::bgra(130, 65, stride, &alpha), false);
        assert!(!s.changed.contains(&true));
    }

    #[test]
    fn merge_stacks_equal_runs_and_clips_to_the_screen() {
        // 4x3 tiles on a 200x150 screen (last column 8 px wide, last row 22 px high)
        #[rustfmt::skip]
        let tiles = [
            true,  true,  false, false,
            true,  true,  false, true,
            false, false, false, true,
        ];
        let mut rects = merge(&tiles, 4, 3, 200, 150);
        rects.sort_by_key(|r| (r.y, r.x));
        assert_eq!(
            rects,
            vec![
                Rect { x: 0, y: 0, w: 128, h: 128 },
                Rect { x: 192, y: 64, w: 8, h: 86 },
            ]
        );
    }

    #[test]
    fn merge_whole_screen_is_one_rect() {
        assert_eq!(merge(&[true; 12], 4, 3, 200, 150), vec![Rect { x: 0, y: 0, w: 200, h: 150 }]);
        assert!(merge(&[false; 12], 4, 3, 200, 150).is_empty());
    }

    #[test]
    fn merge_falls_back_to_coarse_rects_when_scattered() {
        // checkerboard: far more than MAX_RECTS separate tiles
        let (cols, rows) = (40, 20);
        let tiles: Vec<bool> = (0..cols * rows).map(|i| (i % cols + i / cols) % 2 == 0).collect();
        let rects = merge(&tiles, cols, rows, cols * TILE, rows * TILE);
        assert!(rects.len() <= MAX_RECTS, "{} rects", rects.len());
        for (i, &t) in tiles.iter().enumerate() {
            let (x, y) = ((i % cols) * TILE, (i / cols) * TILE);
            let covered = rects.iter().any(|r| x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
            assert!(!t || covered, "dirty tile {i} not covered");
        }
    }

    #[test]
    fn frame_message_layout() {
        let mut s = screen(200, 150);
        let data = frame(150, 800, &[(5, 5)]);
        s.update(Pixels::bgra(200, 150, 800, &data), false);
        let Frame { msg, exact, .. } = frame_message(&s, &s.changed, 1, 70, FLAG_REFINE, 7, None);
        assert!(exact.is_empty(), "nothing is lossless without the flag");
        assert_eq!(msg[0], 1);
        assert_eq!(u32::from_le_bytes(msg[1..5].try_into().unwrap()), 7);
        assert_eq!(u16::from_le_bytes(msg[5..7].try_into().unwrap()), 200);
        assert_eq!(u16::from_le_bytes(msg[7..9].try_into().unwrap()), 150);
        assert_eq!(u16::from_le_bytes(msg[9..11].try_into().unwrap()), 1);
        assert_eq!(&msg[11..15], &[0, 0, 0, 0], "host time is left for the caller");
        assert_eq!((msg[15], msg[16]), (70, FLAG_REFINE));
        let at = |m: &[u8], i: usize| u16::from_le_bytes(m[HEADER + i * 2..HEADER + i * 2 + 2].try_into().unwrap());
        assert_eq!((0..4).map(|i| at(&msg, i)).collect::<Vec<_>>(), vec![0, 0, 64, 64]);
        let len = u32::from_le_bytes(msg[HEADER + 8..HEADER + 12].try_into().unwrap()) as usize;
        assert_eq!(msg.len(), HEADER + 12 + len);
        assert_eq!(&msg[HEADER + 12..HEADER + 14], &[0xFF, 0xD8], "JPEG start marker");

        assert_eq!(jpeg_size(&msg[HEADER + 12..]), (64, 64));

        // half resolution: same tile, half the size
        let half = frame_message(&s, &s.changed, 2, 70, 0, 8, None).msg;
        assert_eq!(u16::from_le_bytes(half[5..7].try_into().unwrap()), 100);
        assert_eq!((0..4).map(|i| at(&half, i)).collect::<Vec<_>>(), vec![0, 0, 32, 32]);
        assert_eq!(jpeg_size(&half[HEADER + 12..]), (32, 32));

        // soft: drawn at full size, encoded at half
        let soft = frame_message(&s, &s.changed, 1, 70, FLAG_SOFT, 9, None).msg;
        assert_eq!((0..4).map(|i| at(&soft, i)).collect::<Vec<_>>(), vec![0, 0, 64, 64]);
        assert_eq!(jpeg_size(&soft[HEADER + 12..]), (32, 32));

        // soft at half resolution: drawn at half, encoded at a quarter
        let both = frame_message(&s, &s.changed, 2, 70, FLAG_SOFT, 10, None).msg;
        assert_eq!((0..4).map(|i| at(&both, i)).collect::<Vec<_>>(), vec![0, 0, 32, 32]);
        assert_eq!(jpeg_size(&both[HEADER + 12..]), (16, 16));
    }

    /// Size and encode time of a full-screen frame of the real desktop at
    /// each setting. Run with `cargo test --release -- --ignored --nocapture frame_sizes`.
    #[test]
    #[ignore]
    fn frame_sizes() {
        platform::init();
        let mut cap = Capture::new();
        let mut s = Screen::default();
        assert!(cap.acquire(0, Duration::ZERO, |px| s.update(px, false)).unwrap());
        let all = vec![true; s.cols * s.rows];
        println!("{}x{} screen, whole screen changed:", s.width, s.height);
        let heads = ["moving", "moving, soft", "sharp", "moving, lossless", "sharp, lossless"];
        println!("{:<8} {:<5} {}", "quality", "res", heads.map(|h| format!("{h:>18}")).join(""));
        for q in [Quality::Lowest, Quality::Low, Quality::Med, Quality::High] {
            for scale in [1, 2] {
                let mut cells = Vec::new();
                let (still_q, chroma) = q.still();
                let still_flags = FLAG_REFINE | if chroma { FLAG_FULL_CHROMA } else { 0 };
                for (quality, flags) in [
                    (q.moving(), 0),
                    (q.moving(), FLAG_SOFT),
                    (still_q, still_flags),
                    (q.moving(), FLAG_LOSSLESS),
                    (still_q, still_flags | FLAG_LOSSLESS),
                ] {
                    let t = Instant::now();
                    let n = frame_message(&s, &all, scale, quality, flags, 1, None).msg.len();
                    cells.push(format!("{:>9.0} KB {:>4.1} ms", n as f64 / 1024.0, t.elapsed().as_secs_f64() * 1e3));
                }
                let res = if scale == 1 { "full" } else { "half" };
                println!("{:<8} {:<5} {}", format!("{q:?}"), res, cells.concat());
            }
        }
    }

    #[test]
    fn settled_tiles_are_sharpened_while_others_keep_moving() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let on = |v: &[bool]| (0..v.len()).filter(|&i| v[i]).collect::<Vec<_>>();
        let mut tiles = Tiles::default();
        tiles.reset(4, 2, t0);

        let (sent, pass) = tiles.next(at(0), true, true, true, REFINE_AFTER, usize::MAX).unwrap();
        assert_eq!((on(&sent), pass), (vec![0, 1, 2, 3], Pass::Fresh));
        assert!(tiles.next(at(1), false, true, true, REFINE_AFTER, usize::MAX).is_none(), "a fresh picture is already sharp");

        // A scroll changes everything, then a spinner keeps animating tile 3.
        tiles.dirty = vec![true; 4];
        let (sent, pass) = tiles.next(at(10), false, true, true, REFINE_AFTER, usize::MAX).unwrap();
        assert_eq!((on(&sent), pass), (vec![0, 1, 2, 3], Pass::Moving));
        for ms in (30..100).step_by(20) {
            tiles.dirty[3] = true;
            let (sent, pass) = tiles.next(at(ms), false, true, true, REFINE_AFTER, usize::MAX).unwrap();
            assert_eq!((on(&sent), pass), (vec![3], Pass::Moving), "at {ms} ms");
        }
        // While moving is ready, live motion takes priority over refining.
        tiles.dirty[3] = true;
        let (sent, pass) = tiles.next(at(120), false, true, true, REFINE_AFTER, usize::MAX).unwrap();
        assert_eq!((on(&sent), pass), (vec![3], Pass::Moving));
        // Once moving is not pending (or between frames) and the pipe is idle,
        // settled tiles 0-2 sharpen even while tile 3 keeps moving.
        tiles.dirty[3] = true;
        assert!(tiles.next(at(120), false, false, false, REFINE_AFTER, usize::MAX).is_none(), "no refine while frames are in flight");
        let (sent, pass) = tiles.next(at(120), false, false, true, REFINE_AFTER, usize::MAX).unwrap();
        assert_eq!((on(&sent), pass), (vec![0, 1, 2], Pass::Refine));
        // The spinner's update waits for its moving-frame deadline.
        assert!(tiles.next(at(120), false, false, true, REFINE_AFTER, usize::MAX).is_none());
        let (sent, pass) = tiles.next(at(121), false, true, true, REFINE_AFTER, usize::MAX).unwrap();
        assert_eq!((on(&sent), pass), (vec![3], Pass::Moving));

        // Once the spinner stops, its tile is sharpened after REFINE_AFTER too.
        assert!(tiles.next(at(160), false, true, true, REFINE_AFTER, usize::MAX).is_none());
        let (sent, pass) = tiles.next(at(175), false, true, true, REFINE_AFTER, usize::MAX).unwrap();
        assert_eq!((on(&sent), pass), (vec![3], Pass::Refine));
        assert!(tiles.next(at(500), false, true, true, REFINE_AFTER, usize::MAX).is_none());
    }

    #[test]
    fn tiles_a_whole_row_merge_draws_blurry_get_sharpened_too() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let s = screen(1920, 256);
        let mut tiles = Tiles::default();
        tiles.reset(s.cols * s.rows, s.cols, t0);
        tiles.next(at(0), true, true, true, REFINE_AFTER, usize::MAX);
        // A checkerboard of changed tiles: coarse + coalesced merging covers
        // the whole strip as one rectangle instead of 4 separate strips.
        let (col, row) = (|t: usize| t % s.cols, |t: usize| t / s.cols);
        tiles.dirty = (0..s.cols * s.rows).map(|t| (col(t) + row(t)) % 2 == 0).collect();
        let (sent, pass) = tiles.next(at(10), false, true, true, REFINE_AFTER, usize::MAX).unwrap();
        assert_eq!(pass, Pass::Moving);
        let frame = frame_message(&s, &sent, 1, 70, 0, 1, None);
        let drawn = vec![true; s.cols * s.rows];
        assert_eq!(frame.drawn, drawn);
        tiles.sent(&frame, true, at(10));
        // Once still and idle, everything drawn blurry is re-sent sharp.
        assert_eq!(tiles.next(at(150), false, true, true, REFINE_AFTER, usize::MAX), Some((drawn, Pass::Refine)));
    }

    #[test]
    fn coalesce_merges_fragmented_video_and_keeps_distant_regions_separate() {
        // 30x17 grid (1920x1080): ragged video rows with small static gaps
        // should collapse to one rectangle.
        let (cols, rows) = (30, 17);
        let mut video = vec![true; cols * rows];
        for r in 0..rows {
            // Vary left/right edge and leave a 1-tile static hole per row.
            if r % 2 == 0 {
                video[r * cols] = false;
            }
            if r % 3 == 0 {
                video[r * cols + cols - 1] = false;
            }
            video[r * cols + (r * 3 + 5) % (cols - 2) + 1] = false;
        }
        let raw = merge(&video, cols, rows, 1920, 1080);
        assert!(raw.len() >= 15, "uncoalesced video fragments into many strips (got {})", raw.len());
        let merged = merge_with_coalesce(&video, cols, rows, 1920, 1080, true);
        assert_eq!(merged, vec![Rect { x: 0, y: 0, w: 1920, h: 1080 }]);

        // Two distant small regions (top-left cursor + bottom-right clock) stay separate.
        let mut sparse = vec![false; cols * rows];
        sparse[0] = true;
        sparse[rows * cols - 1] = true;
        let sparse_merged = merge_with_coalesce(&sparse, cols, rows, 1920, 1080, true);
        assert_eq!(sparse_merged.len(), 2);
    }

    fn session(quality: Quality, soft: bool, t0: Instant) -> Session {
        let view = View {
            mon: 0, quality, scale: 1, auto_scale: false, fps: 60, soft, lossless: true, copy: false, stat: false,
            strip: false, pal: false, cache: false, webp: false,
        };
        Session::new(1, Arc::new(|_| {}), view, true, t0)
    }

    #[test]
    fn warm_preview_is_bounded_and_sharp_follows_without_an_ack() {
        let now = Instant::now();
        let screen = painted(1281, 769, doc);
        let preview = WarmPreview::encode(2, &screen, now).unwrap();
        assert!(preview.jpeg.len() <= WARM_MAX);
        assert_eq!(jpeg_size(&preview.jpeg), (321, 193));
        for scale in [1, 2] {
            let mut s = session(Quality::Med, false, now);
            s.view.scale = scale;
            s.view.mon = 2;
            s.mon = 2;
            let (tx, rx) = std::sync::mpsc::channel();
            s.tx = Arc::new(move |out| tx.send(out).unwrap());
            assert!(preview.send(&mut s, &screen, now));
            assert!(!preview.send(&mut s, &screen, now));
            let Out::Binary(msg) = rx.try_recv().unwrap() else { panic!("expected a preview") };
            assert_eq!(&msg[..5], &[1, 1, 0, 0, 0]);
            assert_eq!(&msg[9..15], &[1, 0, 0, 0, 0, 0]);
            assert_eq!(msg[16], FLAG_SOFT);
            assert_eq!(&msg[5..9], &msg[21..25]);
            assert_eq!(u16::from_le_bytes([msg[5], msg[6]]) as usize, screen.width.div_ceil(scale));
            assert_eq!(u16::from_le_bytes([msg[7], msg[8]]) as usize, screen.height.div_ceil(scale));
            assert_eq!(u32::from_le_bytes(msg[25..29].try_into().unwrap()) as usize, preview.jpeg.len());
            assert_eq!(&msg[29..], preview.jpeg);
            assert_eq!(s.inflight_bytes, msg.len());
            assert_eq!(s.dims, (0, 0));
            assert_eq!(s.canvas_gen, None);
            assert!(s.send_ready_at(now).is_none());
            let sharp = s.next_frame(&screen, now).unwrap();
            assert_eq!((s.seq, sharp.pass, sharp.factor), (2, Pass::Fresh, scale));
            assert_ne!(sharp.frame.msg[16] & FLAG_REFINE, 0);
            assert_eq!(s.canvas_gen, Some(screen.generation));
        }
    }

    #[test]
    fn warm_preview_misses_leave_progressive_startup_untouched() {
        let now = Instant::now();
        let mut screen = painted(1200, 800, noise);
        let preview = WarmPreview::encode(0, &screen, now).unwrap();
        let mut s = session(Quality::Med, false, now);
        s.visible = false;
        assert!(!preview.send(&mut s, &screen, now));
        s.visible = true;
        s.view.mon = 1;
        assert!(!preview.send(&mut s, &screen, now));
        s.view.mon = 0;
        s.mon = 1;
        assert!(!preview.send(&mut s, &screen, now));
        s.mon = 0;
        assert!(!preview.send(&mut s, &screen, now + WARM_TTL));
        screen.generation = next_gen();
        assert!(!preview.send(&mut s, &screen, now));
        assert_eq!((s.seq, s.inflight_bytes, s.dims), (0, 0, (0, 0)));
        let cold = s.next_frame(&screen, now).unwrap();
        assert_eq!(s.seq, 1);
        assert_eq!(cold.frame.msg[16], FLAG_SOFT);
    }

    #[test]
    fn invalidation_rejects_a_preview_already_encoding_when_access_was_revoked() {
        let mut cache = WarmCache::default();
        let s = screen(320, 240);
        assert!(cache.preview.is_none());
        assert!(cache.publish(WarmPreview::encode(0, &s, Instant::now()).unwrap()));
        cache.invalidate();
        assert!(cache.preview.is_none());
        assert!(!cache.publish(WarmPreview::encode(0, &s, Instant::now()).unwrap()));
        let fresh = screen(320, 240);
        assert!(!cache.publish(WarmPreview::encode(0, &fresh, Instant::now() - WARM_TTL).unwrap()));
        assert!(cache.publish(WarmPreview::encode(0, &fresh, Instant::now()).unwrap()));
    }

    #[test]
    #[ignore = "requires an active, unlocked desktop session"]
    fn a_real_session_allows_only_a_bounded_preview_window() {
        let start = Instant::now();
        let mut published = false;
        while_unlocked(|| {
            published = true;
            Some(Duration::from_millis(60))
        });
        assert!(published);
        assert!(start.elapsed() >= Duration::from_millis(60));
    }

    #[test]
    fn compact_fresh_pictures_are_sharp_in_one_frame() {
        let now = Instant::now();
        for screen in [painted(1109, 643, doc), painted(1920, 1080, |x, y| [x as u8 / 64, y as u8 / 64, 120])] {
            let mut s = session(Quality::Med, false, now);
            s.view.pal = true;
            let first = s.next_frame(&screen, now).unwrap();
            assert_eq!((first.pass, first.factor), (Pass::Fresh, 1));
            assert_eq!(first.frame.exact, screen.changed);
            assert!(!s.tiles.lossy.contains(&true));
            assert!(s.next_frame(&screen, now + REFINE_AFTER).is_none());
        }
    }

    #[test]
    fn a_mid_size_text_canvas_crosses_the_preview_threshold_but_a_sparser_one_does_not() {
        // Roughly 88k pixels unlike both neighbours, close to the two-pane
        // startup fixture. Spacing the rows farther apart leaves about 70k.
        let dots = |spacing| painted(1537, 913, |x, y| {
            if x % 4 == 1 && y % spacing == 1 { [0; 3] } else { [255; 3] }
        });
        assert_eq!(dots(4).preview_factor(1), Some(2));
        assert_eq!(dots(5).preview_factor(1), None);
    }

    #[test]
    fn dense_startup_refines_before_the_first_ack_and_only_caches_sharp_pixels() {
        let now = Instant::now();
        let screen = painted(1920, 1080, doc);
        let mut s = session(Quality::High, false, now);
        s.view.fps = 1;
        s.view.cache = true;
        s.view.pal = true;
        s.view.strip = true;
        s.view.webp = true;
        let hash = cache::hash_tile(&screen.buf, screen.width, screen.height, screen.cols, 0);
        let preview = s.next_frame(&screen, now).unwrap();
        assert_eq!((preview.pass, preview.factor, preview.frame.msg[16]), (Pass::Fresh, 2, FLAG_SOFT));
        assert!(preview.frame.msg.len() < 160_000);
        assert_eq!(preview.frame.drawn, screen.changed);
        assert!(preview.frame.exact.is_empty() && preview.frame.recalled.is_empty());
        assert_eq!(s.tile_cache.get(hash), None);
        assert_eq!(s.tiles.lossy, screen.changed);
        assert!(!s.has_motion());
        s.record_sent(s.seq, now, preview.frame.msg.len(), preview.pass);

        let repair = s.next_frame(&screen, now).expect("no stillness or ACK wait");
        assert_eq!((repair.pass, repair.factor), (Pass::Refine, 1));
        assert_eq!(&repair.frame.msg[15..17], &[95, FLAG_REFINE | FLAG_FULL_CHROMA | FLAG_LOSSLESS | FLAG_CACHE]);
        assert_eq!(repair.frame.msg[HEADER], 1, "reset the atlas on the repair");
        assert_eq!(repair.frame.exact, screen.changed);
        assert!(repair.frame.recalled.is_empty());
        assert!(s.tile_cache.get(hash).is_some());
        assert!(!s.tiles.lossy.contains(&true));
        s.record_sent(s.seq, now, repair.frame.msg.len(), repair.pass);
        s.ack(s.seq, now);
        assert!(s.next_frame(&screen, now + Duration::from_secs(3)).is_none());

        // A replacement picture on an established socket is still single-shot.
        s.dims = (0, 0);
        let replacement = s.next_frame(&screen, now).unwrap();
        assert_eq!(replacement.pass, Pass::Fresh);
        assert_eq!(replacement.frame.msg[5..], repair.frame.msg[5..]);
    }

    #[test]
    fn preview_preserves_an_odd_half_size_canvas_and_the_requested_still_codec() {
        let now = Instant::now();
        let screen = painted(2561, 1441, doc);
        let mut s = session(Quality::Low, false, now);
        s.view.scale = 2;
        s.view.lossless = false;
        let preview = s.next_frame(&screen, now).unwrap();
        assert_eq!(preview.factor, 4);
        let msg = &preview.frame.msg;
        assert_eq!(u16::from_le_bytes(msg[5..7].try_into().unwrap()), 1281);
        assert_eq!(u16::from_le_bytes(msg[7..9].try_into().unwrap()), 721);
        assert_eq!(jpeg_size(&msg[HEADER + 12..]), (641, 256));
        let repair = s.next_frame(&screen, now).unwrap();
        assert_eq!((repair.pass, repair.factor), (Pass::Refine, 2));
        assert_eq!(&repair.frame.msg[5..9], &msg[5..9]);
        assert_eq!(&repair.frame.msg[15..17], &[75, FLAG_REFINE]);
        assert!(repair.frame.exact.is_empty() && !s.tiles.lossy.contains(&true));
    }

    #[test]
    fn motion_can_preempt_startup_and_restarts_only_its_own_timer() {
        let now = Instant::now();
        let mut screen = painted(1280, 720, doc);
        let mut s = session(Quality::Med, false, now);
        s.view.lossless = false;
        let first = s.next_frame(&screen, now).unwrap();
        assert_eq!(first.frame.msg[16], FLAG_SOFT);
        // A whole row stays outside the JPEG coalescing of the repair.
        capture_for(&mut screen, &mut [&mut s], |x, y| if y < TILE { [0; 3] } else { doc(x, y) });
        let moved = s.next_frame(&screen, now).unwrap();
        assert_eq!((moved.pass, moved.dirty_count), (Pass::Moving, screen.cols));
        s.acked = s.seq;
        let rest = s.next_frame(&screen, now).unwrap();
        assert_eq!((rest.pass, rest.dirty_count), (Pass::Refine, rest.total - screen.cols));
        assert!(!rest.frame.drawn[0] && s.tiles.lossy[0]);
        s.acked = s.seq;
        let final_row = s.next_frame(&screen, now + REFINE_AFTER).unwrap();
        assert_eq!((final_row.pass, final_row.dirty_count), (Pass::Refine, screen.cols));
        assert!(!s.tiles.lossy.contains(&true));
    }

    /// Send a frame of `bytes` at `at`, as `flush_once` records it.
    fn send(s: &mut Session, at: Instant, bytes: usize, pass: Pass) {
        s.seq = s.seq.wrapping_add(1);
        s.last_send = at;
        s.record_sent(s.seq, at, bytes, pass);
    }

    /// Send one frame and have it acknowledged `rtt` later.
    fn round_trip(s: &mut Session, at: Instant, rtt: u64, bytes: usize, pass: Pass) {
        send(s, at, bytes, pass);
        s.ack(s.seq, at + Duration::from_millis(rtt));
    }

    #[test]
    fn inflight_cap_and_quality_backoff_use_excess_delay_and_recover() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let big = 40 * 1024;
        let mut s = session(Quality::Med, true, t0);
        assert_eq!(s.refine_after(), Duration::from_millis(50));
        s.view.fps = 10;
        assert_eq!(s.refine_after(), Duration::from_millis(200));

        // Establish a 20 ms baseline RTT.
        round_trip(&mut s, at(0), 20, 2000, Pass::Moving);
        assert_eq!(s.min_rtt.get(), Some(Duration::from_millis(20)));
        assert_eq!(s.max_inflight(), MAX_INFLIGHT_SMALL);
        assert_eq!(s.quality_backoff, 0);
        // On a link measured at 300 KB/s, a 40 KB moving frame takes over
        // 130 ms on the wire. `MOVING_WIRE` of that is its own time; the rest
        // counts as excess.
        s.bw_bps = Some(300_000.0);

        // One congested blip does not shrink the pipeline or quality.
        round_trip(&mut s, at(100), 170, big, Pass::Moving); // 110 ms excess
        assert!(!s.congested);
        assert_eq!(s.max_inflight(), MAX_INFLIGHT_SMALL);
        assert_eq!(s.quality_backoff, 0);

        // A second congested large moving frame shrinks in-flight to 1 and
        // steps moving quality down (Med -> Low). Sharpening waits no longer
        // (it waits for room on the link instead).
        round_trip(&mut s, at(300), 170, big, Pass::Moving);
        assert!(s.congested);
        assert_eq!(s.max_inflight(), 1);
        assert_eq!(s.quality_backoff, 1);
        assert_eq!(s.view.quality.backoff(s.quality_backoff), Quality::Low);
        assert_eq!(s.refine_after(), Duration::from_millis(200));
        s.view.fps = 2;
        assert_eq!(s.refine_after(), Duration::from_millis(1000), "the 2-frame floor still applies");
        s.view.fps = 10;

        // Two more step down again (Low -> Lowest).
        round_trip(&mut s, at(500), 170, big, Pass::Moving);
        round_trip(&mut s, at(700), 170, big, Pass::Moving);
        assert_eq!(s.quality_backoff, 2);
        assert_eq!(s.view.quality.backoff(s.quality_backoff), Quality::Lowest);

        // Hysteresis band (50..100 ms excess) holds steady without pumping.
        round_trip(&mut s, at(900), 135, big, Pass::Moving); // 75 ms excess
        assert!(s.congested);
        assert_eq!(s.quality_backoff, 2);

        // A clean ack clears congestion and starts the recovery timer, but the
        // pipeline stays at one frame while quality is still backed off.
        round_trip(&mut s, at(1000), 40, big, Pass::Moving); // 20 ms excess
        assert!(!s.congested);
        assert_eq!(s.quality_backoff, 2);
        assert_eq!(s.max_inflight(), 1);

        // Sustained clean acks step moving quality back up after BACKOFF_RECOVER.
        round_trip(&mut s, at(2600), 40, big, Pass::Moving);
        assert_eq!(s.quality_backoff, 1);
        round_trip(&mut s, at(4200), 40, big, Pass::Moving);
        assert_eq!(s.quality_backoff, 0);
        assert_eq!(s.max_inflight(), MAX_INFLIGHT_SMALL);
        assert_eq!(s.refine_after(), Duration::from_millis(200));

        // A fast high-RTT long-distance link (180 ms baseline, 200 ms under
        // load -> 20 ms excess) never triggers congestion backoff.
        let mut far = session(Quality::High, false, t0);
        round_trip(&mut far, at(0), 180, 2000, Pass::Moving);
        for n in 1..=5 {
            round_trip(&mut far, at(n * 250), 200, big, Pass::Moving);
        }
        assert!(!far.congested);
        assert_eq!(far.quality_backoff, 0);
        assert_eq!(far.max_inflight(), MAX_INFLIGHT_SMALL);
    }

    #[test]
    fn one_severely_late_frame_backs_off_at_once_and_small_ones_count_on_slow_links() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut s = session(Quality::High, false, t0);
        round_trip(&mut s, at(0), 30, 2000, Pass::Moving);
        // 300 ms excess on a single 14 KB frame: no need to wait for a streak.
        round_trip(&mut s, at(100), 330, 14 * 1024, Pass::Moving);
        assert!(s.congested);
        assert_eq!(s.quality_backoff, 1);

        // On a link measured at 100 KB/s, a 10 KB frame takes ~100 ms of
        // wire time, so it counts as a burst too.
        let mut slow = session(Quality::High, false, t0);
        round_trip(&mut slow, at(0), 30, 2000, Pass::Moving);
        slow.bw_bps = Some(100_000.0);
        round_trip(&mut slow, at(100), 330, 10 * 1024, Pass::Moving);
        assert_eq!(slow.quality_backoff, 1);
        // Without a throughput estimate, the same frame only marks congestion.
        let mut unknown = session(Quality::High, false, t0);
        round_trip(&mut unknown, at(0), 30, 2000, Pass::Moving);
        round_trip(&mut unknown, at(100), 330, 10 * 1024, Pass::Moving);
        assert!(unknown.congested);
        assert_eq!(unknown.quality_backoff, 0);
    }

    #[test]
    fn tiny_frames_slipping_through_do_not_clear_congestion() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let big = 64 * 1024;
        let mut s = session(Quality::Med, false, t0);
        round_trip(&mut s, at(0), 20, 2000, Pass::Moving);
        // 64 KB take over 150 ms on this link: `MOVING_WIRE` of it is their own.
        s.bw_bps = Some(400_000.0);

        // A congested large frame, then a typing echo that got through fast:
        // the streak survives and the next large frame completes it.
        round_trip(&mut s, at(100), 190, big, Pass::Moving);
        assert_eq!(s.slow_acks, 1);
        round_trip(&mut s, at(300), 25, 1500, Pass::Moving);
        assert_eq!(s.slow_acks, 1, "a tiny clean ack does not reset the streak");
        round_trip(&mut s, at(340), 190, big, Pass::Moving);
        assert!(s.congested);
        assert_eq!(s.quality_backoff, 1);

        // More quick tiny acks right after neither clear congestion nor
        // start quality recovery.
        s.quality_backoff = 0;
        for ms in [540, 580, 680, 780] {
            round_trip(&mut s, at(ms), 22, 1500, Pass::Moving);
            assert!(s.congested, "at {ms} ms");
            assert_eq!(s.max_inflight(), 1);
        }
        // 400 ms after the last congested ack, tiny frames count again.
        round_trip(&mut s, at(940), 22, 1500, Pass::Moving);
        assert!(!s.congested);
        assert_eq!(s.max_inflight(), MAX_INFLIGHT_SMALL);

        // A clean ack of a non-tiny frame clears congestion straight away.
        round_trip(&mut s, at(1000), 190, big, Pass::Moving);
        round_trip(&mut s, at(1200), 190, big, Pass::Moving);
        assert!(s.congested);
        round_trip(&mut s, at(1400), 30, 20 * 1024, Pass::Moving);
        assert!(!s.congested);
    }

    #[test]
    fn baseline_rtt_follows_a_client_that_roams_to_a_slower_path() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut s = session(Quality::Med, false, t0);
        // On the LAN: 2 ms.
        round_trip(&mut s, at(0), 2, 2000, Pass::Moving);
        assert_eq!(s.min_rtt.get(), Some(Duration::from_millis(2)));
        // Roamed to a relay: 160 ms. That looks like queueing at first...
        let mut ms = 1000;
        while ms < 5000 {
            round_trip(&mut s, at(ms), 160, 20 * 1024, Pass::Moving);
            ms += 500;
        }
        assert!(s.congested);
        assert_eq!(s.quality_backoff, s.max_backoff());
        // ...until the LAN samples age out of the window, after which the
        // link is clean again and quality recovers.
        while ms < 30_000 {
            round_trip(&mut s, at(ms), 160, 20 * 1024, Pass::Moving);
            ms += 500;
        }
        assert_eq!(s.min_rtt.get(), Some(Duration::from_millis(160)));
        assert!(!s.congested);
        assert_eq!(s.quality_backoff, 0);
        assert_eq!(s.max_inflight(), MAX_INFLIGHT_SMALL);

        // A faster path is taken up at once.
        round_trip(&mut s, at(30_500), 3, 2000, Pass::Moving);
        assert_eq!(s.min_rtt.get(), Some(Duration::from_millis(3)));
    }

    #[test]
    fn a_big_fresh_frame_neither_sets_the_baseline_nor_backs_off() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut s = session(Quality::High, false, t0);
        // 500 KB first picture over ~3 Mbps: 1.3 s.
        round_trip(&mut s, at(0), 1300, 500_000, Pass::Fresh);
        assert_eq!(s.min_rtt.get(), None);
        assert!(!s.congested);
        let bw = s.bw_bps.unwrap();
        assert!((350_000.0..400_000.0).contains(&bw), "{bw}");
        // Small frames then set a 30 ms baseline, against which later large
        // frames show the link's real delay.
        round_trip(&mut s, at(1400), 30, 2000, Pass::Moving);
        assert_eq!(s.min_rtt.get(), Some(Duration::from_millis(30)));
        round_trip(&mut s, at(1500), 330, 100_000, Pass::Moving);
        assert!(s.congested);
        let bw = s.bw_bps.unwrap();
        assert!((330_000.0..380_000.0).contains(&bw), "{bw}");

        // Nor does a small frame that waited behind it: a cursor blinking
        // while the first picture is still on its way.
        let mut s = session(Quality::High, false, t0);
        send(&mut s, at(0), 500_000, Pass::Fresh);
        send(&mut s, at(600), 600, Pass::Moving);
        s.ack(s.seq.wrapping_sub(1), at(1300));
        s.ack(s.seq, at(1310));
        assert_eq!(s.min_rtt.get(), None);
        // What is sent after it is acknowledged counts again.
        round_trip(&mut s, at(1400), 30, 600, Pass::Moving);
        assert_eq!(s.min_rtt.get(), Some(Duration::from_millis(30)));
    }

    #[test]
    fn stall_backs_off_fully_and_clears_what_was_in_flight() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut s = session(Quality::Med, false, t0);
        s.dims = (1920, 1080);
        round_trip(&mut s, at(0), 20, 2000, Pass::Moving);
        send(&mut s, at(100), 60_000, Pass::Moving);
        send(&mut s, at(120), 60_000, Pass::Moving);
        assert_eq!(s.inflight_bytes, 120_000);
        assert_eq!(s.send_ready_at(at(130)), Some(at(120) + Duration::from_secs(8)));
        assert!(!s.can_capture(at(5000)), "2 s without acks is no longer a stall");
        assert!(s.can_capture(at(8120)));

        s.stalled(at(8120));
        assert_eq!((s.in_flight(), s.inflight_bytes), (0, 0));
        assert!(s.congested);
        assert_eq!(s.quality_backoff, s.max_backoff());
        assert_eq!(s.max_inflight(), 1);
    }

    #[test]
    fn frames_follow_each_other_at_link_speed() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut s = session(Quality::Med, false, t0);
        s.dims = (128, 64);
        s.tiles.reset(2, 2, t0);
        s.tiles.dirty.fill(false);
        round_trip(&mut s, at(0), 30, 2000, Pass::Moving);
        // Backed off: one frame in flight, unless pacing allows more.
        s.quality_backoff = 1;
        assert_eq!(s.max_inflight(), 1);

        // Before the link is measured, only an ack makes room.
        send(&mut s, at(100), 25_000, Pass::Moving);
        assert_eq!(s.send_ready_at(at(150)), Some(at(100) + STALL));
        assert!(!s.can_capture(at(150)));
        s.ack(s.seq, at(180));

        // At 500 KB/s, 25 KB take 50 ms: the next frame may follow 20 ms
        // before the link is done with it, without waiting for an ack.
        s.bw_bps = Some(500_000.0);
        send(&mut s, at(200), 25_000, Pass::Moving);
        assert_eq!(s.link_free, Some(at(250)));
        assert_eq!(s.send_ready_at(at(210)), Some(at(230)));
        assert!(!s.can_capture(at(210)));
        assert_eq!(s.send_ready_at(at(230)), None);
        assert!(s.can_capture(at(230)));
        // Sent then, it queues behind the first.
        send(&mut s, at(230), 25_000, Pass::Refine);
        assert_eq!(s.link_free, Some(at(300)));
        assert_eq!(s.send_ready_at(at(231)), Some(at(280)));
        assert_eq!(s.refine_room_at(at(231)), Some(at(280)));
        // Once everything is acknowledged, nothing is queued.
        s.ack(s.seq, at(340));
        assert_eq!((s.in_flight(), s.link_free), (0, None));
        assert_eq!(s.send_ready_at(at(340)), None);

        // No capture while a copy waits for the canvas as it is: it would
        // replace the copy with tiles.
        s.bw_bps = Some(500_000.0);
        send(&mut s, at(400), 1000, Pass::Moving);
        assert!(s.can_capture(at(420)));
        s.pending_copy = Some(PendingCopy {
            copies: vec![CopyOp { copy: CopyRect { src_x: 0, src_y: 0, dst_x: 0, dst_y: 0, w: 1, h: 1 }, dx: 0, dy: 0, fuzzy: false }],
            residual: vec![false; 2],
            fallback: vec![false; 2],
            gen_after: 0,
            ready_for_scale: true,
        });
        assert!(!s.can_capture(at(420)));
        s.pending_copy = None;
        // No pacing while congested, nor beyond PACED_MAX_INFLIGHT.
        s.congested = true;
        assert_eq!(s.send_ready_at(at(500)), Some(at(400) + STALL));
        assert_eq!(s.refine_room_at(at(500)), None);
        s.congested = false;
        let last = 500 + PACED_MAX_INFLIGHT as u64 - 1;
        for ms in 501..=last {
            send(&mut s, at(ms), 1000, Pass::Moving);
        }
        assert_eq!(s.in_flight(), PACED_MAX_INFLIGHT);
        assert_eq!(s.send_ready_at(at(600)), Some(at(last) + STALL));
        // A stall still counts, from the last send.
        assert!(s.can_capture(at(last) + STALL));
    }

    #[test]
    fn small_frames_in_flight_do_not_hold_up_sharpening() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut s = session(Quality::Lowest, true, t0);
        round_trip(&mut s, at(0), 30, 2000, Pass::Moving);
        s.bw_bps = Some(500_000.0);
        // A scrollbar fading out after a scroll: a 2 KB frame every 16 ms,
        // each 4 ms on the wire.
        for n in 0..3 {
            send(&mut s, at(100 + n * 16), 2000, Pass::Moving);
        }
        assert_eq!(s.in_flight(), 3);
        assert_eq!(s.refine_room_at(at(132)), Some(at(132)));
    }

    #[test]
    fn a_frame_on_the_wire_is_not_congestion() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut s = session(Quality::Med, false, t0);
        round_trip(&mut s, at(0), 30, 2000, Pass::Moving);
        s.bw_bps = Some(500_000.0);
        // 25 KB pieces of a sharpening pass, each 50 ms on the wire and
        // waiting up to 40 ms behind the one before: 90 ms beyond the
        // baseline round trip, of which only 40 is queueing.
        for n in 0..6 {
            round_trip(&mut s, at(100 + n * 100), 120, 25_000, Pass::Refine);
            s.bw_bps = Some(500_000.0);
        }
        assert!(!s.congested);
        assert_eq!(s.quality_backoff, 0);
        // So with moving frames sized to the link: 16 KB, 32 ms on the wire.
        for n in 0..6 {
            round_trip(&mut s, at(1000 + n * 100), 100, 16_000, Pass::Moving);
            s.bw_bps = Some(500_000.0);
        }
        assert_eq!((s.congested, s.quality_backoff), (false, 0));
        // A moving frame that takes longer is late for its size: 25 KB take
        // 50 ms, and with 40 behind the one before, 77 count.
        for n in 0..6 {
            round_trip(&mut s, at(2000 + n * 100), 140, 25_000, Pass::Moving);
            s.bw_bps = Some(500_000.0);
        }
        assert_eq!(s.quality_backoff, 1);
    }

    #[test]
    fn small_frames_pipeline_deeper_on_a_healthy_link() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        // 150 ms baseline (WAN / Tailscale relay).
        let mut s = session(Quality::Med, false, t0);
        round_trip(&mut s, at(0), 150, 2000, Pass::Moving);

        // Typing: up to 4 small frames in flight.
        for n in 1..=3 {
            send(&mut s, at(200 + n * 16), 2000, Pass::Moving);
            assert!(s.send_ready_at(at(270)).is_none(), "{n} in flight");
        }
        send(&mut s, at(264), 2000, Pass::Moving);
        assert_eq!(s.in_flight(), 4);
        assert!(s.send_ready_at(at(270)).is_some());
        // A cumulative ack releases every frame it covers.
        s.ack(s.seq.wrapping_sub(1), at(400));
        assert_eq!((s.in_flight(), s.inflight_bytes), (1, 2000));
        s.ack(s.seq, at(420));
        assert_eq!((s.in_flight(), s.inflight_bytes), (0, 0));

        // Large frames: at most 2 in flight.
        send(&mut s, at(500), 40_000, Pass::Moving);
        assert_eq!(s.max_inflight(), MAX_INFLIGHT);
        assert!(s.send_ready_at(at(510)).is_none());
        send(&mut s, at(516), 2000, Pass::Moving);
        assert!(s.send_ready_at(at(520)).is_some());
        s.ack(s.seq, at(700));
        assert_eq!(s.inflight_bytes, 0);

        // Congested: one frame, however small.
        s.congested = true;
        send(&mut s, at(800), 1000, Pass::Moving);
        assert_eq!(s.max_inflight(), 1);
        assert!(s.send_ready_at(at(810)).is_some());
    }

    #[test]
    fn congestion_defers_lossless_and_softens_motion() {
        let t0 = Instant::now();
        let total = 30 * 17;
        let pane = 100; // a scrolling pane: ~20% of the screen
        let mut s = session(Quality::Med, false, t0);
        let (sharp, sharp_flags) = (90, FLAG_REFINE | FLAG_FULL_CHROMA | FLAG_LOSSLESS);

        // Healthy: a pane under 25% scrolls losslessly.
        assert_eq!(s.frame_params(Pass::Moving, pane, total), (70, FLAG_LOSSLESS));
        // Large motion stays JPEG as before.
        assert_eq!(s.frame_params(Pass::Moving, 200, total), (70, 0));

        // One step: lower quality, JPEG while moving, not yet soft.
        s.quality_backoff = 1;
        assert_eq!(s.frame_params(Pass::Moving, pane, total), (45, 0));
        // Typing stays sharp and lossless.
        assert_eq!(s.frame_params(Pass::Moving, 4, total), (45, FLAG_LOSSLESS));
        // Sharp passes are untouched.
        assert_eq!(s.frame_params(Pass::Refine, pane, total), (sharp, sharp_flags));
        assert_eq!(s.frame_params(Pass::Fresh, total, total), (sharp, sharp_flags));

        // Two steps: soft too, even though the view did not ask for it.
        s.quality_backoff = 2;
        assert_eq!(s.frame_params(Pass::Moving, pane, total), (30, FLAG_SOFT));
        assert_eq!(s.frame_params(Pass::Moving, 4, total), (30, FLAG_LOSSLESS));
        assert_eq!(s.frame_params(Pass::Refine, pane, total), (sharp, sharp_flags));

        // The lowest presets reach soft motion after one step, and every
        // preset can back off at least two.
        for (quality, max) in [(Quality::Lowest, 2), (Quality::Low, 2), (Quality::Med, 3), (Quality::High, 4)] {
            s.view.quality = quality;
            assert_eq!(s.max_backoff(), max, "{quality:?}");
        }
        s.quality_backoff = 1;
        for quality in [Quality::Lowest, Quality::Low] {
            s.view.quality = quality;
            assert_eq!(s.frame_params(Pass::Moving, pane, total), (30, FLAG_SOFT), "{quality:?}");
        }
        s.view.quality = Quality::High;
        assert_eq!(s.frame_params(Pass::Moving, pane, total), (70, 0));

        // Without lossless, nothing changes but quality and softness.
        s.view.lossless = false;
        s.quality_backoff = 0;
        assert_eq!(s.frame_params(Pass::Moving, pane, total), (85, 0));
        s.view.soft = true;
        assert_eq!(s.frame_params(Pass::Moving, pane, total), (85, FLAG_SOFT));
    }

    #[test]
    fn refine_budget_is_one_frame_on_fast_links_and_chunked_on_slow_ones() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);

        // Unmeasured, healthy: everything at once.
        let mut s = session(Quality::Med, false, t0);
        assert_eq!(s.refine_budget(), usize::MAX);

        // LAN: a 200 KB frame drawn 12 ms after sending over a 2 ms baseline.
        round_trip(&mut s, at(0), 2, 2000, Pass::Moving);
        round_trip(&mut s, at(100), 12, 200_000, Pass::Refine);
        assert!(s.bw_bps.unwrap() >= FAST_LINK_BPS);
        assert_eq!(s.refine_budget(), usize::MAX);
        // Quick small acks never drag a fast estimate down.
        for n in 0..20 {
            round_trip(&mut s, at(200 + n * 20), 3, 13_000, Pass::Moving);
        }
        assert!(s.bw_bps.unwrap() >= FAST_LINK_BPS);
        // A fast link that is congested still chunks, at the largest size.
        s.congested = true;
        assert_eq!(s.refine_budget(), (REFINE_MAX_BYTES / DEFAULT_TILE_BYTES) as usize);

        // ~1 MB/s: 70 ms is 70 KB, about 38 tiles at the default 1800 B/tile.
        let mut slow = session(Quality::Med, false, t0);
        round_trip(&mut slow, at(0), 30, 2000, Pass::Moving);
        round_trip(&mut slow, at(100), 130, 100_000, Pass::Refine);
        let bw = slow.bw_bps.unwrap();
        assert!((990_000.0..1_010_000.0).contains(&bw), "{bw}");
        assert_eq!(slow.refine_budget(), (bw * REFINE_WIRE_SECS / DEFAULT_TILE_BYTES) as usize);
        // Measured bytes per tile take over from the default.
        slow.note_tile_bytes(500 * 700, 500);
        assert_eq!(slow.refine_budget(), (bw * REFINE_WIRE_SECS / 700.0) as usize);
        // Never fewer than MIN_REFINE_TILES.
        slow.tile_bytes = None;
        slow.bw_bps = Some(200_000.0);
        assert_eq!(slow.refine_budget(), MIN_REFINE_TILES);
        slow.bw_bps = None;
        slow.quality_backoff = 1;
        assert_eq!(slow.refine_budget(), MIN_REFINE_TILES);
    }

    #[test]
    fn refine_goes_out_in_row_bands_and_motion_preempts_it() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let on = |v: &[bool]| (0..v.len()).filter(|&i| v[i]).collect::<Vec<_>>();
        let (cols, rows) = (30, 17);
        let n = cols * rows;
        let mut tiles = Tiles::default();
        tiles.reset(n, cols, t0);
        // A fresh picture ignores the budget.
        let (sent, pass) = tiles.next(at(0), true, true, true, REFINE_AFTER, 16).unwrap();
        assert_eq!((on(&sent).len(), pass), (n, Pass::Fresh));

        // A full-screen scroll goes out blurry.
        tiles.dirty = vec![true; n];
        assert_eq!(tiles.next(at(10), false, true, true, REFINE_AFTER, 100).unwrap().1, Pass::Moving);

        // On a fast link it all sharpens in one frame.
        let mut fast = Tiles { dirty: tiles.dirty.clone(), lossy: tiles.lossy.clone(), changed_at: tiles.changed_at.clone(), cols };
        let (sent, pass) = fast.next(at(150), false, true, true, REFINE_AFTER, usize::MAX).unwrap();
        assert_eq!((on(&sent).len(), pass), (n, Pass::Refine));
        assert!(fast.next(at(150), false, true, true, REFINE_AFTER, usize::MAX).is_none());

        // On a slow one, in whole rows from the top: 100 tiles is 3 rows.
        let (sent, pass) = tiles.next(at(150), false, true, true, REFINE_AFTER, 100).unwrap();
        assert_eq!((on(&sent), pass), ((0..90).collect::<Vec<_>>(), Pass::Refine));
        assert!(tiles.lossy[90..].iter().all(|&l| l), "the rest waits");

        // Motion comes first; the tile it touched restarts its wait.
        let moved = 10 * cols + 5;
        tiles.dirty[moved] = true;
        let (sent, pass) = tiles.next(at(160), false, true, true, REFINE_AFTER, 100).unwrap();
        assert_eq!((on(&sent), pass), (vec![moved], Pass::Moving));

        // The next chunks carry on below.
        let (sent, _) = tiles.next(at(170), false, false, true, REFINE_AFTER, 100).unwrap();
        assert_eq!(on(&sent), (90..180).collect::<Vec<_>>());
        let mut chunks = 2;
        let mut refined = 180;
        while let Some((sent, pass)) = tiles.next(at(200), false, false, true, REFINE_AFTER, 100) {
            assert_eq!(pass, Pass::Refine);
            assert!(!sent[moved], "a moved tile waits for its own stillness");
            refined += on(&sent).len();
            chunks += 1;
        }
        assert_eq!((chunks, refined), (6, n - 1));
        let (sent, _) = tiles.next(at(260), false, false, true, REFINE_AFTER, 100).unwrap();
        assert_eq!(on(&sent), vec![moved]);

        // A budget smaller than a row still takes the whole first row.
        tiles.lossy = vec![true; n];
        let (sent, _) = tiles.next(at(400), false, false, true, REFINE_AFTER, 16).unwrap();
        assert_eq!(on(&sent), (0..cols).collect::<Vec<_>>());
    }

    #[test]
    fn capture_rate_follows_the_fastest_client_within_the_host_limit() {
        let host = Duration::from_secs_f64(1.0 / 60.0);
        let ms = |d: Duration| (d.as_secs_f64() * 1000.0).round() as u32;
        assert_eq!(ms(capture_interval(host, [].into_iter())), 17);
        assert_eq!(ms(capture_interval(host, [10].into_iter())), 100);
        assert_eq!(ms(capture_interval(host, [10, 30].into_iter())), 33);
        assert_eq!(ms(capture_interval(host, [10, 0].into_iter())), 17, "0 means uncapped");
        assert_eq!(ms(capture_interval(host, [240].into_iter())), 17, "never above the host limit");
    }

    /// Width and height from a baseline JPEG's start-of-frame segment.
    fn jpeg_size(jpeg: &[u8]) -> (u16, u16) {
        let at = jpeg.windows(2).position(|w| w == [0xFF, 0xC0]).expect("SOF0 marker");
        let h = u16::from_be_bytes([jpeg[at + 5], jpeg[at + 6]]);
        let w = u16::from_be_bytes([jpeg[at + 7], jpeg[at + 8]]);
        (w, h)
    }

    #[test]
    fn downscale_averages_blocks_and_partial_edges() {
        // 5x3 screen; blue channel = x * 10 + y, others 0.
        let (w, h) = (5, 3);
        let mut data = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                data[(y * w + x) * 4] = (x * 10 + y) as u8;
            }
        }
        let mut s = Screen::default();
        s.update(Pixels::bgra(w, h, w * 4, &data), false);
        let all = Rect { x: 0, y: 0, w, h };

        let (out, ow, oh) = downscale(&s, all, 2);
        assert_eq!((ow, oh), (3, 2));
        let blue: Vec<u8> = out.chunks(4).map(|p| p[0]).collect();
        // (0+1+10+11)/4 = 5.5 -> 6; (20+21+30+31)/4 = 25.5 -> 26; edge column x=4: (40+41)/2 = 40.5 -> 41;
        // bottom row y=2 alone: (2+12)/2 = 7, (22+32)/2 = 27, 42.
        assert_eq!(blue, vec![6, 26, 41, 7, 27, 42]);
        assert!(out.chunks(4).all(|p| p[1] == 0 && p[2] == 0 && p[3] == 255));

        let (out, ow, oh) = downscale(&s, all, 4);
        assert_eq!((ow, oh), (2, 1));
        // first block: x 0..4, y 0..3 -> mean of x*10+y = 15 + 1 = 16; second: x = 4 -> 40 + 1 = 41
        assert_eq!(out.chunks(4).map(|p| p[0]).collect::<Vec<_>>(), vec![16, 41]);
    }

    /// A BGRA screen whose pixels come from `paint(x, y)`, with the 4th byte
    /// left as junk the way capture may hand it over.
    fn painted(width: usize, height: usize, paint: impl Fn(usize, usize) -> [u8; 3]) -> Screen {
        let mut data = Vec::with_capacity(width * height * 4);
        for y in 0..height {
            for x in 0..width {
                let [b, g, r] = paint(x, y);
                data.extend_from_slice(&[b, g, r, 7]);
            }
        }
        let mut s = Screen::default();
        s.update(Pixels::bgra(width, height, width * 4, &data), false);
        s
    }

    /// Noise: every pixel a different colour from its neighbours.
    fn noise(x: usize, y: usize) -> [u8; 3] {
        let v = ((x * 7919 + y * 104_729) as u32).wrapping_mul(2_654_435_761);
        [(v >> 8) as u8, (v >> 16) as u8, (v >> 24) as u8]
    }

    /// (x, y, w, h, format, image bytes) of each rectangle of a lossless frame.
    fn parts(msg: &[u8]) -> Vec<(usize, usize, usize, usize, u8, &[u8])> {
        let u16at = |i: usize| u16::from_le_bytes([msg[i], msg[i + 1]]) as usize;
        let mut at = HEADER;
        let out = (0..u16at(9))
            .map(|_| {
                let len = u32::from_le_bytes(msg[at + 9..at + 13].try_into().unwrap()) as usize;
                let part = (u16at(at), u16at(at + 2), u16at(at + 4), u16at(at + 6), msg[at + 8], &msg[at + 13..at + 13 + len]);
                at += 13 + len;
                part
            })
            .collect();
        assert_eq!(at, msg.len());
        out
    }

    fn webp_rgba(data: &[u8]) -> (usize, usize, Vec<u8>) {
        let mut d = image_webp::WebPDecoder::new(std::io::Cursor::new(data)).unwrap();
        let (w, h) = d.dimensions();
        let mut buf = vec![0; d.output_buffer_size().unwrap()];
        d.read_image(&mut buf).unwrap();
        let rgba = if d.has_alpha() { buf } else { buf.chunks(3).flat_map(|p| [p[0], p[1], p[2], 255]).collect() };
        (w as usize, h as usize, rgba)
    }

    #[test]
    fn lossless_frames_are_exact_and_leave_photos_to_jpeg() {
        // 3 x 2 tiles of text-like stripes, with noise (a "photo") in the top middle one.
        let stripes = |x: usize, y: usize| if (x / 3 + y / 5) % 4 == 0 { [20, 30, 40] } else { [250, 245, 240] };
        let s = painted(192, 100, |x, y| if (64..128).contains(&x) && y < 64 { noise(x, y) } else { stripes(x, y) });
        let flags = FLAG_REFINE | FLAG_FULL_CHROMA | FLAG_LOSSLESS;
        let Frame { msg, exact, .. } = frame_message(&s, &s.changed, 1, 90, flags, 3, None);
        assert_eq!(msg[16], flags);
        assert_eq!(exact, vec![true, false, true, true, true, true]);
        let p = parts(&msg);
        // The whole screen losslessly, then the photo tile as JPEG on top.
        assert_eq!(p.iter().map(|q| (q.0, q.1, q.2, q.3, q.4)).collect::<Vec<_>>(), vec![(0, 0, 192, 100, 1), (64, 0, 64, 64, 0)]);
        assert_eq!(&p[0].5[..4], b"RIFF");
        assert_eq!(&p[1].5[..2], &[0xFF, 0xD8]);
        let (w, h, rgba) = webp_rgba(p[0].5);
        assert_eq!((w, h), (192, 100));
        for y in 0..100 {
            for x in 0..192 {
                let got = &rgba[(y * 192 + x) * 4..][..4];
                let [b, g, r] = if (64..128).contains(&x) && y < 64 { [128, 128, 128] } else { stripes(x, y) };
                assert_eq!(got, [r, g, b, 255], "pixel {x},{y}");
            }
        }
    }

    #[test]
    fn photo_jpegs_span_flat_tiles_only_within_what_is_sent() {
        // Photos in tiles 0 and 3, with the maximum flat gap between them.
        let s = painted(320, 64, |x, y| if matches!(x / TILE, 0 | 3) { noise(x, y) } else { [240; 3] });
        let jpegs = |tiles: &[bool]| {
            let Frame { msg, exact, .. } = frame_message(&s, tiles, 1, 70, FLAG_LOSSLESS, 6, None);
            let rects = parts(&msg).iter().filter(|p| p.4 == 0).map(|p| (p.0, p.2)).collect::<Vec<_>>();
            (rects, exact)
        };
        // All sent: one JPEG over tiles 0 to 3.
        assert_eq!(jpegs(&[true; 5]), (vec![(0, 256)], vec![false, false, false, false, true]));
        // Tile 1 not sent: it must not be drawn over.
        assert_eq!(jpegs(&[true, false, true, true, false]), (vec![(0, 64), (192, 64)], vec![false, false, true, false, false]));
    }

    #[test]
    fn wide_photo_gap_stays_lossless_and_webp_margins_are_trimmed() {
        let flat = [104, 150, 248];
        let s = painted(6 * TILE + 17, 33, |x, y| {
            if matches!(x / TILE, 0 | 6) { noise(x, y) } else { flat }
        });
        let Frame { msg, exact, .. } = frame_message(&s, &s.changed, 2, 70, FLAG_LOSSLESS, 7, None);
        assert_eq!(exact, [false, true, true, true, true, true, false]);
        let parts = parts(&msg);
        let rects: Vec<_> = parts.iter().map(|p| (p.0, p.1, p.2, p.3, p.4)).collect();
        assert_eq!(rects, [(32, 0, 160, 17, 1), (0, 0, 32, 17, 0), (192, 0, 9, 17, 0)]);
        let (w, h, rgba) = webp_rgba(parts[0].5);
        assert_eq!((w, h), (160, 17));
        assert!(rgba.chunks_exact(4).all(|p| p == [flat[2], flat[1], flat[0], 255]));
    }

    #[test]
    fn lossless_at_half_resolution_is_the_downscaled_image() {
        let s = painted(128, 64, |x, _| if x < 64 { [0, 0, 0] } else { [200, 100, 50] });
        let Frame { msg, exact, .. } = frame_message(&s, &s.changed, 2, 70, FLAG_LOSSLESS, 4, None);
        assert_eq!(exact, vec![true, true]);
        let p = parts(&msg);
        assert_eq!(p.iter().map(|q| (q.0, q.1, q.2, q.3, q.4)).collect::<Vec<_>>(), vec![(0, 0, 64, 32, 1)]);
        let (w, h, rgba) = webp_rgba(p[0].5);
        assert_eq!((w, h), (64, 32));
        assert_eq!((&rgba[..4], &rgba[63 * 4..64 * 4]), (&[0, 0, 0, 255][..], &[50, 100, 200, 255][..]));
    }

    #[test]
    fn soft_frames_stay_jpeg_and_flagless_frames_are_unchanged() {
        let s = painted(64, 64, |x, y| if (x + y) % 9 == 0 { [0, 0, 0] } else { [255, 255, 255] });
        let Frame { msg, exact, .. } = frame_message(&s, &s.changed, 1, 70, 0, 5, None);
        assert!(exact.is_empty());
        assert_eq!(&msg[HEADER + 12..HEADER + 14], &[0xFF, 0xD8], "no format byte without the flag");
    }

    /// Text-like page content: dark specks on a light page, no two rows
    /// alike (a real hash: `noise` is linear, so it repeats when shifted).
    fn doc(x: usize, y: usize) -> [u8; 3] {
        page(0, x, y)
    }

    fn page(seed: u64, x: usize, y: usize) -> [u8; 3] {
        let mut v = (x as u64) << 32 ^ y as u64 ^ seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        v = (v ^ (v >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        v = (v ^ (v >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        v ^= v >> 31;
        if v.is_multiple_of(5) { [30, 30, 40] } else { [250, 248, 245] }
    }

    /// Capture a picture painted by `paint` into `s`.
    fn capture(s: &mut Screen, width: usize, height: usize, detect: bool, paint: impl Fn(usize, usize) -> [u8; 3]) {
        let mut data = Vec::with_capacity(width * height * 4);
        for y in 0..height {
            for x in 0..width {
                let [b, g, r] = paint(x, y);
                data.extend_from_slice(&[b, g, r, 7]);
            }
        }
        s.update(Pixels::bgra(width, height, width * 4, &data), detect);
    }

    /// A client's full-resolution canvas showing `before`, after all of the
    /// scroll's copies (in sequential drawImage order) and then its residual
    /// tiles drawn from `s`.
    fn replay(before: &[u8], s: &Screen, sc: &ScreenScroll) -> Vec<u8> {
        let stride = s.width * 4;
        let mut canvas = before.to_vec();
        for op in &sc.copies {
            let c = op.copy;
            // Canvas2D drawImage(cv, ...) snapshots source before writing dst.
            let snap = canvas.clone();
            for r in 0..c.h {
                canvas[(c.dst_y + r) * stride + c.dst_x * 4..][..c.w * 4]
                    .copy_from_slice(&snap[(c.src_y + r) * stride + c.src_x * 4..][..c.w * 4]);
            }
        }
        for t in (0..sc.residual.len()).filter(|&t| sc.residual[t]) {
            let b = s.tile_box(t % s.cols, t / s.cols);
            for y in b.y..b.y + b.h {
                let at = y * stride + b.x * 4;
                canvas[at..at + b.w * 4].copy_from_slice(&s.buf[at..at + b.w * 4]);
            }
        }
        canvas
    }

    fn same_rgb(a: &[u8], b: &[u8]) -> bool {
        a.len() == b.len() && same_pixels(a, b, false)
    }

    fn rows_of(tiles: &[bool], cols: usize) -> Vec<usize> {
        let mut rows: Vec<usize> = (0..tiles.len()).filter(|&t| tiles[t]).map(|t| t / cols).collect();
        rows.dedup();
        rows
    }

    #[test]
    fn a_vertical_scroll_becomes_a_copy_and_the_revealed_strip() {
        let (w, h) = (640, 512);
        // (scrolled from, to, copy, rows still to draw)
        let cases = [
            // Down the page: content moves up 96 px; the bottom 96 px are new.
            (0, 96, CopyRect { src_x: 0, src_y: 96, dst_x: 0, dst_y: 0, w, h: 384 }, vec![6, 7]),
            // Back up 56 px: content moves down; the top is new.
            (96, 40, CopyRect { src_x: 0, src_y: 8, dst_x: 0, dst_y: 64, w, h: 448 }, vec![0]),
        ];
        for (from, to, copy, rows) in cases {
            let mut s = Screen::default();
            capture(&mut s, w, h, true, |x, y| doc(x, y + from));
            assert!(s.scroll.is_none(), "a first picture has nothing to scroll from");
            let (before, generation) = (s.buf.clone(), s.generation);
            capture(&mut s, w, h, true, |x, y| doc(x, y + to));
            assert_ne!(s.generation, generation);
            let sc = s.scroll.as_ref().expect("the scroll is found");
            assert_eq!(sc.copies.len(), 1);
            assert_eq!((sc.copies[0].dx, sc.copies[0].dy), (0, from as isize - to as isize));
            assert_eq!(sc.copies[0].copy, copy);
            assert_eq!(rows_of(&sc.residual, s.cols), rows, "only the revealed strip is drawn");
            assert!(sc.residual.iter().zip(&s.changed).all(|(&r, &c)| !r || c));
            assert!(same_rgb(&replay(&before, &s, sc), &s.buf), "copy and strip make the new picture");
            assert!(sc.copies[0].copy.fits(2, w, h));

            // Not looked for: the same capture is only changed tiles.
            let mut plain = Screen::default();
            capture(&mut plain, w, h, false, |x, y| doc(x, y + from));
            capture(&mut plain, w, h, false, |x, y| doc(x, y + to));
            assert!(plain.scroll.is_none());
            assert_eq!(plain.changed, s.changed);
            assert_eq!(plain.buf, s.buf);
        }
    }

    #[test]
    fn fixed_headers_sidebars_scrollbars_and_overlays_are_drawn_over_the_copy() {
        let (w, h) = (640, 512);
        let page = |off: usize| {
            move |x: usize, y: usize| -> [u8; 3] {
                if y < 80 {
                    noise(x, y) // a busy fixed header
                } else if x < 100 {
                    noise(x + 7, y) // a fixed sidebar
                } else if x >= 624 {
                    // A scrollbar whose thumb follows the page.
                    let thumb = 80 + off / 2;
                    if (thumb..thumb + 40).contains(&y) { [120; 3] } else { [230; 3] }
                } else if (256..320).contains(&x) && (256..320).contains(&y) {
                    noise(x, y + 1) // a floating button, exactly one tile, that stays put
                } else {
                    doc(x, y - 80 + off)
                }
            }
        };
        let mut s = Screen::default();
        capture(&mut s, w, h, true, page(0));
        let before = s.buf.clone();
        capture(&mut s, w, h, true, page(64));
        let sc = s.scroll.as_ref().expect("the page scrolled");
        assert_eq!((sc.copies[0].dx, sc.copies[0].dy), (0, -64));
        let inside = sc.copies[0].copy.dst_tiles();
        let button = 4 * s.cols + 4;
        assert!((inside.c0..inside.c1).contains(&4) && (inside.r0..inside.r1).contains(&4));
        assert!(!s.changed[button], "the button did not change...");
        assert!(sc.residual[button], "...but the copy drew over it, so it is drawn again");
        // Every tile in the copy that it does not reproduce is drawn again,
        // the scrollbar's among them.
        for ty in inside.r0..inside.r1 {
            for tx in inside.c0..inside.c1 {
                let b = s.tile_box(tx, ty);
                let exact = (0..b.h).all(|r| {
                    let at = (b.y + r) * w * 4 + b.x * 4;
                    let src = ((b.y + r) as isize - sc.copies[0].dy) as usize * w * 4 + b.x * 4;
                    same_rgb(&s.buf[at..at + b.w * 4], &before[src..src + b.w * 4])
                });
                assert_eq!(sc.residual[ty * s.cols + tx], !exact, "tile {tx},{ty}");
            }
        }
        assert!(sc.residual[2 * s.cols + 9], "the scrollbar's thumb moved");
        assert!(same_rgb(&replay(&before, &s, sc), &s.buf));
        // The fixed header and sidebar outside the copy are not sent at all.
        assert!(!sc.residual[0] && !sc.residual[s.cols]);
    }

    #[test]
    fn blank_rows_new_content_and_small_changes_find_no_scroll() {
        let (w, h) = (640, 512);
        let scroll_after = |a: &dyn Fn(usize, usize) -> [u8; 3], b: &dyn Fn(usize, usize) -> [u8; 3]| {
            let mut s = Screen::default();
            capture(&mut s, w, h, true, a);
            capture(&mut s, w, h, true, b);
            assert!(s.changed.contains(&true));
            s.scroll.is_some()
        };
        // Rows of one colour each, moved: they would match anywhere.
        let stripes = |off: usize| move |_: usize, y: usize| [((y + off) / 3 % 7 * 30) as u8; 3];
        assert!(!scroll_after(&stripes(0), &stripes(10)));
        // A page going blank.
        assert!(!scroll_after(&doc, &|_, _| [255; 3]));
        // A different page.
        assert!(!scroll_after(&doc, &|x, y| page(1, x, y)));
        // Typing: one tile.
        assert!(!scroll_after(&doc, &|x, y| if x < 64 && y < 64 { [0; 3] } else { doc(x, y) }));
        // A blank page with a little text, scrolled: blank rows are skipped,
        // and what is left still finds it.
        let sparse = |off: usize| move |x: usize, y: usize| if (y + off) % 40 < 12 { doc(x, y + off) } else { [255; 3] };
        let mut s = Screen::default();
        capture(&mut s, w, h, true, sparse(0));
        let before = s.buf.clone();
        capture(&mut s, w, h, true, sparse(80));
        let sc = s.scroll.as_ref().expect("the text lines find it");
        assert_eq!(sc.copies[0].dy, -80);
        assert!(same_rgb(&replay(&before, &s, sc), &s.buf));
    }

    #[test]
    fn moves_the_os_reports_are_checked_and_may_be_sideways() {
        use crate::platform::MoveRect;
        let (w, h) = (640, 512);
        let picture = |off: usize| {
            let mut data = Vec::with_capacity(w * h * 4);
            for y in 0..h {
                for x in 0..w {
                    let [b, g, r] = doc(x + off, y);
                    data.extend_from_slice(&[b, g, r, 0]);
                }
            }
            data
        };
        let (a, b) = (picture(0), picture(128));
        // Content moved 128 px left: what is now at x came from x + 128.
        let moved = [MoveRect { src_x: 128, src_y: 0, dst_x: 0, dst_y: 0, w: 512, h }];
        let mut s = Screen::default();
        s.update(Pixels::bgra(w, h, w * 4, &a), true);
        let before = s.buf.clone();
        s.update(Pixels { moves: Some(&moved), ..Pixels::bgra(w, h, w * 4, &b) }, true);
        let sc = s.scroll.as_ref().expect("the reported move checks out");
        assert_eq!((sc.copies[0].dx, sc.copies[0].dy), (-128, 0));
        assert_eq!(sc.copies[0].copy, CopyRect { src_x: 128, src_y: 0, dst_x: 0, dst_y: 0, w: 512, h });
        assert!(same_rgb(&replay(&before, &s, sc), &s.buf));

        // A report the pixels do not bear out is ignored.
        let wrong = [MoveRect { src_x: 64, ..moved[0] }];
        let mut s = Screen::default();
        s.update(Pixels::bgra(w, h, w * 4, &a), true);
        s.update(Pixels { moves: Some(&wrong), ..Pixels::bgra(w, h, w * 4, &b) }, true);
        assert!(s.scroll.is_none());
        // As are small ones (and nothing is looked for when not asked).
        let small = [MoveRect { w: 64, h: 64, ..moved[0] }];
        let mut s = Screen::default();
        s.update(Pixels::bgra(w, h, w * 4, &a), true);
        s.update(Pixels { moves: Some(&small), ..Pixels::bgra(w, h, w * 4, &b) }, true);
        assert!(s.scroll.is_none());
        let mut s = Screen::default();
        s.update(Pixels::bgra(w, h, w * 4, &a), false);
        s.update(Pixels { moves: Some(&moved), ..Pixels::bgra(w, h, w * 4, &b) }, false);
        assert!(s.scroll.is_none());
    }

    #[test]
    fn dropped_copy_under_partial_damage_is_read_back() {
        // The second operation reads entirely from the first destination.
        // Its replacement must include the rows missing from the damage list.
        let (w, h) = (640, 640);
        let mut s = Screen::default();
        capture(&mut s, w, h, false, doc);
        let before = s.buf.clone();
        let mut now = before.clone();
        for y in 0..h {
            let source = if y < 384 { y + 64 } else { y - 256 };
            now[y * w * 4..][..w * 4].copy_from_slice(&before[source * w * 4..][..w * 4]);
        }
        let px = Pixels::bgra(w, h, w * 4, &now);
        let region = TileRect { c0: 0, r0: 0, c1: s.cols, r1: s.rows };
        let cs = [-64, 256]
            .into_iter()
            .map(|dy| {
                let (matched_exact, matched_fuzzy) = s.match_tiles(&px, 0, dy, region, false);
                ScrollCandidate { dx: 0, dy, region, matched_exact, matched_fuzzy }
            })
            .collect();
        s.changed.fill(false);
        // Damage touches every tile but accounts for only some of the rows.
        for y in (0..h).step_by(TILE) {
            s.diff_rect(&px, DamageRect { x: 0, y, w, h: 8 });
        }
        let sc = s.accept_scroll(&px, cs, true).expect("retained first copy");
        assert_eq!(sc.copies.len(), 1);
        assert!(same_rgb(&replay(&before, &s, &sc), &now));
    }

    #[test]
    fn a_scroll_under_damage_reads_in_the_whole_copy() {
        use crate::platform::DamageRect;
        // The compositor reports only part of the scrolled pane as damaged
        // (wrongly): the buffer must still end up as the client will show it.
        let (w, h) = (640, 512);
        let mut s = Screen::default();
        capture(&mut s, w, h, true, doc);
        let before = s.buf.clone();
        let mut data = Vec::with_capacity(w * h * 4);
        for y in 0..h {
            for x in 0..w {
                let [b, g, r] = doc(x, y + 64);
                data.extend_from_slice(&[b, g, r, 0]);
            }
        }
        let damage = [DamageRect { x: 0, y: 0, w, h: 300 }];
        s.update(Pixels { damage: Some(&damage), ..Pixels::bgra(w, h, w * 4, &data) }, true);
        let sc = s.scroll.as_ref().expect("scrolled");
        assert_eq!(sc.copies[0].dy, -64);
        let shown = replay(&before, &s, sc);
        assert!(same_rgb(&shown, &s.buf), "the buffer is what the client shows");
        let c = sc.copies[0].copy;
        for y in c.dst_y..c.dst_y + c.h {
            let at = y * w * 4 + c.dst_x * 4;
            assert!(same_rgb(&s.buf[at..at + c.w * 4], &data[at..at + c.w * 4]), "row {y}");
        }
    }

    #[test]
    fn copy_wire_format_in_canvas_pixels() {
        let mut s = Screen::default();
        capture(&mut s, 640, 512, false, doc);
        let copy = CopyRect { src_x: 0, src_y: 96, dst_x: 0, dst_y: 0, w: 640, h: 384 };
        let mut tiles = vec![false; s.cols * s.rows];
        tiles[7 * s.cols..].fill(true);
        let u16s = |m: &[u8], from: usize, n: usize| (0..n).map(|i| u16::from_le_bytes([m[from + 2 * i], m[from + 2 * i + 1]])).collect::<Vec<_>>();
        for (scale, canvas, rect) in [(1, [0, 96, 0, 0, 640, 384], [0, 448, 640, 64]), (2, [0, 48, 0, 0, 320, 192], [0, 224, 320, 32])] {
            let msg = frame_message(&s, &tiles, scale, 70, FLAG_REFINE, 5, Some(copy)).msg;
            assert_eq!(msg[16], FLAG_REFINE | FLAG_COPY);
            assert_eq!(u16s(&msg, 9, 1), [1], "one image rectangle");
            assert_eq!(u16s(&msg, HEADER, 1), [1], "one copy");
            assert_eq!(u16s(&msg, HEADER + 2, 6), canvas);
            let at = HEADER + 14;
            assert_eq!(u16s(&msg, at, 4), rect, "the rectangles follow");
            let len = u32::from_le_bytes(msg[at + 8..at + 12].try_into().unwrap()) as usize;
            assert_eq!(&msg[at + 12..at + 14], &[0xFF, 0xD8]);
            assert_eq!(msg.len(), at + 12 + len);
        }
        // A copy and nothing else.
        let msg = frame_message(&s, &vec![false; s.cols * s.rows], 1, 70, 0, 6, Some(copy)).msg;
        assert_eq!((msg[16], u16s(&msg, 9, 1)[0], msg.len()), (FLAG_COPY, 0, HEADER + 14));
        // Without one, nothing changes.
        let msg = frame_message(&s, &tiles, 1, 70, 0, 7, None).msg;
        assert_eq!(msg[16] & FLAG_COPY, 0);
        assert_eq!(u16s(&msg, HEADER, 4), [0, 448, 640, 64]);

        // At half resolution a copy must land on whole canvas pixels.
        assert!(copy.fits(2, 640, 512));
        assert!(!CopyRect { src_y: 95, h: 385, ..copy }.fits(2, 640, 512), "an odd distance");
        assert!(CopyRect { src_y: 95, h: 385, ..copy }.fits(1, 640, 512));
        // An odd right edge is fine when both ends are on it...
        let edge = CopyRect { src_x: 0, src_y: 64, dst_x: 0, dst_y: 0, w: 641, h: 64 };
        assert!(edge.fits(2, 641, 128));
        let msg = frame_message(&s, &vec![false; s.cols * s.rows], 2, 70, 0, 8, Some(edge)).msg;
        assert_eq!(u16s(&msg, HEADER + 2, 6), [0, 32, 0, 0, 321, 32]);
        // ...but not when moved sideways.
        assert!(!CopyRect { src_x: 2, w: 639, ..edge }.fits(2, 641, 128));
    }

    fn copy_session(t0: Instant, scale: usize, lossless: bool) -> Session {
        let view = View {
            mon: 0, quality: Quality::Med, scale, auto_scale: false, fps: 0, soft: false, lossless, copy: true, stat: true,
            strip: false, pal: false, cache: false, webp: false,
        };
        Session::new(1, Arc::new(|_| {}), view, true, t0)
    }

    /// Capture into `s` and tell `sessions`, as `Engine::capture` does.
    fn capture_for(s: &mut Screen, sessions: &mut [&mut Session], paint: impl Fn(usize, usize) -> [u8; 3]) {
        let prev = s.generation;
        let (w, h) = (s.width, s.height);
        capture(s, w, h, true, paint);
        if s.changed.contains(&true) {
            for session in sessions.iter_mut().filter(|session| session.dims == (w, h)) {
                session.note_capture(s, prev);
            }
        }
    }

    #[test]
    fn copies_go_only_to_clients_in_step_and_fall_back_to_tiles() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let (w, h) = (640, 512);
        let mut s = Screen::default();
        capture(&mut s, w, h, true, doc);
        let mut copying = copy_session(t0, 1, true);
        let mut plain = copy_session(t0, 1, true);
        plain.view.copy = false;
        let mut half = copy_session(t0, 2, true);
        for session in [&mut copying, &mut plain, &mut half] {
            assert_eq!(session.next_frame(&s, at(0)).unwrap().pass, Pass::Fresh);
            assert_eq!(session.canvas_gen, Some(s.generation));
        }
        let shown = s.buf.clone();

        // An odd distance: ready for full-res immediately, held for composition at half-res.
        capture_for(&mut s, &mut [&mut copying, &mut plain, &mut half], |x, y| doc(x, y + 95));
        assert!(s.scroll.is_some());
        assert!(copying.pending_copy.as_ref().is_some_and(|p| p.ready_for_scale));
        assert!(plain.pending_copy.is_none());
        assert!(half.pending_copy.as_ref().is_some_and(|p| !p.ready_for_scale));
        assert_eq!(plain.tiles.dirty, s.changed);
        assert_eq!(half.tiles.dirty, s.changed);
        assert_eq!(copying.tiles.dirty, s.scroll.as_ref().unwrap().residual);
        let first = s.changed.clone();

        // A second scroll before the copy went out: composes into one direct shift (-135 px)
        // for full-res instead of dropping! At half-res (-95 + -40 = -135, still odd) it stays unready.
        capture_for(&mut s, &mut [&mut copying, &mut plain, &mut half], |x, y| doc(x, y + 95 + 40));
        assert!(s.scroll.is_some());
        let composed = copying.pending_copy.as_ref().expect("consecutive scrolls compose");
        assert!(composed.ready_for_scale);
        assert_eq!(composed.copies[0].dy, -135);
        // Replay composed copy + residual from `shown` and verify pixel-exactness!
        let composed_sc = ScreenScroll { copies: composed.copies.clone(), residual: copying.tiles.dirty.clone() };
        assert!(same_rgb(&replay(&shown, &s, &composed_sc), &s.buf));
        let built = copying.next_frame(&s, at(10)).unwrap();
        assert_eq!((built.pass, built.frame.msg[16] & FLAG_COPY), (Pass::Moving, FLAG_COPY));
        assert_eq!(copying.canvas_gen, Some(s.generation));
        // Plain and half (still odd total) go out as tiles without FLAG_COPY.
        for session in [&mut plain, &mut half] {
            let built = session.next_frame(&s, at(10)).unwrap();
            assert_eq!(built.frame.msg[16] & FLAG_COPY, 0, "never to a client that cannot do it");
        }
        assert!(first.iter().any(|&f| f));

        // In step again: the next scroll goes as a copy, even at half size.
        capture_for(&mut s, &mut [&mut copying, &mut plain, &mut half], |x, y| doc(x, y + 95 + 40 + 64));
        assert!(copying.pending_copy.is_some() && half.pending_copy.is_some());
        // While its frame waits for the frame rate, nothing else goes first.
        copying.view.fps = 10;
        copying.last_moving = Some(at(15));
        copying.tiles.lossy.fill(true);
        assert!(copying.next_frame(&s, at(20)).is_none(), "no refine may change the canvas under a pending copy");
        let built = copying.next_frame(&s, at(200)).unwrap();
        assert_eq!(built.pass, Pass::Moving);
        let msg = &built.frame.msg;
        assert_eq!(msg[16] & FLAG_COPY, FLAG_COPY);
        assert_eq!(u16::from_le_bytes([msg[HEADER], msg[HEADER + 1]]), 1);
        assert!(copying.pending_copy.is_none());
        assert_eq!(copying.canvas_gen, Some(s.generation));
        let msg = half.next_frame(&s, at(200)).unwrap().frame.msg;
        let canvas: Vec<u16> = (0..6).map(|i| u16::from_le_bytes([msg[HEADER + 2 + 2 * i], msg[HEADER + 3 + 2 * i]])).collect();
        assert_eq!(canvas, [0, 32, 0, 0, 320, 224]);

        // A client behind (tiles still to send) gets tiles, not a copy.
        plain.view.copy = true;
        plain.tiles.dirty[0] = true;
        capture_for(&mut s, &mut [&mut plain], |x, y| doc(x, y + 95 + 40 + 64 + 64));
        assert!(s.scroll.is_some() && plain.pending_copy.is_none());

        // A scroll that reveals nothing new (here a fixed footer stays as
        // it was) still goes out: the copy alone.
        let mut t = Screen::default();
        capture(&mut t, w, h, true, doc);
        let mut only = copy_session(t0, 1, true);
        only.next_frame(&t, at(0)).unwrap();
        capture_for(&mut t, &mut [&mut only], |x, y| if y < 448 { doc(x, y + 64) } else { doc(x, y) });
        let sc = t.scroll.as_ref().expect("scrolled");
        assert!(!sc.residual.contains(&true));
        assert!(only.pending_copy.is_some() && !only.tiles.dirty.contains(&true));
        assert!(only.has_motion());
        let built = only.next_frame(&t, at(10)).unwrap();
        assert_eq!((built.pass, built.dirty_count), (Pass::Moving, 0));
        let msg = &built.frame.msg;
        assert_eq!((msg[16] & FLAG_COPY, u16::from_le_bytes([msg[9], msg[10]]), msg.len()), (FLAG_COPY, 0, HEADER + 14));
        assert!(!only.has_motion());
    }

    #[test]
    fn copied_blurry_tiles_stay_blurry_and_are_sharpened_once_still() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let (w, h) = (640, 512);
        let mut s = Screen::default();
        capture(&mut s, w, h, true, doc);
        let mut session = copy_session(t0, 1, false);
        session.next_frame(&s, at(0)).unwrap();
        let cols = s.cols;

        // Tile row 2 changes and goes out blurry.
        let edited = |x: usize, y: usize| if (128..192).contains(&y) { doc(x + 3, y) } else { doc(x, y) };
        capture_for(&mut s, &mut [&mut session], edited);
        assert!(s.scroll.is_none());
        assert_eq!(session.next_frame(&s, at(10)).unwrap().pass, Pass::Moving);
        assert!(session.tiles.lossy[2 * cols..3 * cols].iter().all(|&l| l));
        session.acked = session.seq;

        // Then the page scrolls up a tile row: row 2's blurry pixels are now
        // row 1, which stays blurry and waits until scrolling stops to sharpen.
        capture_for(&mut s, &mut [&mut session], |x, y| edited(x, y + 64));
        let sc = s.scroll.as_ref().expect("scrolled");
        assert_eq!(sc.copies[0].dy, -64);
        assert_eq!(rows_of(&sc.residual, cols), [7]);
        let built = session.next_frame(&s, at(50)).unwrap();
        assert_eq!((built.pass, built.dirty_count), (Pass::Moving, cols));
        let lossy_rows = rows_of(&session.tiles.lossy, cols);
        assert_eq!(lossy_rows, [1, 7], "row 1 came from blurry row 2; row 7 was just sent");
        assert!(session.tiles.changed_at[cols..2 * cols].iter().all(|&t| t == at(50)));
        assert!(session.tiles.changed_at[7 * cols..].iter().all(|&t| t == at(50)));
        session.acked = session.seq;

        // Still within REFINE_AFTER of the scroll: nothing sharpens mid-scroll.
        assert!(session.next_frame(&s, at(90)).is_none());
        // Once still, both rows sharpen together.
        let built = session.next_frame(&s, at(110)).unwrap();
        assert_eq!((built.pass, built.dirty_count), (Pass::Refine, cols * 2));
        assert!(!session.tiles.lossy.contains(&true));
    }

    /// A modelled link: one bottleneck at `bw` bytes/s, `rtt` round trip,
    /// and a client that draws a frame in 2 ms.
    struct SimLink {
        bw: f64,
        rtt: Duration,
        busy_until: Option<Instant>,
        /// (seq, drawn at, ack back at), in order.
        frames: std::collections::VecDeque<(u32, Instant, Instant)>,
    }

    impl SimLink {
        fn send(&mut self, seq: u32, at: Instant, bytes: usize) -> Instant {
            let start = self.busy_until.map_or(at, |b| b.max(at));
            let end = start + Duration::from_secs_f64(bytes as f64 / self.bw);
            self.busy_until = Some(end);
            let drawn = end + self.rtt / 2 + Duration::from_millis(2);
            self.frames.push_back((seq, drawn, drawn + self.rtt / 2));
            drawn
        }
    }

    /// What one simulated scroll did.
    #[derive(Default, Clone, Copy)]
    struct SimRun {
        /// Ms after the stop until the last moving frame is drawn.
        motion_ms: u64,
        /// Ms after the stop until everything is sharp.
        sharp_ms: u64,
        /// Sharp bytes of the pane.
        pane_bytes: usize,
        /// Moving frames drawn a second while scrolling, after the first 0.3 s.
        fps: f64,
        /// Of those, how many at full, half and quarter size.
        sizes: [u32; 3],
        /// Mean ms from a change on screen to its moving frame drawn.
        lag_ms: u64,
    }

    /// Scroll a pane from 1 s until `stop` ms, and see how it went.
    fn sim_scroll_stop(quality: Quality, soft: bool, sharp_secs: f64, rtt_ms: u64, stop: u64) -> SimRun {
        let (w, h) = (1920, 1080);
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        // Text-like: lines of glyph cells, the pane at x 400..1500 scrolls.
        let text = |x: usize, y: usize, seed: u64| -> [u8; 3] {
            let (line, row) = (y / 20, y % 20);
            if !(4..15).contains(&row) || x % 9 == 8 || (x / 9 + line * 7) % 11 == 0 {
                return [250, 248, 245];
            }
            page(seed + (x / 9 * 131 + line) as u64, x % 9, row)
        };
        // A text cursor blinks on at 0.6 s: a small frame, as a session has
        // plenty of, that shows the round trip.
        let paint = |off: usize, cursor: bool| {
            move |x: usize, y: usize| {
                if (400..1500).contains(&x) {
                    text(x, y + off, 0)
                } else if cursor && (100..102).contains(&x) && (100..116).contains(&y) {
                    [0; 3]
                } else {
                    text(x, y, 1)
                }
            }
        };
        let mut screen = Screen::default();
        capture(&mut screen, w, h, true, paint(0, false));
        let view = View {
            mon: 0, quality, scale: 1, auto_scale: true, fps: 60, soft, lossless: true, copy: true, stat: false,
            strip: false, pal: false, cache: false, webp: false,
        };
        let mut s = Session::new(1, Arc::new(|_| {}), view, true, t0);
        // The pane's size sharp sets the link: `sharp_secs` to send it all.
        let mut sharp = s.next_frame(&screen, t0).unwrap();
        let preview = if sharp.factor > view.scale {
            let (seq, bytes) = (s.seq, sharp.frame.msg.len());
            s.record_sent(seq, t0, bytes, sharp.pass);
            sharp = s.next_frame(&screen, t0).unwrap();
            Some((seq, bytes))
        } else {
            None
        };
        let pane = 1100.0 / 1920.0;
        let pane_bytes = (sharp.frame.msg.len() as f64 * pane) as usize;
        let mut link = SimLink { bw: pane_bytes as f64 / sharp_secs, rtt: Duration::from_millis(rtt_ms), busy_until: None, frames: Default::default() };
        if let Some((seq, bytes)) = preview {
            link.send(seq, t0, bytes);
        }
        s.last_send = t0;
        s.record_sent(s.seq, t0, sharp.frame.msg.len(), sharp.pass);
        s.note_tile_bytes(sharp.frame.msg.len(), sharp.frame.drawn.iter().filter(|&&d| d).count());
        link.send(s.seq, t0, sharp.frame.msg.len());

        let start = 1000;
        let speed = 1.2; // px per ms
        // The screen changes once a refresh (60 Hz); a capture with room
        // takes the latest refresh, as the engine does before any send.
        let refresh = |ms: u64| ms * 3 / 50;
        let offset = |ms: u64| ((ms.clamp(start, stop) - start) as f64 * speed) as usize;
        let (mut captured, mut shown) = (refresh(start), 0);
        let (mut last_moving_drawn, mut last_drawn) = (t0, t0);
        let mut sharp_at = None;
        let (mut sizes, mut lag, mut lags) = ([0u32; 3], Duration::ZERO, 0u32);
        let steady = at(start + 300)..at(stop);
        for ms in 0..6000u64 {
            let now = at(ms);
            while link.frames.front().is_some_and(|&(_, _, ack)| ack <= now) {
                let (seq, _, ack) = link.frames.pop_front().unwrap();
                s.ack(seq, ack);
            }
            if ms == 600 {
                capture_for(&mut screen, &mut [&mut s], paint(0, true));
            }
            // (Once still, captures find nothing new: skipped.)
            if ms >= start && refresh(ms) > captured && offset(ms) != shown && s.can_capture(now) {
                (captured, shown) = (refresh(ms), offset(ms));
                capture_for(&mut screen, &mut [&mut s], paint(shown, true));
            }
            // As `Engine::flush`: a refine, then whatever moved meanwhile.
            for _ in 0..2 {
                if let Some(ready) = s.send_ready_at(now) {
                    if ready > now {
                        break;
                    }
                    s.stalled(now);
                }
                let Some(Built { frame, pass, dirty_count, total, since, factor }) = s.next_frame(&screen, now) else { break };
                let bytes = frame.msg.len();
                let sharp_tiles = if pass == Pass::Moving { 0 } else { frame.drawn.iter().filter(|&&d| d).count() };
                s.last_send = now;
                s.record_sent(s.seq, now, bytes, pass);
                s.note_tile_bytes(bytes, sharp_tiles);
                if pass == Pass::Moving {
                    s.note_motion_bytes(factor, bytes, dirty_count);
                    s.note_moving(now, since);
                    if dirty_count * 2 > total {
                        s.last_large_motion = Some(now);
                    }
                }
                let drawn = link.send(s.seq, now, bytes);
                last_drawn = drawn;
                if pass == Pass::Moving {
                    last_moving_drawn = drawn;
                    if steady.contains(&drawn) {
                        sizes[(factor.trailing_zeros() as usize).min(2)] += 1;
                        lag += drawn - since.unwrap_or(now);
                        lags += 1;
                    }
                }
                if pass != Pass::Refine || !s.tiles.dirty.contains(&true) {
                    break;
                }
            }
            if shown == offset(stop) && sharp_at.is_none() && !s.tiles.lossy.contains(&true) && !s.tiles.dirty.contains(&true) {
                sharp_at = Some(last_drawn);
            }
        }
        let after = |t: Instant| t.saturating_duration_since(at(stop)).as_millis() as u64;
        SimRun {
            motion_ms: after(last_moving_drawn),
            sharp_ms: sharp_at.map_or(u64::MAX, after),
            pane_bytes,
            fps: sizes.iter().sum::<u32>() as f64 / (steady.end - steady.start).as_secs_f64(),
            sizes,
            lag_ms: (lag / lags.max(1)).as_millis() as u64,
        }
    }

    /// How soon text is sharp again after a scroll stops, on links like a
    /// recorded one. Run with `cargo test --release -- --ignored --nocapture snap_back`.
    #[test]
    #[ignore]
    fn snap_back() {
        // The recorded link sent a 140 KB pane in about 0.28 s (500 KB/s).
        // Each case stops at 8 moments, so how a stop falls between frames
        // averages out.
        for (link, sharp_secs, rtt) in [
            ("slow, 200 KB/s", 0.7, 60),
            ("relayed, 500 KB/s", 0.28, 30),
            ("far, 2 MB/s", 0.07, 150),
            ("direct, 1.4 MB/s", 0.1, 30),
            ("LAN", 0.005, 2),
        ] {
            for (quality, soft) in [(Quality::Med, false), (Quality::Lowest, true)] {
                let runs: Vec<_> = (0..8).map(|k| sim_scroll_stop(quality, soft, sharp_secs, rtt, 1900 + k * 37)).collect();
                let mean = |f: fn(&SimRun) -> u64| runs.iter().map(f).sum::<u64>() / runs.len() as u64;
                let max = |f: fn(&SimRun) -> u64| runs.iter().map(f).max().unwrap();
                let fps = runs.iter().map(|r| r.fps).sum::<f64>() / runs.len() as f64;
                let sizes = runs.iter().fold([0; 3], |a, r| [a[0] + r.sizes[0], a[1] + r.sizes[1], a[2] + r.sizes[2]]);
                println!(
                    "{link:18} {:6} soft {soft:5}: scroll {fps:4.1} fps (full/half/quarter {sizes:?}), lag {} ms; \
                     last motion +{} ms (max {}), sharp +{} ms (max {}), pane {} KB sharp",
                    quality.name(), mean(|r| r.lag_ms), mean(|r| r.motion_ms), max(|r| r.motion_ms), mean(|r| r.sharp_ms), max(|r| r.sharp_ms), runs[0].pane_bytes / 1000
                );
            }
        }
    }

    /// What looking for scrolls costs per capture at 1080p, and what a copy
    /// saves. Run with `cargo test --release -- --ignored --nocapture scroll_costs`.
    #[test]
    #[ignore]
    fn scroll_costs() {
        let (w, h) = (1920, 1080);
        let picture = |paint: &dyn Fn(usize, usize) -> [u8; 3]| {
            let mut data = Vec::with_capacity(w * h * 4);
            for y in 0..h {
                for x in 0..w {
                    let [b, g, r] = paint(x, y);
                    data.extend_from_slice(&[b, g, r, 255]);
                }
            }
            data
        };
        let base = picture(&doc);
        let typed = picture(&|x, y| if (300..310).contains(&x) && (500..520).contains(&y) { [0; 3] } else { doc(x, y) });
        let video = picture(&|x, y| if (200..1500).contains(&x) && (100..900).contains(&y) { noise(x, y) } else { doc(x, y) });
        let flicker = picture(&|x, y| if (200..1500).contains(&x) && (100..900).contains(&y) { page(7, x, y) } else { doc(x, y) });
        let scrolled = picture(&|x, y| doc(x, y + 120));
        let time = |next: &[u8], detect: bool| {
            let runs = 50;
            let mut total = Duration::ZERO;
            let mut found = false;
            for _ in 0..runs {
                let mut s = Screen::default();
                s.update(Pixels::bgra(w, h, w * 4, &base), false);
                let t = Instant::now();
                s.update(Pixels::bgra(w, h, w * 4, next), detect);
                total += t.elapsed();
                found = s.scroll.is_some();
            }
            (total.as_secs_f64() * 1e6 / runs as f64, found)
        };
        for (name, next) in [("typing", &typed), ("video", &video), ("2-tone", &flicker), ("scroll", &scrolled)] {
            let mut s = Screen::default();
            s.update(Pixels::bgra(w, h, w * 4, &base), false);
            let px = Pixels::bgra(w, h, w * 4, next);
            let t = Instant::now();
            for _ in 0..200 {
                let _ = std::hint::black_box(s.find_scroll(&px));
            }
            println!("{name:<7} finding alone {:>7.1} µs", t.elapsed().as_secs_f64() * 1e6 / 200.0);
            let (off, _) = time(next, false);
            let (on, found) = time(next, true);
            println!("{name:<7} update {off:>7.0} µs, looking for scrolls {on:>7.0} µs (+{:.0}), scroll found: {found}", on - off);
        }
        let mut s = Screen::default();
        s.update(Pixels::bgra(w, h, w * 4, &base), false);
        s.update(Pixels::bgra(w, h, w * 4, &scrolled), true);
        let sc = s.scroll.as_ref().unwrap();
        let tiles = |v: &[bool]| v.iter().filter(|&&t| t).count();
        let without = frame_message(&s, &s.changed, 1, 70, 0, 1, None).msg.len();
        let with = frame_message(&s, &sc.residual, 1, 70, 0, 1, Some(sc.copies[0].copy)).msg.len();
        println!("scroll frame: {} tiles, {} KB; as a copy: {} tiles, {} KB", tiles(&s.changed), without / 1024, tiles(&sc.residual), with / 1024);
    }

    #[test]
    fn text_and_flat_ui_look_flat_and_photos_do_not() {
        let flat = |s: &Screen| (0..s.cols * s.rows).map(|t| looks_flat(s, t)).collect::<Vec<_>>();
        // Fine vertical stripes: every pixel repeats the one above.
        assert_eq!(flat(&painted(64, 64, |x, _| [x as u8 % 2 * 255; 3])), vec![true]);
        // Noise, in a full tile and in a partial one at the screen's edge.
        assert_eq!(flat(&painted(100, 64, noise)), vec![false, false]);
        // ClearType-like: 513 colours, all on a few lines, background elsewhere.
        assert_eq!(flat(&painted(64, 64, |x, y| if y % 16 < 2 { [x as u8, y as u8, 0] } else { [255; 3] })), vec![true]);
        // A dark gradient dithered with four levels of noise: few colours, but no text.
        assert_eq!(flat(&painted(64, 64, |x, y| [20, 10, 40 + (noise(x, y)[0] % 4)])), vec![false]);
    }

    #[test]
    fn pace_slot_holds_cadence_without_drift_or_catchup_bursts() {
        let t0 = Instant::now();
        let at = |us: u64| t0 + Duration::from_micros(us);
        let iv = Duration::from_micros(16_667);

        // First frame anchors at capture time.
        let mut last = pace_slot(None, iv, at(0), at(0));
        assert_eq!(last, at(0));

        // Small OS wakeup overshoots (+1 ms each frame) do not accumulate drift.
        last = pace_slot(Some(last), iv, at(17_667), at(17_667));
        assert_eq!(last, at(16_667));
        last = pace_slot(Some(last), iv, at(34_334), at(34_334));
        assert_eq!(last, at(33_334));

        // After idle or a long stall (>= 1 interval late), reset without bursting.
        let stalled = pace_slot(Some(last), iv, at(500_000), at(500_000));
        assert_eq!(stalled, at(500_000));

        // An early wake before the slot never pushes the anchor into the future.
        let early = pace_slot(Some(at(500_000)), iv, at(508_000), at(508_000));
        assert_eq!(early, at(508_000));
    }

    #[test]
    fn moving_cadence_stays_aligned_with_capture_start_and_honours_lower_fps() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let iv = Duration::from_secs_f64(1.0 / 60.0);

        // 60 fps session: frame 1 captures at t=0, diff ends at t=4 ms.
        let mut s = session(Quality::Lowest, true, t0);
        let mut last_cap = pace_slot(None, iv, at(0), at(0));
        s.note_moving(at(4), Some(at(0)));
        assert_eq!(s.moving_ready_at(), Some(last_cap + iv));

        // Frame 2 captures right on schedule (t=17 ms) and diffs faster (1 ms -> t=18 ms).
        // Previously last_moving=t+4 made moving_ready_at=20.67 ms > 18 ms and dropped it!
        let cap2 = last_cap + iv;
        last_cap = pace_slot(Some(last_cap), iv, cap2, cap2);
        let flush2 = cap2 + Duration::from_millis(1);
        assert!(s.moving_ready_at().is_none_or(|ready| ready <= flush2));
        s.note_moving(flush2, Some(cap2));
        assert_eq!(s.moving_ready_at(), Some(last_cap + iv));

        // Slower 30 fps session flushing a backlog from 17 ms ago at t=34 ms
        // advances to its 33.3 ms slot rather than backdating to t=17 ms.
        let mut slow = session(Quality::Lowest, true, t0);
        slow.view.fps = 30;
        let iv30 = Duration::from_secs_f64(1.0 / 30.0);
        slow.note_moving(at(3), Some(at(0)));
        slow.note_moving(at(34), Some(at(17)));
        assert_eq!(slow.last_moving, Some(t0 + iv30));
        assert!(slow.moving_ready_at().unwrap() > at(65));

        // A very stale backlog (> 1 interval old) resets to `now`, never allowing
        // an immediate second moving frame.
        slow.note_moving(at(200), Some(at(17)));
        assert_eq!(slow.last_moving, Some(at(200)));
    }

    #[cfg(windows)]
    #[test]
    fn windows_high_res_timer_avoids_15ms_sleep_quantum() {
        platform::init();
        let _guard = platform::HighResTimer::new();
        let (_tx, rx) = std::sync::mpsc::channel::<()>();
        // Warm up once, then check median of short waits stays well under 15 ms.
        let _ = rx.recv_timeout(Duration::from_millis(1));
        let mut samples = [Duration::ZERO; 5];
        for s in &mut samples {
            let start = Instant::now();
            let _ = rx.recv_timeout(Duration::from_millis(2));
            *s = start.elapsed();
        }
        samples.sort();
        assert!(samples[2] < Duration::from_millis(10), "median 2 ms wait took {:?}", samples[2]);
    }

    #[test]
    fn motion_takes_the_size_the_link_carries() {
        let t0 = Instant::now();
        let (total, pane) = (30 * 17, 300);
        let mut s = session(Quality::Med, false, t0);
        s.view.auto_scale = true;
        let factor = |s: &Session| {
            let (_, flags) = s.frame_params(Pass::Moving, pane, total);
            s.encode_factor(Pass::Moving, flags, pane)
        };
        // Until the link and the frames are measured: full size.
        assert_eq!(factor(&s), 1);
        s.bw_bps = Some(500_000.0);
        assert_eq!(factor(&s), 1);
        // Before any motion, sharp frames tell: 300 B a tile, 90 KB here.
        s.tile_bytes = Some(300.0);
        assert_eq!(s.fit_halvings(pane), 2);
        s.tile_bytes = None;
        // 45 KB at full size: 11 a second at 500 KB/s. Half size, guessed
        // at 15 KB, makes 33.
        s.note_motion_bytes(1, 45_000, pane);
        assert_eq!(s.fit_halvings(pane), 1);
        assert_eq!(factor(&s), 2);
        // Measured at 25 KB, half size makes only 20: quarter.
        s.note_motion_bytes(2, 25_000, pane);
        s.motion_bytes[1] = Some(25_000.0 / pane as f64);
        assert_eq!(factor(&s), 4);
        // Small updates keep their size.
        let (_, flags) = s.frame_params(Pass::Moving, 4, total);
        assert_eq!(s.encode_factor(Pass::Moving, flags, 4), 1);
        // Explicit resolution goes no smaller than half.
        s.view.auto_scale = false;
        assert_eq!(factor(&s), 2);
        s.view.auto_scale = true;
        // A faster link carries full size at 30 a second.
        s.bw_bps = Some(2_000_000.0);
        assert_eq!(factor(&s), 1);
        // A frame too small to tell bytes per tile is not counted.
        s.note_motion_bytes(1, 45_000, MOTION_SAMPLE_TILES - 1);
        assert_eq!(s.motion_bytes[0], Some(150.0));
    }

    #[test]
    fn severe_congestion_drops_moving_frames_to_quarter_res_only_in_auto_mode() {
        let t0 = Instant::now();
        let total = 30 * 17;
        let large = 300;
        let mut s = session(Quality::Lowest, true, t0);
        // Explicit Full (auto_scale = false) holds half-res (factor 2) and q30
        // even under congestion so users choosing Full keep sharpness.
        for backoff in 0..=2 {
            s.quality_backoff = backoff;
            let (q, flags) = s.frame_params(Pass::Moving, large, total);
            assert_eq!((q, flags, s.encode_factor(Pass::Moving, flags, large)), (30, FLAG_SOFT, 2), "explicit Full backoff {backoff}");
        }

        // Auto resolution (auto_scale = true): healthy stays at half-res (factor 2).
        s.view.auto_scale = true;
        s.quality_backoff = 0;
        let (q, flags) = s.frame_params(Pass::Moving, large, total);
        assert_eq!((q, flags, s.encode_factor(Pass::Moving, flags, large)), (30, FLAG_SOFT, 2));

        // Step 1 on Auto + Lowest + soft drops to quarter resolution (factor 4),
        // keeping the full-res canvas and refining back to full when still.
        s.quality_backoff = 1;
        let (q, flags) = s.frame_params(Pass::Moving, large, total);
        assert_eq!((q, flags, s.encode_factor(Pass::Moving, flags, large)), (30, FLAG_SOFT, 4));
        // Tiny updates (typing) still stay sharp (factor 1).
        let (q_small, flags_small) = s.frame_params(Pass::Moving, 4, total);
        assert_eq!((q_small, flags_small, s.encode_factor(Pass::Moving, flags_small, 4)), (30, FLAG_LOSSLESS, 1));
        // Step 2 on Auto + Lowest + soft drops JPEG quality to 20 at quarter resolution.
        s.quality_backoff = 2;
        let (q, flags) = s.frame_params(Pass::Moving, large, total);
        assert_eq!((q, flags, s.encode_factor(Pass::Moving, flags, large)), (20, FLAG_SOFT, 4));

        // Verify the encoded JPEG is quarter-sized while the destination rect stays full canvas.
        let sc = screen(128, 128);
        let msg = frame_message_with_factor(&sc, &sc.changed, 1, 4, 30, FLAG_SOFT, 1, &[], &mut FrameOpts::default()).msg;
        assert_eq!(u16::from_le_bytes([msg[5], msg[6]]), 128, "canvas width stays full");
        assert_eq!(u16::from_le_bytes([msg[HEADER + 4], msg[HEADER + 5]]), 128, "dest rect stays full");
        assert_eq!(jpeg_size(&msg[HEADER + 12..]), (32, 32), "JPEG is quarter-sized");
    }

    #[test]
    fn sustained_moderate_queueing_backs_off_and_flapping_lengthens_recovery_hold() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let big = 40 * 1024;
        let mut s = session(Quality::Lowest, true, t0);
        // 10 ms baseline RTT, on a link where 40 KB take 100 ms: 40 of them
        // (`MOVING_WIRE`) are their own.
        round_trip(&mut s, at(0), 10, 2000, Pass::Moving);
        s.bw_bps = Some(400_000.0);

        // 3 frames with 70 ms excess (inside 50..100 ms band) do not back off yet;
        // the 4th consecutive queued frame steps moving quality down proactively.
        for n in 1..=3 {
            round_trip(&mut s, at(n * 100), 120, big, Pass::Moving);
            assert_eq!(s.quality_backoff, 0, "frame {n}");
        }
        round_trip(&mut s, at(400), 120, big, Pass::Moving);
        assert_eq!(s.quality_backoff, 1);
        assert_eq!(s.recover_hold, BACKOFF_RECOVER);

        // Clean for 1.5 s: recovers to 0.
        round_trip(&mut s, at(600), 15, big, Pass::Moving);
        round_trip(&mut s, at(2200), 15, big, Pass::Moving);
        assert_eq!(s.quality_backoff, 0);

        // Immediately hitting congestion again within BACKOFF_FLAP_WINDOW doubles recover_hold.
        round_trip(&mut s, at(2500), 340, big, Pass::Moving);
        assert_eq!(s.quality_backoff, 1);
        assert_eq!(s.recover_hold, BACKOFF_RECOVER * 2);

        // 1.5 s clean is no longer enough to step back up; 3 s is.
        round_trip(&mut s, at(3000), 15, big, Pass::Moving);
        round_trip(&mut s, at(4600), 15, big, Pass::Moving);
        assert_eq!(s.quality_backoff, 1, "still holding to prevent sawtooth flapping");
        round_trip(&mut s, at(6100), 15, big, Pass::Moving);
        assert_eq!(s.quality_backoff, 0);

        // Sustained healthy operation resets recover_hold back to BACKOFF_RECOVER.
        round_trip(&mut s, at(6200), 15, big, Pass::Moving);
        round_trip(&mut s, at(17_000), 15, big, Pass::Moving);
        assert_eq!(s.recover_hold, BACKOFF_RECOVER);
    }

    #[test]
    fn the_probe_says_why_no_scroll_was_found() {
        let (w, h) = (640, 512);
        let probe = |b: &dyn Fn(usize, usize) -> [u8; 3], detect: bool| {
            let mut s = Screen::default();
            capture(&mut s, w, h, detect, doc);
            capture(&mut s, w, h, detect, b);
            s.probe
        };
        assert_eq!(probe(&|x, y| doc(x, y + 64), true), Probe::Found);
        // A different page: a large block changed, but nothing moved.
        assert_eq!(probe(&|x, y| page(1, x, y), true), Probe::NoMatch);
        // Typing is too little to look at, and nothing is looked for unless asked.
        assert_eq!(probe(&|x, y| if x < 64 && y < 64 { [0; 3] } else { doc(x, y) }, true), Probe::None);
        assert_eq!(probe(&|x, y| doc(x, y + 64), false), Probe::None);
        // A small pane scrolled 70 px: found, but only two tile rows move whole.
        let pane = |off: usize| move |x: usize, y: usize| if x < 256 && y < 256 { doc(x + 1000, y + off) } else { doc(x, y) };
        let mut s = Screen::default();
        capture(&mut s, w, h, true, pane(0));
        capture(&mut s, w, h, true, pane(70));
        assert_eq!((s.probe, s.scroll.is_some()), (Probe::TooLittle, false));
    }

    #[test]
    fn stats_say_why_scrolls_went_as_tiles_and_when_motion_quality_stepped() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let (w, h) = (640, 512);
        let texts = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let mut c = copy_session(t0, 1, true);
        c.tx = {
            let texts = texts.clone();
            Arc::new(move |out| {
                if let Out::Text(t) = out {
                    texts.lock().unwrap().push(t);
                }
            })
        };
        let last_stat = || serde_json::from_str::<serde_json::Value>(texts.lock().unwrap().last().unwrap()).unwrap();
        let mut s = Screen::default();
        capture(&mut s, w, h, true, doc);
        c.next_frame(&s, at(0)).unwrap();
        // Nothing to say until something is sent or acknowledged.
        assert_eq!(c.stat_at(at(0)), None);
        // Nor ever to a client that did not ask.
        c.view.stat = false;
        c.diag.sent(Pass::Moving, 1000, false);
        assert_eq!(c.stat_at(at(0)), None);
        c.view.stat = true;
        c.diag = Diag::default();

        // A scroll followed by a non-scroll capture before a frame went out:
        // the pending copy is dropped and replaced with tiles.
        capture_for(&mut s, &mut [&mut c], |x, y| doc(x, y + 64));
        assert!(c.pending_copy.is_some());
        capture_for(&mut s, &mut [&mut c], |x, y| page(1, x, y));
        assert!(c.pending_copy.is_none());
        c.next_frame(&s, at(10)).unwrap();
        // A client with tiles still to come gets tiles too.
        c.tiles.dirty[0] = true;
        capture_for(&mut s, &mut [&mut c], |x, y| page(1, x, y + 64));
        // A new page is no scroll at all.
        c.next_frame(&s, at(20)).unwrap();
        capture_for(&mut s, &mut [&mut c], |x, y| doc(x, y));
        c.diag.sent(Pass::Moving, 1000, false);
        assert_eq!(c.stat_at(at(30)), Some(at(30)), "the first goes out at once");
        c.send_stat(at(30));
        let stat = last_stat();
        assert_eq!(stat["t"], "stat");
        assert_eq!(
            stat["scroll"],
            serde_json::json!({
                "missed": 2, "small": 0, "found": 2, "copied": 0, "dropped": 1,
                "off": 0, "superseded": 0, "behind": 0, "pending": 1, "scale": 0,
            })
        );
        assert_eq!((stat["frames"].clone(), stat["bytes"].clone()), (serde_json::json!([1, 0, 0]), serde_json::json!([1000, 0, 0])));
        assert_eq!(stat["view"]["q"], "med");

        // Then no more than once a second.
        c.diag.sent(Pass::Refine, 500, false);
        assert_eq!(c.stat_at(at(40)), Some(at(1030)));
        // But a step of motion quality goes out at once, with why.
        round_trip(&mut c, at(100), 30, 2000, Pass::Moving);
        round_trip(&mut c, at(200), 330, 14 * 1024, Pass::Moving);
        assert_eq!(c.quality_backoff, 1);
        assert_eq!(c.stat_at(at(530)), Some(at(530)));
        c.send_stat(at(530));
        let stat = last_stat();
        assert_eq!((stat["bo"].clone(), stat["why"].clone()), (serde_json::json!(1), serde_json::json!("severe")));
        assert_eq!(stat["acks"], serde_json::json!([1, 0, 0, 1]));
        assert_eq!(stat["xmax"], 300.0);
        assert_eq!(stat["rtt0"], 30.0);
        assert_eq!(c.stat_at(at(600)), None);
    }

    #[test]
    fn small_smooth_scroll_deltas_under_8px_are_detected() {
        let (w, h) = (640, 512);
        for (from, to, want_dy) in [(0usize, 3usize, -3isize), (10, 5, 5)] {
            let mut s = Screen::default();
            capture(&mut s, w, h, true, |x, y| doc(x, y + from));
            let before = s.buf.clone();
            capture(&mut s, w, h, true, |x, y| doc(x, y + to));
            let sc = s.scroll.as_ref().expect("small smooth scroll found");
            assert_eq!(sc.copies[0].dy, want_dy);
            assert!(!sc.copies[0].fuzzy);
            assert!(same_rgb(&replay(&before, &s, sc), &s.buf));
        }
    }

    #[test]
    fn fuzzy_cleartype_scroll_copies_and_marks_lossy_for_refine() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let (w, h) = (640, 512);
        let mut s = Screen::default();
        capture(&mut s, w, h, true, doc);
        let mut session = copy_session(t0, 1, true);
        session.next_frame(&s, at(0)).unwrap();
        session.acked = session.seq;

        // Scroll 64 px with +/-2 RGB subpixel/ClearType jitter on every pixel:
        // exact match fails, fuzzy fallback catches it and marks copied tiles lossy.
        capture_for(&mut s, &mut [&mut session], |x, y| {
            let [b, g, r] = doc(x, y + 64);
            [b.saturating_add(2), g.saturating_sub(1), r.saturating_add(1)]
        });
        let sc = s.scroll.as_ref().expect("fuzzy scroll found");
        assert!(sc.copies[0].fuzzy, "should use fuzzy fallback");
        assert_eq!(sc.copies[0].dy, -64);
        let built = session.next_frame(&s, at(20)).unwrap();
        assert_eq!(built.frame.msg[16] & FLAG_COPY, FLAG_COPY);
        assert!(session.tiles.lossy.iter().any(|&l| l), "fuzzy copied tiles must be marked lossy to refine exact");
        session.acked = session.seq;
        let refine = session.next_frame(&s, at(200)).unwrap();
        assert_eq!(refine.pass, Pass::Refine);
    }

    #[test]
    fn half_scale_odd_scrolls_compose_to_even_copy() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let (w, h) = (640, 512);
        let mut s = Screen::default();
        capture(&mut s, w, h, true, doc);
        let mut half = copy_session(t0, 2, true);
        half.next_frame(&s, at(0)).unwrap();
        let shown = s.buf.clone();

        // First odd scroll (-15): held unready at scale=2.
        capture_for(&mut s, &mut [&mut half], |x, y| doc(x, y + 15));
        assert!(half.pending_copy.as_ref().is_some_and(|p| !p.ready_for_scale));
        // Second odd scroll (-17) before next_frame: composes to -32 (even!) -> ready!
        capture_for(&mut s, &mut [&mut half], |x, y| doc(x, y + 32));
        let p = half.pending_copy.as_ref().expect("odd + odd composed to even");
        assert!(p.ready_for_scale);
        assert_eq!(p.copies[0].dy, -32);
        let composed_sc = ScreenScroll { copies: p.copies.clone(), residual: half.tiles.dirty.clone() };
        assert!(same_rgb(&replay(&shown, &s, &composed_sc), &s.buf));
        let built = half.next_frame(&s, at(20)).unwrap();
        assert_eq!(built.frame.msg[16] & FLAG_COPY, FLAG_COPY);
    }

    #[test]
    fn jpeg_header_stripping_primes_and_reconstructs_bit_exact() {
        let mut s = Screen::default();
        // Tall enough (640x640) to split into 3 JPEG chunks (256 + 256 + 128).
        capture(&mut s, 640, 640, false, |x, y| {
            [
                ((x * 17 + y * 31) & 255) as u8,
                ((x * 23 ^ y * 11) & 255) as u8,
                ((x * 7 + y * 53) & 255) as u8,
            ]
        });
        for &(q, full_chroma) in &[(20, false), (30, false), (45, false), (65, false), (70, false), (75, false), (85, false), (90, true), (95, true)] {
            let flags = if full_chroma { FLAG_FULL_CHROMA } else { 0 };
            let raw_frame = frame_message_with_factor(&s, &s.changed, 1, 1, q, flags, 1, &[], &mut FrameOpts::default()).msg;
            let mut primed = HashSet::new();
            let mut opts = FrameOpts { pal: false, strip: true, jpeg_primed: Some(&mut primed), ..FrameOpts::default() };
            let stripped_frame = frame_message_with_factor(&s, &s.changed, 1, 1, q, flags, 1, &[], &mut opts).msg;
            assert!(primed.contains(&(q, full_chroma)));
            assert_eq!(stripped_frame[16] & FLAG_LOSSLESS, FLAG_LOSSLESS, "format byte set when stripped rects exist");

            // Parse raw rects (format implicit 0) and stripped rects (format 0 then 2, 2).
            let raw_n = u16::from_le_bytes([raw_frame[9], raw_frame[10]]) as usize;
            let str_n = u16::from_le_bytes([stripped_frame[9], stripped_frame[10]]) as usize;
            assert_eq!(raw_n, str_n);
            assert!(raw_n >= 3);

            let mut roff = HEADER;
            let mut soff = HEADER;
            let mut head39: Option<[u8; 39]> = None;
            let mut tail584: Option<[u8; 584]> = None;
            for i in 0..raw_n {
                let rlen = u32::from_le_bytes(raw_frame[roff + 8..roff + 12].try_into().unwrap()) as usize;
                let rdata = &raw_frame[roff + 12..roff + 12 + rlen];
                roff += 12 + rlen;

                let fmt = stripped_frame[soff + 8];
                let slen = u32::from_le_bytes(stripped_frame[soff + 9..soff + 13].try_into().unwrap()) as usize;
                let sdata = &stripped_frame[soff + 13..soff + 13 + slen];
                soff += 13 + slen;

                if i == 0 {
                    assert_eq!(fmt, FMT_JPEG);
                    assert_eq!(sdata, rdata);
                    head39 = Some(sdata[..39].try_into().unwrap());
                    tail584 = Some(sdata[39..623].try_into().unwrap());
                } else {
                    assert_eq!(fmt, FMT_JPEG_STRIPPED);
                    assert_eq!(sdata.len() + 621, rdata.len(), "saves exactly 621 bytes per stripped JPEG");
                    let mut h = head39.unwrap();
                    h[25..29].copy_from_slice(&sdata[..4]);
                    let mut rebuilt = Vec::with_capacity(rdata.len());
                    rebuilt.extend_from_slice(&h);
                    rebuilt.extend_from_slice(&tail584.unwrap());
                    rebuilt.extend_from_slice(&sdata[4..]);
                    rebuilt.extend_from_slice(&[0xFF, 0xD9]);
                    assert_eq!(rebuilt, rdata, "reconstructed JPEG must be bit-for-bit identical for q={q} 444={full_chroma}");
                }
            }
        }
    }

    #[test]
    fn palette_batch_encodes_text_sharp_and_skips_refine() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let (w, h) = (512, 256);
        let mut s = Screen::default();
        // Left half: crisp 2-color text/UI (palette-eligible). Right half: noisy photo (>64 colors).
        capture(&mut s, w, h, false, |x, y| {
            if x < 256 {
                if (x + y) % 7 == 0 { [220, 225, 230] } else { [20, 24, 30] }
            } else {
                [((x * 19 + y * 37) & 255) as u8, ((x * 43 ^ y * 13) & 255) as u8, ((x * 11 + y * 59) & 255) as u8]
            }
        });
        let view = View {
            mon: 0, quality: Quality::Med, scale: 1, auto_scale: false, fps: 0, soft: false, lossless: true,
            copy: true, stat: false, strip: true, pal: true, cache: false, webp: false,
        };
        let mut sess = Session::new(1, Arc::new(|_| {}), view, true, t0);
        let fresh = sess.next_frame(&s, at(0)).unwrap();
        assert_eq!(fresh.frame.msg[16] & FLAG_LOSSLESS, FLAG_LOSSLESS);
        // Parse rects: should contain JPEG for right half and FMT_PALETTE last for left half.
        let n = u16::from_le_bytes([fresh.frame.msg[9], fresh.frame.msg[10]]) as usize;
        let mut off = HEADER;
        let mut fmts = Vec::new();
        for _ in 0..n {
            let fmt = fresh.frame.msg[off + 8];
            let len = u32::from_le_bytes(fresh.frame.msg[off + 9..off + 13].try_into().unwrap()) as usize;
            fmts.push(fmt);
            off += 13 + len;
        }
        assert_eq!(*fmts.last().unwrap(), FMT_PALETTE, "palette batch must be drawn last");
        assert!(fmts.contains(&FMT_JPEG), "photo half must go out as JPEG");

        // Now modify only the left (text) half on a Moving frame -> goes out as palette batch, exact, NO refine!
        sess.acked = sess.seq;
        capture_for(&mut s, &mut [&mut sess], |x, y| {
            if x < 256 {
                if (x + y) % 5 == 0 { [235, 235, 240] } else { [20, 24, 30] }
            } else {
                [((x * 19 + y * 37) & 255) as u8, ((x * 43 ^ y * 13) & 255) as u8, ((x * 11 + y * 59) & 255) as u8]
            }
        });
        let moving = sess.next_frame(&s, at(20)).unwrap();
        assert_eq!(moving.pass, Pass::Moving);
        assert!(sess.tiles.lossy.iter().all(|&l| !l), "palette tiles are sharp in 1 pass, no refine needed");
        sess.acked = sess.seq;
        assert!(sess.next_frame(&s, at(300)).is_none(), "no redundant refine pass after sharp palette motion");
    }

    #[test]
    fn palette_falls_back_to_vp8l_for_flat_tiles_over_16_colors() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let (w, h) = (128, 64);
        let mut s = Screen::default();
        // Tile 0: solid dark background (1 color -> FMT_PALETTE).
        // Tile 1: flat dark background with a 24-color icon strip (>16 colors, looks_flat -> lossless VP8L).
        capture(&mut s, w, h, false, |x, y| {
            if x < 64 {
                [15, 15, 15]
            } else {
                let lx = x - 64;
                if y < 24 && lx < 12 {
                    [(180 + y * 3) as u8, (60 + y * 5) as u8, (220 - y * 4) as u8]
                } else {
                    [15, 15, 15]
                }
            }
        });
        let view = View {
            mon: 0, quality: Quality::Med, scale: 1, auto_scale: false, fps: 0, soft: false, lossless: true,
            copy: true, stat: false, strip: true, pal: true, cache: false, webp: false,
        };
        let mut sess = Session::new(1, Arc::new(|_| {}), view, true, t0);
        let fresh = sess.next_frame(&s, at(0)).unwrap();
        assert_eq!(fresh.frame.exact, vec![true, true], "both palette and >16-color flat tiles must be exact");
        let n = u16::from_le_bytes([fresh.frame.msg[9], fresh.frame.msg[10]]) as usize;
        let mut off = HEADER;
        let mut fmts = Vec::new();
        for _ in 0..n {
            let fmt = fresh.frame.msg[off + 8];
            let len = u32::from_le_bytes(fresh.frame.msg[off + 9..off + 13].try_into().unwrap()) as usize;
            fmts.push(fmt);
            off += 13 + len;
        }
        assert_eq!(fmts, vec![FMT_WEBP, FMT_PALETTE], "VP8L draws first, palette batch draws last");
    }

    fn cache_session(now: Instant, offer: &[u8]) -> Session {
        let mut s = session(Quality::Med, false, now);
        s.view.cache = true;
        s.view.pal = true;
        s.activate_cache(Box::new(opfs_cache::Mirror::import(offer).unwrap()), None, now);
        s
    }

    #[test]
    fn persistent_reconnect_and_alt_tab_use_four_byte_hits_including_duplicates() {
        let now = Instant::now();
        let red = |_: usize, _: usize| [2, 8, 200];
        let mut screen = painted(192, 64, red);
        let hash = cache::hash_tile(&screen.buf, 192, 64, 3, 0);
        let offer = [hash.to_le_bytes().as_slice(), &8191u16.to_le_bytes()].concat();
        let mut s = cache_session(now, &offer);
        let fresh = s.next_frame(&screen, now).unwrap();
        assert_eq!(fresh.pass, Pass::Fresh);
        let expected = [4, 3, 0, 0, 0, 255, 31, 1, 0, 255, 31, 2, 0, 255, 31, 0, 0];
        assert_eq!(&fresh.frame.msg[HEADER..], &expected);
        assert_eq!(fresh.frame.recalled, [true; 3]);
        s.acked = s.seq;
        capture_for(&mut screen, &mut [&mut s], noise);
        let movement = s.next_frame(&screen, now + Duration::from_millis(20)).unwrap();
        assert_eq!(movement.frame.msg[16] & FLAG_CACHE, 0);
        s.acked = s.seq;
        capture_for(&mut screen, &mut [&mut s], red);
        let back = s.next_frame(&screen, now + Duration::from_millis(40)).unwrap();
        assert_eq!(back.pass, Pass::Moving);
        assert_eq!(&back.frame.msg[HEADER..], &expected);
        assert_eq!(s.tiles.lossy, [false; 3]);
    }

    #[test]
    fn persistent_puts_are_deduplicated_exact_and_never_previews_or_jpegs() {
        let now = Instant::now();
        let mut s = cache_session(now, &[]);
        let screen = painted(128, 64, |_, _| [1, 2, 3]);
        let hash = cache::hash_tile(&screen.buf, 128, 64, 2, 0);
        let msg = s.next_frame(&screen, now).unwrap().frame.msg;
        assert_eq!(&msg[HEADER..HEADER+9], &[4, 0, 0, 1, 0, 0, 0, 0, 0]);
        assert_eq!(&msg[HEADER+9..HEADER+17], &hash.to_le_bytes());
        let mut s = cache_session(now, &[]);
        let photo = painted(128, 64, noise);
        let jpeg = s.next_frame(&photo, now).unwrap().frame;
        assert!(!jpeg.exact.contains(&true));
        assert_eq!(jpeg.msg[16] & FLAG_CACHE, 0);
        let mut s = cache_session(now, &[]);
        let dense = painted(1920, 1080, doc);
        let preview = s.next_frame(&dense, now).unwrap().frame;
        assert_eq!(preview.msg[16], FLAG_SOFT);
        let hash = cache::hash_tile(&dense.buf, dense.width, dense.height, dense.cols, 0);
        assert_eq!(s.persistent.as_mut().unwrap().get(hash), None);
        let repaired = s.next_frame(&dense, now).unwrap().frame;
        assert!(repaired.exact[0]);
        assert_eq!(repaired.msg[HEADER], 4);
        assert!(s.persistent.as_mut().unwrap().get(hash).is_some());
        let mut returning = session(Quality::Med, false, now);
        returning.view.cache = true;
        returning.activate_cache(s.persistent.take().unwrap(), None, now);
        let fast = returning.next_frame(&dense, now).unwrap();
        assert_eq!((fast.pass, fast.factor), (Pass::Fresh, 1));
        assert_eq!(fast.frame.msg.len(), HEADER + 5 + 4 * dense.cols * dense.rows);
        assert_eq!(fast.frame.recalled, dense.changed);
    }

    #[test]
    fn persistent_partial_patch_does_not_seed_or_override_a_protected_edge() {
        let now = Instant::now();
        let screen = painted(128, 64, |x, _| [x as u8 / 64, 2, 3]);
        let mut s = cache_session(now, &[]);
        let mut edges = Vec::new();
        let mut cache = CacheCtx {
            cache: &mut s.tile_cache, persistent: s.persistent.as_deref_mut(), reset: false,
            allow_all_drawn: false, hits: Vec::new(), hashes: vec![None; 2],
        };
        let mut opts = FrameOpts {
            cache: Some(&mut cache), edges: Some(&mut edges),
            patch: Some((Rect { x: 0, y: 0, w: 72, h: 64 }, vec![0], &[true, true])),
            ..Default::default()
        };
        let patch = frame_message_with_factor(&screen, &[false; 2], 1, 1, 70, FLAG_REFINE, 1, &[], &mut opts);
        assert_eq!(patch.exact, [true, false]);
        assert_eq!(edges, [false, true]);
        let hash = cache::hash_tile(&screen.buf, 128, 64, 2, 1);
        assert_eq!(s.persistent.as_mut().unwrap().get(hash), None);
        s.next_frame(&screen, now).unwrap();
        assert!(s.persistent.as_mut().unwrap().get(hash).is_some());
        s.acked = s.seq;
        s.detail_edges = edges;
        s.tiles.lossy[1] = true;
        let repair = s.next_frame(&screen, now + Duration::from_secs(2)).unwrap();
        assert_eq!(repair.pass, Pass::Refine);
        assert!(repair.frame.recalled.is_empty());
        assert!(repair.frame.exact[1]);
    }

    #[test]
    fn cold_seed_is_ordered_after_the_certified_frame_and_invalidated_on_change() {
        let now = Instant::now();
        for changed in [false, true] {
            let screen = painted(128, 64, |_, _| [8, 2, 3]);
            let mut s = session(Quality::Med, false, now);
            let (tx, rx) = std::sync::mpsc::channel();
            s.tx = Arc::new(move |out| tx.send(out).unwrap());
            s.view.cache = true;
            s.cache_pending = true;
            Engine::send_frame(&mut s, &screen, &mut Stats::default(), now).unwrap();
            let Out::Binary(first) = rx.try_recv().unwrap() else { panic!() };
            assert_eq!(first[HEADER], 1, "normal 1024-slot reset");
            s.ack(s.seq, now);
            if changed { s.seq += 1; }
            s.activate_cache(Box::new(opfs_cache::Mirror::import(&[]).unwrap()), Some(&screen), now);
            if changed {
                assert!(rx.try_recv().is_err());
            } else {
                let Out::Binary(seed) = rx.try_recv().unwrap() else { panic!() };
                assert_eq!(&seed[9..11], &[0, 0], "no second encode");
                assert_eq!(&seed[HEADER..HEADER+5], &[4, 0, 0, 1, 0]);
            }
        }
    }

    #[test]
    fn persistent_full_size_and_volatile_half_size_do_not_share_pixels() {
        let now = Instant::now();
        let screen = painted(128, 64, |_, _| [1, 2, 3]);
        let mut s = cache_session(now, &[]);
        s.next_frame(&screen, now).unwrap();
        s.dims = (0, 0);
        s.view.scale = 2;
        let half = s.next_frame(&screen, now).unwrap().frame;
        assert_eq!(half.msg[HEADER], 3, "ordinary half-tile reset");
        assert!(half.recalled.is_empty());
        s.dims = (0, 0);
        s.view.scale = 1;
        let full = s.next_frame(&screen, now).unwrap().frame;
        assert_eq!(full.msg[HEADER], 4);
        assert_eq!(full.recalled, [true; 2]);
        assert_eq!(cache::CACHE_SLOTS, 1024);
    }

    #[test]
    fn persistent_wave_only_assigns_a_slot_when_the_writer_claims_it() {
        let now = Instant::now();
        let screen = painted(128, 64, |_, _| [45, 23, 89]);
        let mut s = cache_session(now, &[]);
        s.transport = Some(Arc::new(crate::screen::Transport::new(None)));
        s.dims = (128, 64);
        s.tiles.reset(2, 2, now);
        s.tiles.dirty.fill(false);
        s.tiles.lossy.fill(true);
        let key = cache::hash_tile(&screen.buf, 128, 64, 2, 0);
        let due = now + Duration::from_secs(2);
        s.repair_wave(&screen, due).unwrap();
        s.cancel_wave(due);
        assert_eq!(s.persistent.as_mut().unwrap().get(key), None);
        s.repair_wave(&screen, due).unwrap();
        let msg = s.transport.as_ref().unwrap().take().unwrap();
        assert_eq!(&msg[HEADER..HEADER+5], &[4, 0, 0, 1, 0]);
        s.commit_wave(due);
        assert_eq!(s.persistent.as_mut().unwrap().get(key), Some(0));
    }

    #[test]
    fn tile_cache_recalls_previously_seen_tiles_with_zero_rects() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let (w, h) = (256, 256);
        let mut s = Screen::default();
        let scene_a = |x: usize, y: usize| {
            let tid = (y / TILE) * 4 + (x / TILE);
            [
                ((x * 13 + y * 29 + tid * 11) & 255) as u8,
                ((x * 7 ^ y * 17 ^ (tid * 23)) & 255) as u8,
                ((x * 31 + y * 5 + tid * 41) & 255) as u8,
            ]
        };
        let scene_b = |x: usize, y: usize| {
            [((x * 3 + y * 11) & 255) as u8, ((x * 19 + y * 3) & 255) as u8, ((x * 41 ^ y * 7) & 255) as u8]
        };
        capture(&mut s, w, h, false, scene_a);
        let view = View {
            mon: 0, quality: Quality::Med, scale: 1, auto_scale: false, fps: 0, soft: false, lossless: true,
            copy: false, stat: false, strip: true, pal: true, cache: true, webp: true,
        };
        let mut sess = Session::new(1, Arc::new(|_| {}), view, true, t0);
        // Frame 0 (Fresh): resets cache and PUTs all 16 sharp tiles of scene A.
        let f0 = sess.next_frame(&s, at(0)).unwrap();
        assert_eq!(f0.frame.msg[16] & FLAG_CACHE, FLAG_CACHE);
        let hdr0 = f0.frame.msg[HEADER];
        assert_eq!(hdr0 & 1, 1, "fresh frame sets cache reset");
        let hits0 = u16::from_le_bytes([f0.frame.msg[HEADER + 1], f0.frame.msg[HEADER + 2]]);
        let puts0 = u16::from_le_bytes([f0.frame.msg[HEADER + 3], f0.frame.msg[HEADER + 4]]);
        assert_eq!(hits0, 0);
        assert_eq!(puts0, 16);

        // Switch to scene B (moving, lossy WebP -> NOT put into cache), then switch back to scene A!
        sess.acked = sess.seq;
        capture_for(&mut s, &mut [&mut sess], scene_b);
        let f1 = sess.next_frame(&s, at(20)).unwrap();
        assert_eq!(f1.pass, Pass::Moving);
        if webp_lossy::AVAILABLE {
            // Moving photo rects went out as FMT_WEBP (lossy VP8).
            assert_eq!(f1.frame.msg[16] & FLAG_LOSSLESS, FLAG_LOSSLESS);
        }

        // Now return to scene A -> 100% cache HIT, 0 rects, tiny message, sharp (no refine)!
        sess.acked = sess.seq;
        capture_for(&mut s, &mut [&mut sess], scene_a);
        let f2 = sess.next_frame(&s, at(40)).unwrap();
        assert_eq!(f2.frame.msg[16] & FLAG_CACHE, FLAG_CACHE);
        let rect_count = u16::from_le_bytes([f2.frame.msg[9], f2.frame.msg[10]]);
        let hits2 = u16::from_le_bytes([f2.frame.msg[HEADER + 1], f2.frame.msg[HEADER + 2]]);
        assert_eq!(rect_count, 0, "all tiles satisfied by tile cache");
        assert_eq!(hits2, 16);
        assert!(f2.frame.msg.len() < 100, "16-tile recall is {} bytes", f2.frame.msg.len());
        assert!(sess.tiles.lossy.iter().all(|&l| !l), "cache hits are sharp, no refine");
        sess.acked = sess.seq;
        assert!(sess.next_frame(&s, at(300)).is_none());
    }

    #[test]
    fn a_recall_an_encoded_rectangle_covers_keeps_that_rectangles_quality() {
        let s = screen(TILE * 3, TILE);
        let mut cache = TileCache::default();
        let mut ctx = CacheCtx {
            cache: &mut cache,
            persistent: None,
            reset: false,
            allow_all_drawn: false,
            hits: vec![CacheOp { tile: 1, slot: 0 }],
            hashes: vec![None; 3],
        };
        let mut opts = FrameOpts { cache: Some(&mut ctx), ..FrameOpts::default() };
        // Tile 1 was found in the atlas, but coalescing draws one soft JPEG
        // over all three tiles instead.
        let f = frame_message_with_factor(&s, &[true, false, true], 1, 2, 70, FLAG_SOFT, 2, &[], &mut opts);
        assert_eq!(f.msg[16] & FLAG_CACHE, 0, "the recall is not sent");
        assert_eq!(f.drawn, [true, true, true]);
        assert!(f.recalled.is_empty(), "nothing was recalled");
        let mut tiles = Tiles::default();
        let t0 = Instant::now();
        tiles.reset(3, 3, t0);
        tiles.next(t0, true, true, true, REFINE_AFTER, usize::MAX);
        tiles.sent(&f, true, t0);
        assert_eq!(tiles.lossy, [true, true, true], "tile 1 went out blurry like the rest");

        // A recall that survives is sharp, yet not certified exact.
        let mut ctx = CacheCtx {
            cache: &mut cache,
            persistent: None,
            reset: false,
            allow_all_drawn: false,
            hits: vec![CacheOp { tile: 2, slot: 0 }],
            hashes: vec![None; 3],
        };
        let mut opts = FrameOpts { cache: Some(&mut ctx), ..FrameOpts::default() };
        let f = frame_message_with_factor(&s, &[true, false, false], 1, 2, 70, FLAG_SOFT, 3, &[], &mut opts);
        assert_eq!(f.msg[16] & FLAG_CACHE, FLAG_CACHE);
        assert_eq!((f.drawn, f.recalled), (vec![true, false, true], vec![false, false, true]));
        assert!(!f.exact.get(2).copied().unwrap_or(false));
    }

    #[test]
    fn a_swallowed_recall_is_sharpened_once_still() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let (w, h) = (TILE * 3, TILE);
        let scene = |seeds: [u64; 3]| move |x: usize, y: usize| page(seeds[x / TILE], x, y);
        let mut s = Screen::default();
        capture(&mut s, w, h, false, scene([1, 2, 3]));
        let view = View {
            mon: 0, quality: Quality::Med, scale: 1, auto_scale: false, fps: 0, soft: false, lossless: false,
            copy: false, stat: false, strip: false, pal: false, cache: true, webp: false,
        };
        let mut sess = Session::new(1, Arc::new(|_| {}), view, true, t0);
        // Fresh: every tile goes into the atlas, sharp.
        assert_eq!(sess.next_frame(&s, at(0)).unwrap().pass, Pass::Fresh);
        sess.acked = sess.seq;
        capture_for(&mut s, &mut [&mut sess], scene([4, 5, 6]));
        assert_eq!(sess.next_frame(&s, at(20)).unwrap().pass, Pass::Moving);
        sess.acked = sess.seq;
        // The middle tile returns to what the atlas holds; its neighbours
        // change again, and one JPEG covers all three.
        capture_for(&mut s, &mut [&mut sess], scene([7, 2, 8]));
        let built = sess.next_frame(&s, at(40)).unwrap();
        assert_eq!(built.pass, Pass::Moving);
        assert_eq!(built.frame.msg[16] & FLAG_CACHE, 0, "the recall was swallowed");
        assert_eq!(built.frame.drawn, [true, true, true]);
        assert_eq!(sess.tiles.lossy, [true, true, true]);
        sess.acked = sess.seq;
        let refine = sess.next_frame(&s, at(1000)).expect("a refine follows");
        assert_eq!((refine.pass, refine.frame.drawn), (Pass::Refine, vec![true, true, true]));
        assert!(!sess.tiles.lossy.contains(&true));
    }

    /// A picture of `doc` whose pane above `split` scrolled up by `up` and
    /// whose pane below scrolled down by `down`: each reads from across the
    /// split.
    fn opposed(split: usize, up: usize, down: usize) -> impl Fn(usize, usize) -> [u8; 3] {
        move |x, y| if y < split { doc(x, y + up) } else { doc(x, y - down) }
    }

    #[test]
    fn opposite_scrolls_can_read_one_anothers_destinations() {
        // Also on a screen of partial edge tiles, whose copies are clipped.
        for (w, h) in [(640, 512), (600, 500)] {
            for reverse in [false, true] {
                let mut s = Screen::default();
                capture(&mut s, w, h, false, doc);
                let before = s.buf.clone();
                let mut now = Vec::with_capacity(w * h * 4);
                let paint = opposed(256, 37, 29);
                for y in 0..h {
                    for x in 0..w {
                        let [b, g, r] = paint(x, y);
                        now.extend_from_slice(&[b, g, r, 0]);
                    }
                }
                let px = Pixels::bgra(w, h, w * 4, &now);
                let region = TileRect { c0: 0, r0: 0, c1: s.cols, r1: s.rows };
                let mut candidates: Vec<ScrollCandidate> = [-37, 29]
                    .into_iter()
                    .map(|dy| {
                        let (matched_exact, matched_fuzzy) = s.match_tiles(&px, 0, dy, region, false);
                        ScrollCandidate { dx: 0, dy, region, matched_exact, matched_fuzzy }
                    })
                    .collect();
                if reverse {
                    candidates.reverse();
                }
                s.diff_all(&px);
                let sc = s.accept_scroll(&px, candidates, false).expect("two opposite motions");
                assert_eq!(sc.copies.len(), 2, "{w}x{h}");
                assert!(same_rgb(&replay(&before, &s, &sc), &now), "{w}x{h} reverse={reverse}");
                // What the repair added is needed: without it the client is wrong.
                let mut repaired = vec![false; sc.residual.len()];
                assert!(repair_copy_reads(&sc.copies, &mut repaired, &s.changed, s.cols) > 0);
                let unrepaired: Vec<bool> = sc.residual.iter().zip(&repaired).map(|(&r, &x)| r && !x).collect();
                let naive = ScreenScroll { copies: sc.copies.clone(), residual: unrepaired };
                assert!(!same_rgb(&replay(&before, &s, &naive), &now), "{w}x{h} reverse={reverse}");
                assert_eq!(sc.residual.iter().filter(|&&v| v).count(), s.cols, "{w}x{h}: one tile row");
            }
        }
    }

    #[test]
    fn a_read_of_an_earlier_write_repaints_only_what_it_lands_on() {
        let make = |c: CopyRect| CopyOp {
            copy: c,
            dx: c.dst_x as isize - c.src_x as isize,
            dy: c.dst_y as isize - c.src_y as isize,
            fuzzy: false,
        };
        // A 9 px wide column written at x 128..137, then read by a copy
        // whose source starts at x 65: one destination tile.
        let a = CopyRect { src_x: 64, src_y: 0, dst_x: 128, dst_y: 0, w: 9, h: 64 };
        let b = CopyRect { src_x: 65, src_y: 31, dst_x: 0, dst_y: 64, w: 64, h: 64 };
        let mut mask = vec![false; 6];
        let lost = repair_copy_reads(&[make(a), make(b)], &mut mask, &[true; 6], 3);
        assert_eq!((mask, lost), (vec![false, false, false, true, false, false], 1));
        // Reading up to, not into, the column repaints nothing.
        let mut safe = vec![false; 6];
        assert_eq!(repair_copy_reads(&[make(a), make(CopyRect { src_x: 64, ..b })], &mut safe, &[true; 6], 3), 0);
        assert!(!safe.contains(&true));
        // A tile already to be drawn, or one that did not change, is no loss.
        let mut drawn = vec![false, false, false, true, false, false];
        assert_eq!(repair_copy_reads(&[make(a), make(b)], &mut drawn, &[true; 6], 3), 0);
        let mut same = vec![false; 6];
        assert_eq!(repair_copy_reads(&[make(a), make(b)], &mut same, &[false; 6], 3), 0);
        assert!(same[3]);

        // One diagonal move split around a static block: ordered by rows,
        // the second piece still reads what the first wrote.
        let first = CopyRect { src_x: 0, src_y: 64, dst_x: 64, dst_y: 0, w: 192, h: 320 };
        let second = CopyRect { src_x: 128, src_y: 128, dst_x: 192, dst_y: 64, w: 192, h: 128 };
        let mut mask = vec![false; 7 * 6];
        repair_copy_reads(&[make(first), make(second)], &mut mask, &[true; 42], 7);
        let marked: Vec<usize> = (0..42).filter(|&t| mask[t]).collect();
        // Second's source x 128..320 meets first's destination x 64..256 at
        // x 128..256, y 128..256, which lands at x 192..320, y 64..192.
        assert_eq!(marked, [7 + 3, 7 + 4, 14 + 3, 14 + 4]);
    }

    /// `buf` (`w` x `h` BGRA) as a canvas `scale` times smaller, each pixel
    /// the mean of its block.
    fn shrink(buf: &[u8], w: usize, h: usize, scale: usize) -> Vec<u8> {
        let (cw, ch) = (w.div_ceil(scale), h.div_ceil(scale));
        let mut out = vec![0u8; cw * ch * 4];
        for cy in 0..ch {
            for cx in 0..cw {
                for c in 0..3 {
                    let (mut sum, mut n) = (0usize, 0usize);
                    for y in cy * scale..((cy + 1) * scale).min(h) {
                        for x in cx * scale..((cx + 1) * scale).min(w) {
                            sum += buf[(y * w + x) * 4 + c] as usize;
                            n += 1;
                        }
                    }
                    out[(cy * cw + cx) * 4 + c] = (sum / n) as u8;
                }
            }
        }
        out
    }

    #[test]
    fn opposed_panes_reach_the_canvas_right_at_any_scale_and_under_damage() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let (w, h) = (640, 512);
        // Even distances, so half-size canvases copy them too.
        let paint = opposed(h / 2, 38, 30);
        let mut now = Vec::with_capacity(w * h * 4);
        for y in 0..h {
            for x in 0..w {
                let [b, g, r] = paint(x, y);
                now.extend_from_slice(&[b, g, r, 0]);
            }
        }
        let whole = [DamageRect { x: 0, y: 0, w, h }];
        for scale in [1, 2] {
            for damaged in [false, true] {
                let mut s = Screen::default();
                capture(&mut s, w, h, true, doc);
                let mut sess = copy_session(t0, scale, false);
                sess.next_frame(&s, at(0)).unwrap();
                sess.acked = sess.seq;
                let before = s.buf.clone();
                let prev = s.generation;
                let px = Pixels { damage: damaged.then_some(&whole[..]), ..Pixels::bgra(w, h, w * 4, &now) };
                s.update(px, true);
                assert!(same_rgb(&s.buf, &now));
                let sc = s.scroll.as_ref().expect("both panes scrolled");
                assert_eq!(sc.copies.len(), 2);
                sess.note_capture(&s, prev);
                let built = sess.next_frame(&s, at(20)).unwrap();
                let msg = &built.frame.msg;
                assert_eq!(msg[16] & FLAG_COPY, FLAG_COPY, "scale {scale} damaged {damaged}");
                let u16_at = |i: usize| u16::from_le_bytes([msg[i], msg[i + 1]]) as usize;
                assert_eq!(u16_at(HEADER), 2);
                // The client: copies in order on its canvas, then every tile
                // the frame draws.
                let (cw, ch) = (w.div_ceil(scale), h.div_ceil(scale));
                let mut canvas = shrink(&before, w, h, scale);
                let want = shrink(&now, w, h, scale);
                for k in 0..2 {
                    let [sx, sy, dx, dy, cw_, ch_] = std::array::from_fn(|i| u16_at(HEADER + 2 + 12 * k + 2 * i));
                    let snap = canvas.clone();
                    for r in 0..ch_ {
                        canvas[((dy + r) * cw + dx) * 4..][..cw_ * 4].copy_from_slice(&snap[((sy + r) * cw + sx) * 4..][..cw_ * 4]);
                    }
                }
                let tile = TILE / scale;
                for t in (0..built.frame.drawn.len()).filter(|&t| built.frame.drawn[t]) {
                    let (x0, y0) = (t % s.cols * tile, t / s.cols * tile);
                    for y in y0..(y0 + tile).min(ch) {
                        let row = (y * cw + x0) * 4..(y * cw + (x0 + tile).min(cw)) * 4;
                        canvas[row.clone()].copy_from_slice(&want[row]);
                    }
                }
                assert!(same_rgb(&canvas, &want), "scale {scale} damaged {damaged}");
            }
        }
    }

    #[test]
    fn opposed_scrolls_a_frame_has_not_caught_up_with_go_as_tiles() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let (w, h) = (640, 512);
        let mut s = Screen::default();
        capture(&mut s, w, h, true, doc);
        let mut sess = copy_session(t0, 1, false);
        sess.next_frame(&s, at(0)).unwrap();
        sess.acked = sess.seq;
        let shown = s.buf.clone();
        capture_for(&mut s, &mut [&mut sess], opposed(h / 2, 38, 30));
        assert!(sess.pending_copy.as_ref().is_some_and(|p| p.copies.len() == 2));
        let first = s.changed.clone();
        // A second capture before the frame leaves: two motions do not
        // compose into one, so everything since the canvas goes as tiles.
        capture_for(&mut s, &mut [&mut sess], opposed(h / 2, 76, 60));
        assert!(sess.pending_copy.is_none());
        let built = sess.next_frame(&s, at(20)).unwrap();
        assert_eq!(built.frame.msg[16] & FLAG_COPY, 0);
        for t in 0..first.len() {
            let differs = {
                let b = s.tile_box(t % s.cols, t / s.cols);
                (b.y..b.y + b.h).any(|y| {
                    let at = (y * w + b.x) * 4;
                    !same_rgb(&shown[at..at + b.w * 4], &s.buf[at..at + b.w * 4])
                })
            };
            assert!(!differs || built.frame.drawn[t], "tile {t} changed since the canvas");
        }
    }

    #[test]
    #[ignore]
    fn replay_real_corpora() {
        use std::io::Read;
        use std::process::{Command, Stdio};

        let root = std::path::Path::new("experiments/bandwidth-lab/corpora");
        for name in ["obsidian-scroll", "t3-code-scroll", "zen-scroll"] {
            let dir = root.join(name);
            let mkv = dir.join("frames.mkv");
            let manifest: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(dir.join("manifest.json")).unwrap()).unwrap();
            let w = manifest["width"].as_u64().unwrap() as usize;
            let h = manifest["height"].as_u64().unwrap() as usize;
            let n_frames = manifest["frames"].as_array().unwrap().len();

            // Decode bit-exact lossless MKV to BGRA frames via ffmpeg.
            let mut child = Command::new("ffmpeg")
                .args(["-v", "error", "-i", mkv.to_str().unwrap(), "-f", "rawvideo", "-pix_fmt", "bgra", "-"])
                .stdout(Stdio::piped())
                .spawn()
                .expect("ffmpeg");
            let mut stdout = child.stdout.take().unwrap();
            let frame_len = w * h * 4;
            let mut frames = Vec::with_capacity(n_frames);
            loop {
                let mut buf = vec![0u8; frame_len];
                match stdout.read_exact(&mut buf) {
                    Ok(()) => frames.push(buf),
                    Err(_) => break,
                }
            }
            let _ = child.wait();

            for &(label, strip, pal, cache, webp) in &[
                ("scrollv2_only", false, false, false, false),
                ("all_new_on", true, true, true, true),
            ] {
                let t0 = Instant::now();
                let mut screen = Screen::default();
                let view = View {
                    mon: 0, quality: Quality::Med, scale: 1, auto_scale: false, fps: 0, soft: false,
                    lossless: true, copy: true, stat: false, strip, pal, cache, webp,
                };
                let mut sess = Session::new(1, Arc::new(|_| {}), view, true, t0);
                let mut total_bytes = 0usize;
                let mut fresh_bytes = 0usize;
                let mut moving_bytes = 0usize;
                let mut refine_bytes = 0usize;
                let mut fmt_bytes = [0usize; 4];
                let mut fmt_cnt = [0usize; 4];
                let mut copies = 0usize;
                let mut cache_hits = 0usize;
                let mut host_ms = Vec::with_capacity(frames.len());

                let mut tally = |msg: &[u8]| {
                    let n = u16::from_le_bytes([msg[9], msg[10]]) as usize;
                    let flags = msg[16];
                    let mut off = HEADER;
                    if flags & FLAG_COPY != 0 {
                        let c = u16::from_le_bytes([msg[off], msg[off + 1]]) as usize;
                        off += 2 + c * 12;
                    }
                    if flags & FLAG_CACHE != 0 {
                        let hc = u16::from_le_bytes([msg[off + 1], msg[off + 2]]) as usize;
                        off += 3 + hc * 4;
                        let pc = u16::from_le_bytes([msg[off], msg[off + 1]]) as usize;
                        off += 2 + pc * 4;
                    }
                    for _ in 0..n {
                        let fmt = if flags & FLAG_LOSSLESS != 0 {
                            let f = msg[off + 8];
                            off += 9;
                            f as usize
                        } else {
                            off += 8;
                            0
                        };
                        let len = u32::from_le_bytes(msg[off..off + 4].try_into().unwrap()) as usize;
                        off += 4 + len;
                        if fmt < 4 {
                            fmt_bytes[fmt] += len;
                            fmt_cnt[fmt] += 1;
                        }
                    }
                };

                for (i, bgra) in frames.iter().enumerate() {
                    let now = t0 + Duration::from_millis(i as u64 * 16);
                    let prev_gen = screen.generation;
                    let start = Instant::now();
                    screen.update(
                        Pixels { data: bgra, width: w, height: h, stride: w * 4, y_invert: false, swap_rb: false, damage: None, moves: None },
                        true,
                    );
                    if screen.changed.contains(&true) && sess.dims == (w, h) {
                        sess.note_capture(&screen, prev_gen);
                    }
                    if let Some(built) = sess.next_frame(&screen, now) {
                        let dt = start.elapsed().as_secs_f64() * 1000.0;
                        host_ms.push(dt);
                        let sz = built.frame.msg.len();
                        total_bytes += sz;
                        tally(&built.frame.msg);
                        match built.pass {
                            Pass::Fresh => fresh_bytes += sz,
                            Pass::Moving => moving_bytes += sz,
                            Pass::Refine => refine_bytes += sz,
                        }
                        if built.frame.msg[16] & FLAG_COPY != 0 {
                            copies += 1;
                        }
                        if built.frame.msg[16] & FLAG_CACHE != 0 {
                            let mut off = HEADER;
                            if built.frame.msg[16] & FLAG_COPY != 0 {
                                let c = u16::from_le_bytes([built.frame.msg[off], built.frame.msg[off + 1]]) as usize;
                                off += 2 + c * 12;
                            }
                            let hcnt = u16::from_le_bytes([built.frame.msg[off + 1], built.frame.msg[off + 2]]) as usize;
                            cache_hits += hcnt;
                        }
                        sess.acked = sess.seq;
                    }
                }
                // Drain final refine after scrolling stops.
                let mut stop_ms = frames.len() as u64 * 16 + 200;
                while let Some(built) = sess.next_frame(&screen, t0 + Duration::from_millis(stop_ms)) {
                    let sz = built.frame.msg.len();
                    total_bytes += sz;
                    refine_bytes += sz;
                    tally(&built.frame.msg);
                    sess.acked = sess.seq;
                    stop_ms += 20;
                }
                host_ms.sort_by(|a, b| a.total_cmp(b));
                let p50 = host_ms[host_ms.len() / 2];
                let p95 = host_ms[(host_ms.len() * 95 / 100).min(host_ms.len() - 1)];
                eprintln!(
                    "{name:16} {label:14} frames={:3} total={:7.1} KB (fresh={:5.1} mov={:6.1} ref={:5.1}) copies={:3} hits={:5} p50={:.2}ms p95={:.2}ms | jpg={:.1}({}), webp={:.1}({}), sjpg={:.1}({}), pal={:.1}({})",
                    frames.len(),
                    total_bytes as f64 / 1024.0,
                    fresh_bytes as f64 / 1024.0,
                    moving_bytes as f64 / 1024.0,
                    refine_bytes as f64 / 1024.0,
                    copies,
                    cache_hits,
                    p50,
                    p95,
                    fmt_bytes[0] as f64 / 1024.0, fmt_cnt[0],
                    fmt_bytes[1] as f64 / 1024.0, fmt_cnt[1],
                    fmt_bytes[2] as f64 / 1024.0, fmt_cnt[2],
                    fmt_bytes[3] as f64 / 1024.0, fmt_cnt[3],
                );
            }
        }
    }
}
