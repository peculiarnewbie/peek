//! Per-socket mirror of the browser's full-resolution OPFS slots. Only
//! content keys and links live here. No pixels or per-entry allocations.
use std::collections::hash_map::RandomState;
use std::hash::BuildHasher;

use super::*;

pub const SLOTS: usize = 8192;
pub const MAX_INVENTORY: usize = SLOTS * 10;
const NONE: u16 = u16::MAX;
const FREE: u16 = NONE - 1;

/// Intrusive LRU. Free slots lead the list, so even a sparse inventory
/// needs no separate allocation bitmap. 15 bytes per slot, plus headers.
pub struct Mirror {
    keys: Box<[u64]>,
    prev: Box<[u16]>,
    next: Box<[u16]>,
    chain: Box<[u16]>,
    buckets: Box<[u16]>,
    oldest: u16,
    newest: u16,
    hash: RandomState,
}

impl Mirror {
    /// Little-endian (hash, slot), oldest first. Reject a malformed offer
    /// atomically. On duplicate slots or keys the first valid pair wins.
    pub fn import(bytes: &[u8]) -> Option<Self> {
        if bytes.len() > MAX_INVENTORY || !bytes.len().is_multiple_of(10) {
            return None;
        }
        let mut m = Self {
            keys: vec![0; SLOTS].into_boxed_slice(),
            prev: (0..SLOTS as u16).map(|s| s.wrapping_sub(1)).collect(),
            next: (1..SLOTS as u16).chain([NONE]).collect(),
            chain: vec![FREE; SLOTS].into_boxed_slice(),
            buckets: vec![NONE; SLOTS / 2].into_boxed_slice(),
            oldest: 0,
            newest: SLOTS as u16 - 1,
            hash: RandomState::new(),
        };
        for record in bytes.chunks_exact(10) {
            let hash = u64::from_le_bytes(record[..8].try_into().ok()?);
            let slot = u16::from_le_bytes(record[8..].try_into().ok()?);
            if *m.chain.get(slot as usize)? == FREE && m.find(hash).is_none() {
                m.insert(slot, hash);
            }
        }
        Some(m)
    }

    fn bucket(&self, hash: u64) -> usize {
        // A peer controls its inventory, including all the low bits.
        self.hash.hash_one(hash) as usize & (self.buckets.len() - 1)
    }

    fn find(&self, hash: u64) -> Option<u16> {
        let mut slot = self.buckets[self.bucket(hash)];
        while slot != NONE {
            if self.keys[slot as usize] == hash {
                return Some(slot);
            }
            slot = self.chain[slot as usize];
        }
        None
    }

    fn touch(&mut self, slot: u16) {
        if slot == self.newest {
            return;
        }
        let i = slot as usize;
        let (prev, next) = (self.prev[i], self.next[i]);
        if prev == NONE {
            self.oldest = next;
        } else {
            self.next[prev as usize] = next;
        }
        self.prev[next as usize] = prev;
        self.next[self.newest as usize] = slot;
        self.prev[i] = self.newest;
        self.next[i] = NONE;
        self.newest = slot;
    }

    pub(super) fn get(&mut self, hash: u64) -> Option<u16> {
        let slot = self.find(hash)?;
        self.touch(slot);
        Some(slot)
    }

    fn insert(&mut self, slot: u16, hash: u64) {
        let i = slot as usize;
        if self.chain[i] != FREE {
            let bucket = self.bucket(self.keys[i]);
            let successor = self.chain[i];
            let mut link = &mut self.buckets[bucket];
            while *link != slot {
                link = &mut self.chain[*link as usize];
            }
            *link = successor;
        }
        let bucket = self.bucket(hash);
        self.chain[i] = self.buckets[bucket];
        self.buckets[bucket] = slot;
        self.keys[i] = hash;
        self.touch(slot);
    }

    pub(super) fn put(&mut self, hash: u64) -> Option<u16> {
        if self.get(hash).is_some() {
            return None;
        }
        let slot = self.oldest;
        self.insert(slot, hash);
        Some(slot)
    }

    /// A fully cached dense desktop is smaller than even the progressive
    /// JPEG. On a miss stop the probe and keep progressive startup intact.
    pub(super) fn full_recall(&mut self, screen: &Screen, seq: u32) -> Option<Frame> {
        let count = screen.cols * screen.rows;
        if self.chain[self.newest as usize] == FREE || count > u16::MAX as usize {
            return None;
        }
        let hits = (0..count).into_par_iter().map(|tile| {
            let key = cache::hash_tile(&screen.buf, screen.width, screen.height, screen.cols, tile);
            self.find(key).map(|slot| CacheOp { tile: tile as u16, slot })
        }).collect::<Option<Vec<_>>>()?;
        for op in &hits { self.touch(op.slot); }
        let delta = CacheDelta { hits, ..CacheDelta::persistent() };
        Some(Frame {
            msg: wire_message(screen, 1, 0, FLAG_CACHE, seq, &[], Some(&delta), &[]),
            drawn: vec![true; count],
            recalled: vec![true; count],
            exact: Vec::new(),
        })
    }

    /// A cancellable repair must not change the mirror until the writer
    /// claims it. Only a small wave's worth of puts need staging.
    pub(super) fn plan_wave(&self, screen: &Screen, exact: &[bool]) -> CacheDelta {
        let mut delta = CacheDelta::persistent();
        let mut slot = self.oldest;
        for (t, &on) in exact.iter().enumerate() {
            if !on { continue; }
            let key = cache::hash_tile(&screen.buf, screen.width, screen.height, screen.cols, t);
            if self.find(key).is_none() && !delta.hashes.contains(&key) {
                delta.puts.push(CacheOp { tile: t as u16, slot });
                delta.hashes.push(key);
                slot = self.next[slot as usize];
                if slot == NONE { break; }
            }
        }
        delta
    }

    pub(super) fn commit_wave(&mut self, delta: CacheDelta) {
        for (op, hash) in delta.puts.into_iter().zip(delta.hashes) {
            self.insert(op.slot, hash);
        }
    }
}

/// The first ACK may arrive after the sharp frame was already enqueued.
/// Keep only its exact mask until the cold worker opens. An intervening
/// draw or capture invalidates the mask, never guess at canvas contents.
pub(super) struct Seed {
    pub seq: u32,
    pub generation: u64,
    pub exact: Vec<bool>,
}

impl Session {
    pub(super) fn activate_cache(&mut self, mirror: Box<Mirror>, screen: Option<&Screen>, now: Instant) {
        self.cancel_wave(now);
        self.cache_pending = false;
        self.persistent = Some(mirror);
        if self.view.scale == 1 {
            self.tile_cache.release();
        }
        let (Some(seed), Some(screen)) = (self.seed.take(), screen) else { return };
        if seed.seq != self.seq || seed.generation != screen.generation || !self.visible
            || self.dims != (screen.width, screen.height) || self.view.scale != 1 || !self.view.cache
        {
            return;
        }
        // Populate a static desktop too, without transmitting its pixels a
        // second time. This frame follows the certified draw in socket order.
        let mut delta = CacheDelta::persistent();
        let Some(cache) = &mut self.persistent else { return };
        for (t, on) in seed.exact.into_iter().enumerate() {
            if !on || self.detail_edges.get(t) == Some(&true) { continue; }
            let key = cache::hash_tile(&screen.buf, screen.width, screen.height, screen.cols, t);
            if let Some(slot) = cache.put(key) {
                delta.puts.push(CacheOp { tile: t as u16, slot });
                delta.hashes.push(key);
                if delta.puts.len() == SLOTS { break; }
            }
        }
        if delta.puts.is_empty() { return; }
        self.seq = self.seq.wrapping_add(1);
        let msg = wire_message(screen, 1, 0, FLAG_CACHE, self.seq, &[], Some(&delta), &[]);
        self.last_send = now;
        self.record_sent(self.seq, now, msg.len(), Pass::Refine);
        self.diag.sent(Pass::Refine, msg.len(), false);
        (self.tx)(Out::Binary(msg));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer(pairs: &[(u64, u16)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for (hash, slot) in pairs {
            bytes.extend(hash.to_le_bytes());
            bytes.extend(slot.to_le_bytes());
        }
        bytes
    }

    #[test]
    fn exact_inventory_rejects_truncation_overflow_and_invalid_slots() {
        let bytes = offer(&[(0, 8191), (u64::MAX, 3)]);
        let mut cache = Mirror::import(&bytes).unwrap();
        assert_eq!(cache.get(0), Some(8191));
        assert_eq!(cache.get(u64::MAX), Some(3));
        assert_eq!(cache.put(5), Some(0));
        assert!(Mirror::import(&bytes[..19]).is_none());
        assert!(Mirror::import(&offer(&[(1, 0), (2, 8192)])).is_none());
        assert!(Mirror::import(&vec![0; MAX_INVENTORY + 10]).is_none());
    }

    #[test]
    fn duplicate_hash_or_slot_does_not_reserve_the_other_half() {
        let mut m = Mirror::import(&offer(&[(42, 5), (42, 0), (13, 5), (13, 0), (42, 5)])).unwrap();
        assert_eq!(m.get(42), Some(5));
        assert_eq!(m.get(13), Some(0));
        assert_eq!(m.put(13), None);
        assert_eq!(m.put(42), None);
        assert_eq!(m.put(0), Some(1));
        assert_eq!(m.get(42), Some(5));
    }

    #[test]
    fn full_inventory_preserves_lru_and_reuses_exactly_8192_slots() {
        let pairs: Vec<_> = (0..SLOTS as u16).rev().map(|s| (s as u64, s)).collect();
        let mut m = Mirror::import(&offer(&pairs)).unwrap();
        assert_eq!(m.get(8191), Some(8191));
        assert_eq!(m.put(99999), Some(8190));
        assert_eq!(m.get(8190), None);
        assert_eq!(m.get(99999), Some(8190));
        for i in 0..SLOTS as u64 {
            assert!(m.put(i + 100_000).is_some());
        }
        for i in 0..SLOTS as u64 {
            assert_eq!(m.get(i), None);
            assert!(m.get(i + 100_000).is_some());
        }
        let bytes = size_of_val(&*m.keys) + size_of_val(&*m.prev) + size_of_val(&*m.next)
            + size_of_val(&*m.chain) + size_of_val(&*m.buckets);
        assert_eq!(bytes, SLOTS * 15);
    }
}
