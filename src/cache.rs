//! Per-session LRU cache of sharp 64x64 (or 32x32 at half scale) canvas tiles
//! mirrored onto an `OffscreenCanvas` atlas on the client (`FLAG_CACHE = 32`).
//!
//! Only sharp tiles (Fresh/Refine tiles, or single-pass exact Palette/VP8L tiles)
//! are ever inserted, so every cache hit is guaranteed sharp and needs no refine.

use std::collections::HashMap;

use crate::engine::TILE;

/// Number of tile slots in the client atlas (`32 x 32` grid = `2048 x 2048` px, 16 MB RGBA).
pub const CACHE_SLOTS: usize = 1024;

/// A single tile cache command: copy between screen tile `tile` and atlas slot `slot`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CacheOp {
    pub tile: u16,
    pub slot: u16,
}

/// Cache operations carried in one frame header (when `FLAG_CACHE` is set).
#[derive(Default, Debug)]
pub struct CacheDelta {
    pub reset: bool,
    pub half_tile: bool,
    pub hits: Vec<CacheOp>,
    pub puts: Vec<CacheOp>,
    /// Header bit 2. Only persistent puts carry a content key, after the slot.
    pub persistent: bool,
    pub hashes: Vec<u64>,
}

impl CacheDelta {
    pub fn persistent() -> Self {
        Self { persistent: true, ..Self::default() }
    }

    pub fn write(&self, msg: &mut Vec<u8>) {
        let hdr = u8::from(self.reset) | (u8::from(self.half_tile) << 1) | (u8::from(self.persistent) << 2);
        msg.push(hdr);
        msg.extend_from_slice(&(self.hits.len() as u16).to_le_bytes());
        for op in &self.hits {
            msg.extend_from_slice(&op.tile.to_le_bytes());
            msg.extend_from_slice(&op.slot.to_le_bytes());
        }
        msg.extend_from_slice(&(self.puts.len() as u16).to_le_bytes());
        for (i, op) in self.puts.iter().enumerate() {
            msg.extend_from_slice(&op.tile.to_le_bytes());
            msg.extend_from_slice(&op.slot.to_le_bytes());
            if self.persistent {
                msg.extend_from_slice(&self.hashes[i].to_le_bytes());
            }
        }
    }

    pub fn is_empty(&self) -> bool {
        !self.reset && self.hits.is_empty() && self.puts.is_empty()
    }
}

/// Fast 64-bit content hash for tile `tile` in a BGRA framebuffer (ignores alpha,
/// mixes tile pixel dimensions so edge tiles never collide with interior tiles).
pub fn hash_tile(buf: &[u8], width: usize, height: usize, cols: usize, tile: usize) -> u64 {
    let tx = tile % cols;
    let ty = tile / cols;
    let x0 = tx * TILE;
    let y0 = ty * TILE;
    let w = TILE.min(width - x0);
    let h = TILE.min(height - y0);
    let stride = width * 4;

    let mut acc = ((w as u64) << 32) ^ (h as u64) ^ 0x9E37_79B9_7F4A_7C15;
    for ly in 0..h {
        let row = &buf[(y0 + ly) * stride + x0 * 4..][..w * 4];
        let mut chunks = row.chunks_exact(8);
        for c in &mut chunks {
            let v = u64::from_le_bytes(c.try_into().unwrap()) & 0x00FF_FFFF_00FF_FFFF;
            acc = (acc ^ v).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            acc ^= acc >> 31;
        }
        let rem = chunks.remainder();
        if rem.len() >= 4 {
            let v = (u32::from_le_bytes(rem[..4].try_into().unwrap()) & 0x00FF_FFFF) as u64;
            acc = (acc ^ v).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            acc ^= acc >> 31;
        }
    }
    acc ^= acc >> 27;
    acc = acc.wrapping_mul(0x94D0_49BB_1331_11EB);
    acc ^ (acc >> 31)
}

#[derive(Clone, Copy)]
struct SlotEntry {
    hash: u64,
    used: bool,
    last_use: u64,
}

/// Host-side mirror of one client's `CACHE_SLOTS`-entry tile atlas.
pub struct TileCache {
    slots: Vec<SlotEntry>,
    by_hash: HashMap<u64, u16>,
    tick: u64,
    next_free: usize,
    needs_reset: bool,
}

impl Default for TileCache {
    fn default() -> Self {
        Self {
            slots: vec![SlotEntry { hash: 0, used: false, last_use: 0 }; CACHE_SLOTS],
            by_hash: HashMap::with_capacity(CACHE_SLOTS),
            tick: 0,
            next_free: 0,
            needs_reset: false,
        }
    }
}

impl TileCache {
    /// Drop the volatile table while the full-scale OPFS mirror is active.
    pub fn release(&mut self) {
        self.slots = Vec::new();
        self.by_hash = HashMap::new();
        self.next_free = 0;
        self.needs_reset = false;
    }

    /// Forget all cached slots and mark the next frame to emit `reset = 1`.
    pub fn reset(&mut self) {
        if self.slots.is_empty() {
            *self = Self::default();
        }
        for s in &mut self.slots {
            s.used = false;
            s.last_use = 0;
            s.hash = 0;
        }
        self.by_hash.clear();
        self.next_free = 0;
        self.needs_reset = true;
    }

    /// Consume the pending reset flag for the outgoing frame.
    pub fn take_reset(&mut self) -> bool {
        std::mem::take(&mut self.needs_reset)
    }

    /// Look up `hash` in the cache; on hit, bump LRU timestamp and return the slot.
    pub fn get(&mut self, hash: u64) -> Option<u16> {
        let &slot = self.by_hash.get(&hash)?;
        self.tick += 1;
        self.slots[slot as usize].last_use = self.tick;
        Some(slot)
    }

    /// Insert `hash` into the cache if not already present, evicting the LRU slot
    /// when full. Returns `Some(slot)` only when newly inserted (so the client must
    /// snapshot the tile into `slot`), or `None` if `hash` is already cached.
    pub fn put_if_new(&mut self, hash: u64) -> Option<u16> {
        if let Some(&slot) = self.by_hash.get(&hash) {
            self.tick += 1;
            self.slots[slot as usize].last_use = self.tick;
            return None;
        }
        let slot = if self.next_free < CACHE_SLOTS {
            let s = self.next_free;
            self.next_free += 1;
            s
        } else {
            let mut victim = 0usize;
            let mut oldest = u64::MAX;
            for (i, e) in self.slots.iter().enumerate() {
                if e.last_use < oldest {
                    oldest = e.last_use;
                    victim = i;
                }
            }
            if self.slots[victim].used {
                self.by_hash.remove(&self.slots[victim].hash);
            }
            victim
        };
        self.tick += 1;
        self.slots[slot] = SlotEntry { hash, used: true, last_use: self.tick };
        self.by_hash.insert(hash, slot as u16);
        Some(slot as u16)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lru_deduplicates_hashes_and_evicts_oldest() {
        let mut c = TileCache::default();
        assert_eq!(c.put_if_new(100), Some(0));
        // Duplicate hash in the same or later frame does not consume another slot.
        assert_eq!(c.put_if_new(100), None);
        assert_eq!(c.get(100), Some(0));

        // Fill remaining 1023 slots.
        for i in 1..CACHE_SLOTS {
            assert_eq!(c.put_if_new(100 + i as u64), Some(i as u16));
        }
        // Touch slot 0 so slot 1 becomes the LRU victim.
        assert_eq!(c.get(100), Some(0));
        assert_eq!(c.put_if_new(999_999), Some(1));
        assert_eq!(c.get(101), None);
        assert_eq!(c.get(999_999), Some(1));

        c.reset();
        assert!(c.take_reset());
        assert!(!c.take_reset());
        assert_eq!(c.get(100), None);
    }

    #[test]
    fn hash_ignores_alpha_and_distinguishes_edge_sizes() {
        let mut a = vec![0u8; 64 * 64 * 4];
        for px in a.chunks_exact_mut(4) {
            px[0] = 10; px[1] = 20; px[2] = 30; px[3] = 255;
        }
        let mut b = a.clone();
        for px in b.chunks_exact_mut(4) {
            px[3] = 0; // different alpha
        }
        assert_eq!(hash_tile(&a, 64, 64, 1, 0), hash_tile(&b, 64, 64, 1, 0));
        // Same RGB fill on a 64x56 edge tile must not collide with 64x64.
        assert_ne!(hash_tile(&a, 64, 64, 1, 0), hash_tile(&a[..64 * 56 * 4], 64, 56, 1, 0));
    }
}
