//! A bounded LZ77 search on screen pixels. Subtract-green is invertible,
//! so we can compare RGB directly and transform only emitted literals.

use super::{BitWriter, Frequencies, ImageCodes, RUN_START, prefix, write_channel, write_simple_huffman_tree};

type Rgb = [u8; 3];

const LIMIT: usize = 4096;
const WINDOW: usize = (1 << 20) - 120;
// At most 1 MiB of pixels + 256 KiB of dictionary + 256 KiB of matches.
// If a band exhausts the match budget, finish with the stock predictor.
const PIXEL_BYTES: usize = 1 << 20;
const PROBE_PIXELS: usize = 192 * 1024;
const MAX_COPIES: usize = 32768;
const HASH_SIZE: usize = 1 << 15;

// Eight rows are enough to reject speckle and dense texture. A shorter
// text sample can land entirely inside a line of glyphs, so defer borderline
// cases until the longer probe. Inspect each half for photos beside text.
fn noisy(px: &[Rgb], w: usize, ready: bool) -> bool {
    let interior = px.len() - 2 * w;
    let n = interior.min(4096);
    let mut changes = [0; 2];
    let mut isolated = 0;
    for i in 0..n {
        let x = w + i * interior / n;
        if px[x] != px[x - 1] {
            changes[usize::from(x % w >= w / 2)] += 1;
            if px[x - 1] == px[x + 1] && px[x] != px[x - w] && px[x] != px[x + w] {
                isolated += 1;
            }
        }
    }
    let total = changes[0] + changes[1];
    let threshold = if ready { 37 } else { 55 };
    changes[0].max(changes[1]) * 200 > n * threshold || isolated * 5 > total || (ready && total < 4)
}

pub(super) struct Search {
    height: usize,
    probe_rows: usize,
    probe: Vec<Rgb>,
    matcher: Option<Box<Matcher>>,
}

impl Search {
    pub(super) fn new(width: usize, height: usize) -> Self {
        let enabled = width * height >= 2048 && width >= 8 && height >= 8;
        let probe_rows = if enabled { height.min(64).min(PROBE_PIXELS / width) } else { 0 };
        let probe = Vec::with_capacity(probe_rows.min(8) * width);
        Self { height, probe_rows, probe, matcher: None }
    }

    pub(super) fn push(&mut self, y: usize, row: &[Rgb]) {
        if y < self.probe_rows {
            self.probe.extend_from_slice(row);
            let ready = y + 1 == self.probe_rows;
            if ready || y == 7 {
                if noisy(&self.probe, row.len(), ready) {
                    self.probe = Vec::new();
                    self.probe_rows = 0;
                } else if ready {
                    self.matcher = Matcher::start(row.len(), self.height, std::mem::take(&mut self.probe));
                } else {
                    self.probe.reserve_exact((self.probe_rows - 8) * row.len());
                }
            }
        } else if let Some(m) = &mut self.matcher
            && !m.push(row, y + 1 == self.height)
        {
            self.matcher = None;
        }
    }

    pub(super) fn finish(self) -> Option<Plan> {
        self.matcher.map(|m| m.plan)
    }
}

struct Palette {
    slots: [u16; 512],
    colors: Vec<Rgb>,
    bundle: usize,
}

impl Palette {
    fn slot(&self, rgb: Rgb) -> usize {
        let [r, g, b] = rgb;
        let key = u32::from_le_bytes([r, g, b, 0]);
        let mut i = (key.wrapping_mul(0x9e3779b1) >> 23) as usize;
        while self.slots[i] != 0 && self.colors[self.slots[i] as usize - 1] != rgb {
            i = (i + 1) & 511;
        }
        i
    }

    fn detect(px: &[Rgb], gray: bool) -> Option<Self> {
        let mut map = Self { slots: [0; 512], colors: Vec::new(), bundle: 1 };
        // An 8-bit index buys nothing on grayscale antialiasing: both
        // chroma channels already cost zero bits after subtract-green.
        let limit = if gray { 16 } else { 256 };
        let mut prev = None;
        for &p in px.iter().step_by(127).chain(px) {
            if prev == Some(p) {
                continue;
            }
            prev = Some(p);
            let slot = map.slot(p);
            if map.slots[slot] == 0 {
                if map.colors.len() == limit {
                    return None;
                }
                map.colors.push(p);
                map.slots[slot] = map.colors.len() as u16;
            }
        }
        map.bundle = match map.colors.len() {
            1..=2 => 8,
            3..=4 => 4,
            5..=16 => 2,
            _ => {
                // With no pixel bundling, require a spread of chroma values.
                // One tinted text ramp, like gray text, is better left raw.
                let mut chroma = 0u64;
                for &[r, g, b] in &map.colors {
                    let x = r.wrapping_sub(g) >> 5;
                    let y = b.wrapping_sub(g) >> 5;
                    chroma |= 1 << (x + 8 * y);
                }
                if chroma.count_ones() < 8 {
                    return None;
                }
                1
            }
        };
        Some(map)
    }

    // Validate *every* index, including rows after the initial probe. An
    // unexpected color abandons this plan while stock keeps counting.
    fn pack(&self, group: &[Rgb]) -> Option<u8> {
        let mut value = 0;
        for (i, &p) in group.iter().enumerate() {
            if p != self.colors[0] {
                let index = self.slots[self.slot(p)].checked_sub(1)?;
                value |= (index as u8) << (i * (8 / self.bundle));
            }
        }
        Some(value)
    }

    fn write(&self, out: &mut BitWriter) {
        out.write_bits(7, 3); // color indexing
        out.write_bits((self.colors.len() - 1) as u64, 8);
        out.write_bits(0, 1); // no cache in the palette subimage
        let mut freq = Frequencies::new();
        let mut prev = [0; 3];
        let mut deltas = [[0; 3]; 256];
        for (&p, delta) in self.colors.iter().zip(&mut deltas) {
            *delta = std::array::from_fn(|i| p[i].wrapping_sub(prev[i]));
            let [r, g, b] = *delta;
            freq.count_pixel(u32::from_be_bytes([0, r, g, b]));
            prev = p;
        }
        let (codes, _) = ImageCodes::write(out, &freq, false);
        // Alpha's first delta is 255, all subsequent deltas are zero.
        let multiple = self.colors.len() > 1;
        if multiple {
            write_simple_huffman_tree(out, 0, Some(255));
        } else {
            write_simple_huffman_tree(out, 255, None);
        }
        write_simple_huffman_tree(out, 0, None);
        for (i, &delta) in deltas[..self.colors.len()].iter().enumerate() {
            codes.literal(out, delta);
            if multiple {
                out.write_bits(u64::from(i == 0), 1);
            }
        }
    }
}

// Minimize the difference in horizontal transition counts at plausible
// text line spacings. Use the smaller period on ties.
fn pitch(px: &[Rgb], width: usize) -> usize {
    let mut counts = [0u32; 64];
    let n = px.len() / width;
    if n < 48 {
        return 18;
    }
    for (dst, row) in counts.iter_mut().zip(px.chunks_exact(width)) {
        *dst = row.windows(2).map(|ab| u32::from(ab[0] != ab[1])).sum();
    }
    (9..=36).min_by_key(|&lag| (36..n).map(|i| counts[i].abs_diff(counts[i - lag])).sum::<u32>()).unwrap()
}

enum Pixels {
    Rgb(Vec<Rgb>),
    // Packed palette indices, or just G when R-G and B-G are both zero.
    Mono(Vec<u8>),
}

struct Matcher {
    pixels: Pixels,
    parser: Parser,
    plan: Plan,
}

impl Matcher {
    fn start(width: usize, height: usize, probe: Vec<Rgb>) -> Option<Box<Self>> {
        let period = pitch(&probe, width);
        let gray = probe.iter().all(|&[r, g, b]| r == g && g == b);
        let palette = Palette::detect(&probe, gray);
        let bundle = palette.as_ref().map_or(1, |p| p.bundle);
        let w = width.div_ceil(bundle);
        let mono = gray || palette.is_some();
        // Keep a sliding history plus lookahead, at most 1 MiB of pixels.
        // The history never extends outside this call, even for tall input.
        let rows = (PIXEL_BYTES / (w * if mono { 1 } else { 3 })).min(height);
        let capacity = w * rows;
        let probe_rows = probe.len() / width;
        let pixels = if mono {
            let mut px = Vec::with_capacity(probe_rows * w);
            for row in probe.chunks_exact(width) {
                append_mono(&mut px, row, palette.as_ref())?;
            }
            drop(probe);
            px.reserve_exact(capacity - px.len());
            Pixels::Mono(px)
        } else {
            let mut px = probe;
            px.reserve_exact(capacity - px.len());
            Pixels::Rgb(px)
        };
        let mut m = Box::new(Self { pixels, parser: Parser::new(w, bundle, period, capacity), plan: Plan::new(palette) });
        m.process(probe_rows == height).then_some(m)
    }

    fn push(&mut self, row: &[Rgb], last: bool) -> bool {
        match &mut self.pixels {
            Pixels::Rgb(px) => px.extend_from_slice(row),
            Pixels::Mono(px) => {
                if append_mono(px, row, self.plan.palette.as_ref()).is_none() {
                    return false;
                }
            }
        }
        self.process(last)
    }

    fn process(&mut self, last: bool) -> bool {
        match &mut self.pixels {
            Pixels::Rgb(px) => self.parser.process(px, last, &mut self.plan),
            Pixels::Mono(px) => self.parser.process(px, last, &mut self.plan),
        }
    }
}

fn append_mono(px: &mut Vec<u8>, row: &[Rgb], palette: Option<&Palette>) -> Option<()> {
    if let Some(map) = palette {
        if let [bg, fg] = map.colors.as_slice() {
            // Bitmap fonts have only two values. Compare the eight pixels
            // directly, bypassing the palette hash and variable bit shifts.
            let (groups, tail) = row.as_chunks::<8>();
            for group in groups {
                let mut index = 0;
                for (i, p) in group.iter().enumerate() {
                    if p != bg {
                        if p != fg {
                            return None;
                        }
                        index |= 1 << i;
                    }
                }
                px.push(index);
            }
            if !tail.is_empty() {
                px.push(map.pack(tail)?);
            }
        } else {
            for group in row.chunks(map.bundle) {
                px.push(map.pack(group)?);
            }
        }
    } else {
        // A non-gray pixel after the initial probe invalidates the plan.
        if row.iter().fold(0, |acc, &[r, g, b]| acc | (r ^ g) | (g ^ b)) != 0 {
            return None;
        }
        px.extend(row.iter().map(|p| p[1]));
    }
    Some(())
}

// RFC 9649, section 3.6.2.2.1, inverted. Row y, column (8 - x).
// x is the number of pixels left, y the number of rows up. Row zero
// contains only positive distances. The eighth row up uses a linear code.
#[rustfmt::skip]
const PLANE: [[u8; 16]; 8] = [
    [ 97, 74, 56, 40, 24, 14,  6,  2,  0,  0,  0,  0,  0,  0,  0,  0],
    [102, 79, 59, 43, 27, 17,  9,  3,  1,  4, 10, 18, 28, 44, 60, 80],
    [103, 87, 63, 47, 33, 21, 11,  7,  5,  8, 12, 22, 34, 48, 64, 88],
    [106, 91, 71, 53, 38, 29, 19, 15, 13, 16, 20, 30, 39, 54, 72, 92],
    [111,100, 83, 67, 49, 36, 31, 25, 23, 26, 32, 37, 50, 68, 84,101],
    [116,109, 95, 77, 65, 51, 45, 41, 35, 42, 46, 52, 66, 78, 96,110],
    [119,114,104, 93, 81, 69, 61, 57, 55, 58, 62, 70, 82, 94,105,115],
    [120,117,112,107, 98, 89, 85, 75, 73, 76, 86, 90, 99,108,113,118],
];

fn plane(width: usize, d: usize) -> usize {
    if d <= 8 {
        return PLANE[0][8 - d] as usize;
    }
    if d <= 7 * width + 8 {
        let (y, x) = (d / width, d % width);
        if y <= 7 && x <= 8 {
            return PLANE[y][8 - x] as usize;
        }
        if y < 7 && width - x <= 7 {
            return PLANE[y + 1][8 + width - x] as usize;
        }
    }
    d + 120
}

trait Pixel: Copy + Eq {
    fn literal(self) -> Rgb;
    fn hash(px: &[Self]) -> usize;
}

impl Pixel for Rgb {
    fn literal(self) -> Rgb {
        let [r, g, b] = self;
        [r.wrapping_sub(g), g, b.wrapping_sub(g)]
    }

    fn hash(px: &[Self]) -> usize {
        let bytes = px[..6].as_flattened();
        let word = |i| u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap());
        let key = word(0) ^ word(4).rotate_left(7) ^ word(9).rotate_left(13) ^ word(14).rotate_left(19);
        (key.wrapping_mul(0x9e3779b1) >> 17) as usize
    }
}

impl Pixel for u8 {
    fn literal(self) -> Rgb {
        [0, self, 0]
    }

    fn hash(px: &[Self]) -> usize {
        let key = u32::from_le_bytes(px[..4].try_into().unwrap());
        let tail = u16::from_le_bytes([px[4], px[5]]);
        ((key ^ u32::from(tail).wrapping_mul(0x85ebca6b)).wrapping_mul(0x9e3779b1) >> 17) as usize
    }
}

#[inline]
fn extend<T: Pixel>(a: &[T], b: &[T]) -> usize {
    let mut len = 0;
    while len + 8 <= a.len() && a[len..len + 8] == b[len..len + 8] {
        len += 8;
    }
    while len < a.len() && a[len] == b[len] {
        len += 1;
    }
    len
}

struct Parser {
    width: usize,
    strides: Vec<usize>,
    // Two positions per six-pixel key retain alternate glyph matches.
    // Every probe is verified against the actual pixels. No chaining.
    dictionary: Vec<[u32; 2]>,
    last: usize,
    base: usize,
    start: usize,
    capacity: usize,
}

impl Parser {
    fn new(w: usize, bundle: usize, period: usize, capacity: usize) -> Self {
        let mut strides = vec![w, w - 1, w + 1, 2 * w, 3 * w, 8 * w, period * w];
        for d in [8, 9, 10, 12, 16] {
            if d % bundle == 0 {
                strides.push(d / bundle);
            }
        }
        let slots = HASH_SIZE.min((capacity / 4).next_power_of_two());
        Self { width: w, strides, dictionary: vec![[u32::MAX; 2]; slots], last: 0, base: 0, start: 0, capacity }
    }

    fn process<T: Pixel>(&mut self, px: &mut Vec<T>, last: bool, plan: &mut Plan) -> bool {
        if !last && px.len() < self.capacity {
            return true;
        }
        let mut at = self.start;
        let mask = self.dictionary.len() - 1;
        while at < px.len() {
            let next = &px[at..px.len().min(at + LIMIT)];
            let mut best = 0;
            let mut dist = 0;
            if at > 0 && px[at - 1] == next[0] {
                best = extend(next, &px[at - 1..]);
                dist = 1;
            }
            if next.len() >= 4 && best < next.len() {
                let mut probe = |d: usize| {
                    if d == 0 || d > at || d > WINDOW || d == dist || best == next.len() {
                        return;
                    }
                    let prev = &px[at - d..];
                    if prev[best] != next[best] || prev[..4] != next[..4] {
                        return;
                    }
                    let len = 4 + extend(&next[4..], &prev[4..]);
                    // A long linear distance costs too many extra bits for
                    // most four- or five-pixel matches.
                    if len > best && (d <= 3 * self.width || len >= 6) {
                        best = len;
                        dist = d;
                    }
                };
                for &d in &self.strides {
                    probe(d);
                }
                probe(self.last);
                if next.len() >= 6 {
                    for p in self.dictionary[T::hash(next) & mask] {
                        let pos = p as usize;
                        if pos >= self.base && pos < self.base + at {
                            probe(self.base + at - pos);
                        }
                    }
                }
            }
            let step = if best >= 3 {
                if plan.copies.len() == MAX_COPIES {
                    return false;
                }
                plan.copy(self.base + at, best, plane(self.width, dist));
                if dist > 1 {
                    self.last = dist;
                }
                best
            } else {
                let [r, g, b] = next[0].literal();
                plan.freq.count_pixel(u32::from_be_bytes([0, r, g, b]));
                1
            };
            // Index inside matches as well. Skip flat interiors, where a
            // distance-one run is cheaper than a long-distance reference.
            let begin = if dist == 1 && step > 5 { at + step - 5 } else { at };
            for pos in begin..(at + step).min(px.len().saturating_sub(5)) {
                if px[pos] != px[pos + 1] || px[pos] != px[pos + 3] || px[pos] != px[pos + 5] {
                    let entry = &mut self.dictionary[T::hash(&px[pos..]) & mask];
                    *entry = [(self.base + pos) as u32, entry[0]];
                }
            }
            at += step;
        }
        if !last {
            // Absolute dictionary positions make eviction a range check.
            let evict = (self.capacity / self.width / 2) * self.width;
            px.copy_within(evict.., 0);
            px.truncate(px.len() - evict);
            self.base += evict;
            self.start = px.len();
        }
        true
    }
}

// Literals come from the second row pass. Only copies need to be retained:
// their absolute start and the 12-bit length / 20-bit distance, minus one.
struct Match {
    start: u32,
    packed: u32,
}

pub(super) struct Plan {
    palette: Option<Palette>,
    copies: Vec<Match>,
    freq: Frequencies,
    distances: [u32; 40],
    extra: u64,
}

impl Plan {
    fn new(palette: Option<Palette>) -> Self {
        Self { palette, copies: Vec::new(), freq: Frequencies::new(), distances: [0; 40], extra: 0 }
    }

    fn copy(&mut self, start: usize, len: usize, distance: usize) {
        debug_assert!((1..=LIMIT).contains(&len) && (1..=1 << 20).contains(&distance));
        let packed = ((len - 1) << 20) | (distance - 1);
        self.copies.push(Match { start: start as u32, packed: packed as u32 });
        let (l, le) = prefix(len);
        let (d, de) = prefix(distance);
        self.freq.green[RUN_START + l] += 1;
        self.distances[d] += 1;
        self.extra += u64::from(le + de);
    }

    pub(super) fn encode(
        self,
        width: usize,
        height: usize,
        stock_size: usize,
        row: &mut impl FnMut(usize, &mut [Rgb]),
    ) -> Option<Vec<u8>> {
        let mut out = BitWriter::new(width, height);
        let bundle = if let Some(map) = &self.palette {
            map.write(&mut out);
            map.bundle
        } else {
            out.write_bits(5, 3); // subtract-green
            1
        };
        out.write_bits(0, 3); // end transforms, no cache or entropy image
        let (codes, bits) = ImageCodes::write(&mut out, &self.freq, false);
        write_simple_huffman_tree(&mut out, 255, None);
        let mut distance = [(0, 0); 40];
        let dbits = write_channel(&mut out, &self.distances, &mut distance);
        let size = out.file_size(bits + dbits + self.extra);
        if size >= stock_size {
            return None;
        }
        out.out.reserve_exact(size - out.out.len());
        let mut cur = vec![[0; 3]; width];
        let w = width.div_ceil(bundle);
        let mut copies = self.copies.iter().peekable();
        let mut at = 0;
        for y in 0..height {
            row(y, &mut cur);
            while at < (y + 1) * w {
                if let Some(m) = copies.next_if(|m| m.start as usize == at) {
                    let len = (m.packed >> 20) as usize + 1;
                    let dist = (m.packed & 0xfffff) as usize + 1;
                    let (l, le) = prefix(len);
                    let (d, de) = prefix(dist);
                    out.write_extra(codes.green[RUN_START + l], len, le);
                    out.write_extra(distance[d], dist, de);
                    at += len;
                } else {
                    let x = (at - y * w) * bundle;
                    let pixel = if let Some(map) = &self.palette {
                        map.pack(&cur[x..width.min(x + bundle)]).expect("row changed between WebP passes").literal()
                    } else {
                        cur[x].literal()
                    };
                    codes.literal(&mut out, pixel);
                    at += 1;
                }
            }
        }
        Some(out.finish(size))
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::check_pixels;
    use super::*;

    fn literals(px: &[Rgb]) -> Plan {
        let mut plan = Plan::new(None);
        for &p in px {
            let [r, g, b] = p.literal();
            plan.freq.count_pixel(u32::from_be_bytes([0, r, g, b]));
        }
        plan
    }

    fn verify(plan: Plan, w: usize, px: &[Rgb]) {
        let out = plan.encode(w, px.len() / w, usize::MAX, &mut |y, row| row.copy_from_slice(&px[y * w..][..w])).unwrap();
        check_pixels("copy distance", w, px, &out);
    }

    #[test]
    fn per_band_buffers_are_bounded() {
        for w in [1920, 3840] {
            let rows = (PROBE_PIXELS / w).min(64);
            for gray in [true, false] {
                let probe =
                    (0..w * rows).map(|i| if gray { [(i % 214) as u8; 3] } else { [i as u8, (i >> 8) as u8, 17] }).collect();
                let m = Matcher::start(w, 256, probe).unwrap();
                let pixels = match &m.pixels {
                    Pixels::Mono(p) => p.capacity(),
                    Pixels::Rgb(p) => p.capacity() * size_of::<Rgb>(),
                };
                let table = m.parser.dictionary.capacity() * size_of::<[u32; 2]>();
                let copies = MAX_COPIES * size_of::<Match>();
                assert!(pixels <= PIXEL_BYTES);
                assert!(pixels + table + copies <= 1536 * 1024);
                if gray {
                    assert!(m.plan.palette.is_none());
                    assert_eq!(pixels, w * 256);
                }
            }
        }
    }

    #[test]
    fn all_plane_distances_and_eighth_row_decode() {
        // Distinct sources expose transpositions, including diagonal signs.
        let w = 40;
        let mut seen = [false; 120];
        for y in 0..=8 {
            for x in (if y == 0 { 1 } else { -7 })..=8 {
                let d = (y * w as i32 + x) as usize;
                let code = plane(w, d);
                if y < 8 {
                    seen[code - 1] = true;
                } else {
                    assert_eq!(code, d + 120);
                }
                let mut px: Vec<_> = (0..w * 9).map(|i| [i as u8, (i >> 8) as u8, 27]).collect();
                let mut plan = literals(&px);
                plan.copy(px.len(), w, code);
                for _ in 0..w {
                    px.push(px[px.len() - d]);
                }
                verify(plan, w, &px);
            }
        }
        assert!(seen.into_iter().all(|used| used));
    }

    #[test]
    fn longest_distance_and_overlapping_maximum_runs() {
        let mut px: Vec<_> = (0..120).map(|i| [i, 17, 32]).collect();
        let mut plan = literals(&px);
        while px.len() < WINDOW {
            let n = (WINDOW - px.len()).min(LIMIT);
            plan.copy(px.len(), n, 2);
            px.resize(px.len() + n, px[119]);
        }
        plan.copy(px.len(), 120, plane(1024, WINDOW));
        px.extend_from_within(0..120);
        verify(plan, 1024, &px);
    }
}
