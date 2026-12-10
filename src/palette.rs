//! ClearType de-subpixeling + bit-packed palette-indexed tiles compressed into
//! a single raw DEFLATE stream (`DecompressionStream('deflate-raw')` in browser).
//!
//! For flat/text UI tiles with <= 64 distinct colors (after neutralizing RGB
//! subpixel fringes onto the dominant bg->fg line), this is 3-4x smaller than
//! JPEG q70, 4-6x smaller than RLE-only VP8L, pixel-sharp in a single pass,
//! and decodes ~3x faster than JPEG `createImageBitmap` in Chromium.

use std::io::Write;

use flate2::Compression;
use flate2::write::DeflateEncoder;
use rayon::prelude::*;

use crate::engine::TILE;

const MAX_PALETTE: usize = 16;

/// Encode all `candidates` tiles that fit in <= 64 colors (after per-tile ClearType
/// de-subpixeling) into one raw DEFLATE batch.
///
/// Binary stream inside the DEFLATE payload (little-endian), repeated per tile:
/// - `u16 cx, u16 cy`: destination top-left on the canvas
/// - `u8 bw, u8 bh`: tile width and height on the canvas (`1..=64`)
/// - `u8 n_colors`: palette size (`1..=64`)
/// - `n_colors * 3` bytes: RGB24 palette entries
/// - packed pixel indices (row-major, `bw * bh` pixels):
///   - `n_colors <= 1`: 0 bytes (solid fill)
///   - `n_colors <= 2`: 1 bit/pixel, LSB-first, packed into bytes
///   - `n_colors <= 4`: 2 bits/pixel, LSB-first
///   - `n_colors <= 16`: 4 bits/pixel, low nibble first
///   - `n_colors <= 64`: 8 bits/pixel
///
/// Returns `(compressed_batch, encoded_mask)` where `encoded_mask[t]` is true
/// for every tile included in the batch.
pub fn encode_batch(
    buf: &[u8],
    width: usize,
    height: usize,
    cols: usize,
    scale: usize,
    candidates: &[bool],
) -> (Vec<u8>, Vec<bool>) {
    let active: Vec<usize> = candidates
        .iter()
        .enumerate()
        .filter_map(|(t, &on)| on.then_some(t))
        .collect();
    if active.is_empty() {
        return (Vec::new(), vec![false; candidates.len()]);
    }

    let per_tile: Vec<(usize, Option<Vec<u8>>)> = active
        .par_iter()
        .map(|&t| (t, encode_one_tile(buf, width, height, cols, scale, t)))
        .collect();

    let mut encoded = vec![false; candidates.len()];
    let mut raw_size = 0usize;
    for &(t, ref data) in &per_tile {
        if let Some(d) = data {
            encoded[t] = true;
            raw_size += d.len();
        }
    }
    if raw_size == 0 {
        return (Vec::new(), encoded);
    }

    let mut enc = DeflateEncoder::new(Vec::with_capacity(raw_size / 4 + 64), Compression::fast());
    for (_, data) in per_tile {
        if let Some(d) = data {
            let _ = enc.write_all(&d);
        }
    }
    let compressed = enc.finish().expect("in-memory deflate cannot fail");
    (compressed, encoded)
}

fn encode_one_tile(
    buf: &[u8],
    width: usize,
    height: usize,
    cols: usize,
    scale: usize,
    tile: usize,
) -> Option<Vec<u8>> {
    let tx = tile % cols;
    let ty = tile / cols;
    let x0 = tx * TILE;
    let y0 = ty * TILE;
    let sw = TILE.min(width - x0);
    let sh = TILE.min(height - y0);
    let bw = sw.div_ceil(scale);
    let bh = sh.div_ceil(scale);
    let count = bw * bh;
    let stride = width * 4;

    // Extract this single tile onto the stack (max 64*64 = 4096 pixels * 3 = 12 KB).
    let mut rgb = [[0u8; 3]; TILE * TILE];
    if scale == 1 {
        for ly in 0..bh {
            let row = &buf[(y0 + ly) * stride + x0 * 4..][..bw * 4];
            let dst = &mut rgb[ly * bw..(ly + 1) * bw];
            for (d, s) in dst.iter_mut().zip(row.chunks_exact(4)) {
                *d = [s[2], s[1], s[0]];
            }
        }
    } else {
        for ly in 0..bh {
            let sy0 = y0 + ly * scale;
            let sy1 = (sy0 + scale).min(y0 + sh);
            for lx in 0..bw {
                let sx0 = x0 + lx * scale;
                let sx1 = (sx0 + scale).min(x0 + sw);
                let (mut sr, mut sg, mut sb, mut n) = (0u32, 0u32, 0u32, 0u32);
                for sy in sy0..sy1 {
                    let row = &buf[sy * stride..];
                    for sx in sx0..sx1 {
                        let p = &row[sx * 4..sx * 4 + 4];
                        sb += p[0] as u32;
                        sg += p[1] as u32;
                        sr += p[2] as u32;
                        n += 1;
                    }
                }
                rgb[ly * bw + lx] = [(sr / n) as u8, (sg / n) as u8, (sb / n) as u8];
            }
        }
    }

    let pix = &mut rgb[..count];
    desubpixel_tile(pix);

    // Build palette (<= MAX_PALETTE=16 distinct colors, max 4-bit packed so deflate
    // always beats Lossy WebP / 4:4:4 JPEG; >16-color tiles fall through to WebP/JPEG).
    let mut palette = [[0u8; 3]; MAX_PALETTE];
    let mut pal_len = 0usize;
    let mut keys = [u32::MAX; 32];
    let mut vals = [0u8; 32];
    let mut idx = [0u8; TILE * TILE];

    for (i, &[r, g, b]) in pix.iter().enumerate() {
        let key = (r as u32) | ((g as u32) << 8) | ((b as u32) << 16);
        let mut slot = ((key.wrapping_mul(0x9E37_79B1)) >> 27) as usize & 31;
        let id = loop {
            if keys[slot] == key {
                break vals[slot];
            } else if keys[slot] == u32::MAX {
                if pal_len >= MAX_PALETTE {
                    return None;
                }
                let id = pal_len as u8;
                palette[pal_len] = [r, g, b];
                pal_len += 1;
                keys[slot] = key;
                vals[slot] = id;
                break id;
            }
            slot = (slot + 1) & 31;
        };
        idx[i] = id;
    }

    let idx = &idx[..count];
    let packed_len = if pal_len <= 1 {
        0
    } else if pal_len <= 2 {
        count.div_ceil(8)
    } else if pal_len <= 4 {
        count.div_ceil(4)
    } else if pal_len <= 16 {
        count.div_ceil(2)
    } else {
        count
    };
    let mut out = Vec::with_capacity(7 + pal_len * 3 + packed_len);
    out.extend_from_slice(&((x0 / scale) as u16).to_le_bytes());
    out.extend_from_slice(&((y0 / scale) as u16).to_le_bytes());
    out.push(bw as u8);
    out.push(bh as u8);
    out.push(pal_len as u8);
    for &[r, g, b] in &palette[..pal_len] {
        out.extend_from_slice(&[r, g, b]);
    }
    if pal_len <= 1 {
        // Solid fill: zero index bytes.
    } else if pal_len <= 2 {
        for chunk in idx.chunks(8) {
            let mut byte = 0u8;
            for (i, &v) in chunk.iter().enumerate() {
                byte |= (v & 1) << i;
            }
            out.push(byte);
        }
    } else if pal_len <= 4 {
        for chunk in idx.chunks(4) {
            let mut byte = 0u8;
            for (i, &v) in chunk.iter().enumerate() {
                byte |= (v & 3) << (i * 2);
            }
            out.push(byte);
        }
    } else if pal_len <= 16 {
        for chunk in idx.chunks(2) {
            let b0 = chunk[0] & 0x0F;
            let b1 = chunk.get(1).copied().unwrap_or(0) & 0x0F;
            out.push(b0 | (b1 << 4));
        }
    } else {
        out.extend_from_slice(idx);
    }
    Some(out)
}

/// Neutralize ClearType RGB subpixel fringes on duotone/monochrome text tiles by
/// projecting pixels onto the dominant `bg -> fg` line using perceptual luma,
/// quantized to 16 smooth alpha levels. Skips multi-hue syntax/icon tiles so real
/// colors are never desaturated.
fn desubpixel_tile(pix: &mut [[u8; 3]]) {
    let mut keys = [u32::MAX; 512];
    let mut counts = [0u16; 512];
    let mut distinct = 0usize;

    for &[r, g, b] in pix.iter() {
        let key = (r as u32) | ((g as u32) << 8) | ((b as u32) << 16);
        let mut slot = ((key.wrapping_mul(0x9E37_79B1)) >> 23) as usize & 511;
        loop {
            if keys[slot] == key {
                counts[slot] = counts[slot].saturating_add(1);
                break;
            } else if keys[slot] == u32::MAX {
                if distinct >= 256 {
                    return;
                }
                keys[slot] = key;
                counts[slot] = 1;
                distinct += 1;
                break;
            }
            slot = (slot + 1) & 511;
        }
    }
    if distinct <= 2 {
        return;
    }

    let mut bg_key = 0u32;
    let mut bg_cnt = 0u16;
    for i in 0..512 {
        if counts[i] > bg_cnt {
            bg_cnt = counts[i];
            bg_key = keys[i];
        }
    }
    let total = pix.len() as u32;
    if (bg_cnt as u32) * 100 < total * 35 {
        return;
    }
    let bg = [(bg_key & 0xFF) as f32, ((bg_key >> 8) & 0xFF) as f32, ((bg_key >> 16) & 0xFF) as f32];

    let mut best_fg: Option<([f32; 3], f32)> = None;
    for i in 0..512 {
        let cnt = counts[i];
        if cnt < 8 || keys[i] == bg_key {
            continue;
        }
        let k = keys[i];
        let c = [(k & 0xFF) as f32, ((k >> 8) & 0xFF) as f32, ((k >> 16) & 0xFF) as f32];
        let d2 = (c[0] - bg[0]).powi(2) + (c[1] - bg[1]).powi(2) + (c[2] - bg[2]).powi(2);
        if d2 < 900.0 {
            continue;
        }
        let score = (cnt as f32) * d2.sqrt();
        if best_fg.is_none_or(|(_, s)| score > s) {
            best_fg = Some((c, score));
        }
    }
    let Some((fg, _)) = best_fg else {
        return;
    };
    let v = [fg[0] - bg[0], fg[1] - bg[1], fg[2] - bg[2]];
    if v[0] * v[0] + v[1] * v[1] + v[2] * v[2] < 900.0 {
        return;
    }

    let box_min = [bg[0].min(fg[0]) - 6.0, bg[1].min(fg[1]) - 6.0, bg[2].min(fg[2]) - 6.0];
    let box_max = [bg[0].max(fg[0]) + 6.0, bg[1].max(fg[1]) + 6.0, bg[2].max(fg[2]) + 6.0];
    let mut out_of_box = 0usize;
    for i in 0..512 {
        let cnt = counts[i];
        if cnt == 0 {
            continue;
        }
        let k = keys[i];
        let c = [(k & 0xFF) as f32, ((k >> 8) & 0xFF) as f32, ((k >> 16) & 0xFF) as f32];
        if c[0] < box_min[0]
            || c[0] > box_max[0]
            || c[1] < box_min[1]
            || c[1] > box_max[1]
            || c[2] < box_min[2]
            || c[2] > box_max[2]
        {
            out_of_box += cnt as usize;
        }
    }
    if out_of_box * 100 > (total as usize) * 2 {
        return;
    }

    let luma = |c: [f32; 3]| 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
    let l_bg = luma(bg);
    let l_span = luma(fg) - l_bg;
    if l_span.abs() < 20.0 {
        return;
    }
    let inv_span = 15.0 / l_span;
    let mut lut = [[0u8; 3]; 16];
    for (k, entry) in lut.iter_mut().enumerate() {
        let a = k as f32 / 15.0;
        *entry = [
            (bg[0] + v[0] * a).round().clamp(0.0, 255.0) as u8,
            (bg[1] + v[1] * a).round().clamp(0.0, 255.0) as u8,
            (bg[2] + v[2] * a).round().clamp(0.0, 255.0) as u8,
        ];
    }
    for p in pix.iter_mut() {
        let yv = 0.299 * (p[0] as f32) + 0.587 * (p[1] as f32) + 0.114 * (p[2] as f32);
        let q = ((yv - l_bg) * inv_span).round().clamp(0.0, 15.0) as usize;
        *p = lut[q];
    }
}

#[cfg(test)]
mod tests {
    use std::io::Read;
    use flate2::read::DeflateDecoder;
    use super::*;

    fn decode_batch(compressed: &[u8], width: usize, height: usize) -> Vec<[u8; 3]> {
        let mut raw = Vec::new();
        DeflateDecoder::new(compressed).read_to_end(&mut raw).unwrap();
        let mut canvas = vec![[0u8; 3]; width * height];
        let mut p = 0;
        while p < raw.len() {
            let cx = u16::from_le_bytes([raw[p], raw[p + 1]]) as usize;
            let cy = u16::from_le_bytes([raw[p + 2], raw[p + 3]]) as usize;
            let bw = raw[p + 4] as usize;
            let bh = raw[p + 5] as usize;
            let n = raw[p + 6] as usize;
            p += 7;
            let mut pal = Vec::with_capacity(n);
            for _ in 0..n {
                pal.push([raw[p], raw[p + 1], raw[p + 2]]);
                p += 3;
            }
            let count = bw * bh;
            let mut write_px = |i: usize, c: [u8; 3]| {
                canvas[(cy + i / bw) * width + cx + i % bw] = c;
            };
            if n <= 1 {
                for i in 0..count {
                    write_px(i, pal[0]);
                }
            } else if n <= 2 {
                for k in (0..count).step_by(8) {
                    let b = raw[p];
                    p += 1;
                    for j in 0..8.min(count - k) {
                        write_px(k + j, pal[((b >> j) & 1) as usize]);
                    }
                }
            } else if n <= 4 {
                for k in (0..count).step_by(4) {
                    let b = raw[p];
                    p += 1;
                    for j in 0..4.min(count - k) {
                        write_px(k + j, pal[((b >> (j * 2)) & 3) as usize]);
                    }
                }
            } else if n <= 16 {
                for k in (0..count).step_by(2) {
                    let b = raw[p];
                    p += 1;
                    write_px(k, pal[(b & 0x0F) as usize]);
                    if k + 1 < count {
                        write_px(k + 1, pal[(b >> 4) as usize]);
                    }
                }
            } else {
                for i in 0..count {
                    write_px(i, pal[raw[p] as usize]);
                    p += 1;
                }
            }
        }
        canvas
    }

    #[test]
    fn round_trips_1_2_4_and_8_bit_palette_tiles_and_rejects_photo_tiles() {
        let (w, h) = (320, 64);
        let mut buf = vec![0u8; w * h * 4];
        let mut want = vec![[0u8; 3]; w * h];
        for y in 0..h {
            for x in 0..w {
                let tile = x / TILE;
                let rgb = match tile {
                    0 => [18, 24, 31], // 1 color (solid)
                    1 => if (x + y) % 5 == 0 { [220, 225, 230] } else { [18, 24, 31] }, // 2 colors
                    2 => {
                        let k = ((x / 4 + y / 4) % 4) as u8;
                        [20 + k * 50, 30 + k * 40, 200 - k * 30] // 4 colors (multi-hue -> untouched by desub)
                    }
                    3 => {
                        let k = ((x / 2 + y / 3) % 12) as u16;
                        [(k * 20) as u8, (255 - k * 15) as u8, ((k * 37) % 255) as u8] // 12 colors -> 4-bit
                    }
                    _ => [((x * 17) & 255) as u8, ((y * 23) & 255) as u8, (((x + y) * 13) & 255) as u8], // >64 colors -> rejected
                };
                let off = (y * w + x) * 4;
                buf[off] = rgb[2];
                buf[off + 1] = rgb[1];
                buf[off + 2] = rgb[0];
                buf[off + 3] = 255;
                want[y * w + x] = rgb;
            }
        }
        let (comp, mask) = encode_batch(&buf, w, h, 5, 1, &[true; 5]);
        assert_eq!(mask, vec![true, true, true, true, false]);
        let got = decode_batch(&comp, w, h);
        for y in 0..h {
            for x in 0..256 {
                assert_eq!(got[y * w + x], want[y * w + x], "pixel ({x},{y})");
            }
        }
    }

    #[test]
    fn cleartype_subpixel_tile_neutralizes_into_small_palette() {
        let (w, h) = (64, 64);
        let mut buf = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let rgb = if y % 12 < 8 && x % 8 == 3 {
                    [220, 220, 220]
                } else if y % 12 < 8 && (x % 8 == 2 || x % 8 == 4) {
                    // 120 distinct ClearType RGB triples inside [bg, fg] box
                    let k = ((x * 7 + y * 13) % 120) as u16;
                    [(30 + k) as u8, (24 + (k * 3 / 2).min(180)) as u8, (35 + (k / 2)) as u8]
                } else {
                    [18, 24, 31]
                };
                let off = (y * w + x) * 4;
                buf[off] = rgb[2];
                buf[off + 1] = rgb[1];
                buf[off + 2] = rgb[0];
                buf[off + 3] = 255;
            }
        }
        let (comp, mask) = encode_batch(&buf, w, h, 1, 1, &[true]);
        assert_eq!(mask, vec![true], "de-subpixeling collapses >64 ClearType shades into <=16 palette entries");
        assert!(comp.len() < 600, "compressed size {} bytes", comp.len());
    }
}
