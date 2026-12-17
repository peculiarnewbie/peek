use super::*;

fn ready(screen: &Screen, now: Instant) -> Session {
    let mut s = session(Quality::Med, false, now);
    let first = s.next_frame(screen, now).unwrap();
    assert_eq!(first.pass, Pass::Fresh);
    s.record_sent(s.seq, now, first.frame.msg.len(), Pass::Fresh);
    s.ack(s.seq, now);
    s
}

#[test]
fn only_the_matching_visible_viewer_may_narrow_delivery_after_its_first_ack() {
    let now = Instant::now();
    let screen = painted(513, 385, |_, _| [123; 3]);
    let mut s = session(Quality::Med, false, now);
    let dims = (screen.width, screen.height);
    let region = Some([1, 2, 7, 9]);
    s.set_viewport(0, dims, region, true, now);
    let first = s.next_frame(&screen, now).unwrap();
    let control = session(Quality::Med, false, now).next_frame(&screen, now).unwrap();
    assert_eq!(first.frame.msg, control.frame.msg);
    s.set_viewport(0, dims, region, true, now);
    assert!(s.viewport.is_none());
    s.record_sent(s.seq, now, first.frame.msg.len(), Pass::Fresh);
    s.ack(s.seq, now);
    s.set_viewport(1, dims, region, true, now);
    s.set_viewport(0, (512, 385), region, true, now);
    assert!(s.viewport.is_none());
    s.visible = false;
    s.set_viewport(0, dims, region, true, now);
    assert!(s.viewport.is_none());
    s.visible = true;
    s.set_viewport(0, dims, region, false, now);
    assert!(s.viewport.is_some());
    for bad in [[1, 1, 1, 2], [9, 9, 7, 7], [0, 0, 16, 16], [14, 4, 17, 6]] {
        s.set_viewport(0, dims, Some(bad), true, now);
        assert!(s.viewport.is_none());
    }
    s.view.scale = 2;
    s.set_viewport(0, dims, region, true, now);
    assert!(s.viewport.is_none());
}

#[test]
fn overview_precedes_unaligned_exact_patch_and_every_unfinished_tile_still_refines() {
    let now = Instant::now();
    let mut screen = painted(513, 385, |_, _| [0; 3]);
    let mut s = ready(&screen, now);
    s.bw_bps = Some(4_000_000.0);
    s.set_viewport(0, s.dims, Some([10, 9, 16, 16]), false, now);
    capture_for(&mut screen, &mut [&mut s], |x, y| [x as u8, y as u8, 235]);
    let out = s.next_frame(&screen, now).unwrap();
    assert_eq!(out.factor, 8);
    assert_eq!(out.pass, Pass::Moving);
    let pieces = parts(&out.frame.msg);
    assert_eq!(pieces.len(), 2);
    assert_eq!(jpeg_size(pieces[0].5), (65, 49));
    let (x, y, w, h, fmt, data) = pieces[1];
    assert_eq!((x, y, w, h, fmt), (320, 216, 193, 169, FMT_WEBP));
    let (dw, dh, rgba) = webp_rgba(data);
    assert_eq!((dw, dh), (w, h));
    for (i, &pixel) in rgba.as_chunks::<4>().0.iter().enumerate() {
        assert_eq!(pixel, [235, (i / w + y) as u8, (i % w + x) as u8, 255]);
    }
    for (t, &lossy) in s.tiles.lossy.iter().enumerate() {
        let interior = t / screen.cols >= 4 && t % screen.cols >= 5;
        assert_eq!(lossy, !interior);
        assert_eq!(out.frame.exact[t], interior);
    }
    assert_eq!(s.detail_edges.iter().filter(|&&e| e).count(), 4);
    s.set_viewport(0, s.dims, None, false, now);
    s.acked = s.seq;
    let repair = s.next_frame(&screen, now + Duration::from_secs(1)).unwrap();
    assert_eq!(repair.pass, Pass::Refine);
    for t in 3 * screen.cols + 5..4 * screen.cols {
        assert!(repair.frame.exact[t], "a JPEG repair would undo visible detail");
    }
    assert!(!s.tiles.lossy.contains(&true));
}

#[test]
fn a_rejected_patch_and_small_updates_keep_the_ordinary_bitstream() {
    let now = Instant::now();
    let mut screen = painted(768, 512, |_, _| [20; 3]);
    let mut a = ready(&screen, now);
    let mut b = ready(&screen, now);
    a.bw_bps = Some(4_000_000.0);
    b.bw_bps = a.bw_bps;
    a.set_viewport(0, a.dims, Some([0, 0, 8, 8]), false, now);
    // The regular test pattern has repeated vertical residuals. Vary
    // them too so the VP8L candidate really does exceed the byte cap.
    let noise = |x: usize, y: usize| {
        // Leave the centre probe flat so this exercises the actual byte cap.
        if (x / TILE, y / TILE) == (3, 2) {
            return [7; 3];
        }
        let mut v = (y * 768 + x) as u32;
        v = (v ^ (v >> 16)).wrapping_mul(0x7feb352d);
        v = (v ^ (v >> 15)).wrapping_mul(0x846ca68b);
        [(v >> 8) as u8, (v >> 16) as u8, (v >> 24) as u8]
    };
    capture_for(&mut screen, &mut [&mut a, &mut b], noise);
    let out = a.next_frame(&screen, now).unwrap();
    assert_ne!(out.factor, 8);
    assert_eq!(out.frame.msg, b.next_frame(&screen, now).unwrap().frame.msg);
    capture_for(&mut screen, &mut [&mut a, &mut b], |x, y| if x + y == 0 { [255; 3] } else { noise(x, y) });
    assert_eq!(a.next_frame(&screen, now).unwrap().frame.msg, b.next_frame(&screen, now).unwrap().frame.msg);
}

#[test]
fn a_pan_reorders_repairs_without_new_pixels_and_a_lost_release_is_bounded() {
    let now = Instant::now();
    let screen = painted(1024, 640, |_, _| [0; 3]);
    let mut s = ready(&screen, now);
    s.bw_bps = Some(100_000.0);
    s.tile_bytes = Some(4096.0);
    s.tiles.lossy.fill(true);
    s.set_viewport(0, s.dims, Some([0, 0, 4, 3]), true, now);
    s.set_viewport(0, s.dims, Some([12, 13, 16, 16]), true, now);
    let at = |ms| now + Duration::from_millis(ms);
    let repair = s.next_frame(&screen, at(100)).unwrap();
    assert_eq!(repair.pass, Pass::Refine);
    assert!(repair.frame.drawn[159]);
    s.acked = s.seq;
    assert!(!repair.frame.drawn[0]);
    assert!(s.next_frame(&screen, at(379)).is_none());
    assert!(s.next_frame(&screen, at(380)).is_some());
    s.acked = s.seq;
    s.set_viewport(0, s.dims, Some([12, 13, 16, 16]), true, at(510));
    // One old tile can escape the hold without releasing newer tiles.
    s.tiles.changed_at.fill(at(350));
    s.tiles.changed_at[43] = now;
    assert!(s.next_frame(&screen, at(649)).is_none());
    let repair = s.next_frame(&screen, at(650)).unwrap();
    assert!(repair.frame.drawn[43]);
    assert_eq!(repair.frame.drawn.iter().filter(|&&d| d).count(), 1);
    s.acked = s.seq;
    s.set_viewport(0, s.dims, Some([12, 13, 16, 16]), false, at(651));
    assert!(s.next_frame(&screen, at(652)).is_some());
}

#[test]
fn fast_and_unmeasured_links_ignore_a_stationary_hint_for_motion_and_repairs() {
    let now = Instant::now();
    for rate in [None, Some(FAST_LINK_BPS), Some(2.0 * FAST_LINK_BPS)] {
        let mut screen = painted(768, 512, |_, _| [0; 3]);
        let mut zoomed = ready(&screen, now);
        let mut ordinary = ready(&screen, now);
        zoomed.bw_bps = rate;
        ordinary.bw_bps = rate;
        zoomed.set_viewport(0, zoomed.dims, Some([12, 12, 16, 16]), true, now);
        assert!(zoomed.viewport.is_some() && zoomed.effective_viewport().is_none());
        capture_for(&mut screen, &mut [&mut zoomed, &mut ordinary], |x, y| [x as u8, y as u8, 123]);
        let moving = zoomed.next_frame(&screen, now).unwrap();
        assert_eq!(moving.frame.msg, ordinary.next_frame(&screen, now).unwrap().frame.msg);
        assert!(zoomed.pending_detail.is_none() && zoomed.detail_edges.is_empty());

        // A finite budget makes a stray hold or promotion of the bottom
        // right corner observable even on an otherwise fast link.
        for s in [&mut zoomed, &mut ordinary] {
            s.acked = s.seq;
            s.quality_backoff = 1;
            s.tile_bytes = Some(8000.0);
        }
        let at = now + REFINE_AFTER;
        let repair = zoomed.next_frame(&screen, at).unwrap();
        assert!(repair.frame.drawn[0] && !repair.frame.drawn[repair.total - 1]);
        assert_eq!(repair.frame.msg, ordinary.next_frame(&screen, at).unwrap().frame.msg);
    }
}

#[test]
fn a_fast_link_and_a_drained_queue_do_not_wait_for_release() {
    let now = Instant::now();
    let screen = painted(1024, 640, |_, _| [0; 3]);
    let mut s = ready(&screen, now);
    s.set_viewport(0, s.dims, Some([12, 13, 16, 16]), true, now);
    s.tiles.lossy.fill(true);
    s.bw_bps = Some(FAST_LINK_BPS);
    let repair = s.next_frame(&screen, now + REFINE_AFTER).unwrap();
    assert!(repair.frame.drawn.iter().all(|&v| v));
    s.acked = s.seq;
    s.bw_bps = Some(120_000.0);
    s.tiles.lossy[0] = true;
    assert!(s.next_frame(&screen, now + REFINE_AFTER).unwrap().frame.drawn[0]);
}

#[test]
fn patch_edges_do_not_enter_the_atlas_and_a_large_cache_hit_skips_the_overview() {
    let now = Instant::now();
    let mut screen = painted(513, 385, |_, _| [0; 3]);
    let mut s = ready(&screen, now);
    s.bw_bps = Some(4_000_000.0);
    s.view.cache = true;
    s.set_viewport(0, s.dims, Some([3, 4, 11, 12]), false, now);
    capture_for(&mut screen, &mut [&mut s], |x, y| [x as u8, (x / TILE) as u8, (y / TILE + 2) as u8]);
    let out = s.next_frame(&screen, now).unwrap();
    assert_eq!(out.factor, 8);
    for t in 0..out.total {
        let h = cache::hash_tile(&screen.buf, screen.width, screen.height, screen.cols, t);
        assert_eq!(s.tile_cache.get(h).is_some(), out.frame.exact[t]);
    }
    s.acked = s.seq;
    let late = now + Duration::from_secs(1);
    assert_eq!(s.next_frame(&screen, late).unwrap().pass, Pass::Refine);
    s.tiles.dirty.fill(true);
    let hits = s.next_frame(&screen, late).unwrap();
    assert_ne!(hits.factor, 8);
    assert_eq!(hits.frame.recalled, vec![true; hits.total]);
}

#[test]
fn a_scroll_with_a_large_remainder_uses_the_original_copy_path() {
    let now = Instant::now();
    let screen = painted(640, 512, doc);
    let mut s = ready(&screen, now);
    s.bw_bps = Some(4_000_000.0);
    s.view.copy = true;
    s.set_viewport(0, s.dims, Some([1, 2, 6, 7]), true, now);
    let mut dirty = vec![true; screen.cols * screen.rows];
    dirty[..screen.cols].fill(false);
    s.tiles.dirty.clone_from(&dirty);
    let copy = CopyRect { src_x: 0, src_y: TILE, dst_x: 0, dst_y: 0, w: screen.width, h: TILE };
    s.pending_copy = Some(PendingCopy {
        copies: vec![CopyOp { copy, dx: 0, dy: -(TILE as isize), fuzzy: false }],
        fallback: vec![true; dirty.len()],
        residual: dirty,
        gen_after: screen.generation,
        ready_for_scale: true,
    });
    let out = s.next_frame(&screen, now).unwrap();
    assert_ne!(out.factor, 8);
    assert_ne!(out.frame.msg[16] & FLAG_COPY, 0);
    assert!(s.detail_edges.is_empty());
}

#[test]
fn a_second_patch_protects_edges_still_awaiting_the_previous_repair() {
    let now = Instant::now();
    let mut screen = painted(512, 384, |_, _| [0; 3]);
    let mut s = ready(&screen, now);
    s.bw_bps = Some(4_000_000.0);
    capture_for(&mut screen, &mut [&mut s], |x, y| [x as u8, y as u8, 99]);
    let first = s.next_frame(&screen, now).unwrap();
    assert_eq!(first.pass, Pass::Moving);
    assert!(s.tiles.lossy[0] && !looks_flat(&screen, 0));
    s.acked = s.seq;

    // No new damage on the left. The next patch still overlaps that photo,
    // so the older repair must not paint JPEG over its newly exact pixels.
    s.set_viewport(0, s.dims, Some([1, 1, 7, 6]), false, now);
    capture_for(&mut screen, &mut [&mut s], |x, y| [x as u8, y as u8, if x < 128 { 99 } else { 155 }]);
    let next = s.next_frame(&screen, now).unwrap();
    assert_eq!(next.factor, 8);
    assert!(!next.frame.drawn[0] && s.tiles.lossy[0]);
    s.acked = s.seq;
    let repair = s.next_frame(&screen, now + Duration::from_secs(1)).unwrap();
    assert_eq!(repair.pass, Pass::Refine);
    assert!(repair.frame.exact[0]);
    assert!(s.detail_edges.is_empty());
}

const CENTRE: [u8; 4] = [1, 1, 9, 9];

fn queued_detail(now: Instant) -> (Session, Screen) {
    let mut screen = painted(256, 256, |_, _| [0; 3]);
    let mut s = ready(&screen, now);
    s.bw_bps = Some(500_000.0);
    // Older bytes already consume the moving-frame allowance.
    s.link_free = Some(now + Duration::from_millis(40));
    s.set_viewport(0, s.dims, Some(CENTRE), true, now);
    capture_for(&mut screen, &mut [&mut s], |x, y| [x as u8, y as u8, 123]);
    let overview = s.next_frame(&screen, now).unwrap();
    assert_eq!((overview.pass, overview.factor), (Pass::Moving, 8));
    let msg = &overview.frame.msg;
    assert_eq!(&msg[9..11], &1u16.to_le_bytes());
    assert_eq!(msg[16], FLAG_SOFT);
    assert_eq!(jpeg_size(&msg[HEADER + 12..]), (32, 32));
    assert!(s.pending_detail.is_some() && s.viewport.unwrap().covered.is_none());
    assert!(s.tiles.lossy.iter().all(|&b| b));
    assert!(s.detail_edges.is_empty());
    s.record_sent(s.seq, now, overview.frame.msg.len(), Pass::Moving);
    (s, screen)
}

#[test]
fn roaming_cancels_queued_detail_but_retains_the_hint_and_protects_drawn_edges() {
    let now = Instant::now();
    let (mut s, mut screen) = queued_detail(now);
    s.bw_bps = Some(FAST_LINK_BPS);
    assert!(s.next_frame(&screen, now).is_none());
    assert!(s.pending_detail.is_none() && s.viewport.is_some());
    s.ack(s.seq, now);

    // The viewer has not moved. A slower link should immediately use the
    // same hint on the next repaint, without reviving the old payload.
    s.bw_bps = Some(500_000.0);
    s.view.cache = true;
    capture_for(&mut screen, &mut [&mut s], |x, y| [x as u8, y as u8, 124]);
    let moving = s.next_frame(&screen, now).unwrap();
    assert_eq!((moving.pass, moving.factor), (Pass::Moving, 8));
    assert!(s.detail_edges[0] && s.viewport.unwrap().covered.is_some());
    s.record_sent(s.seq, now, moving.frame.msg.len(), moving.pass);

    // A previously cached JPEG of the border cannot finish its repair.
    // Even with a finite budget and a frame in flight, the old drag pulse
    // must no longer defer the background when we roam back to a fast link.
    let hash = cache::hash_tile(&screen.buf, screen.width, screen.height, screen.cols, 0);
    s.tile_cache.put_if_new(hash);
    s.bw_bps = Some(FAST_LINK_BPS);
    s.quality_backoff = 1;
    let repair = s.next_frame(&screen, now + REFINE_AFTER).unwrap();
    assert_eq!(repair.pass, Pass::Refine);
    assert!(repair.frame.exact[0] && repair.frame.drawn[15]);
    assert!(s.detail_edges.is_empty() && !s.tiles.lossy.contains(&true));
}

#[test]
fn paced_detail_is_exact_and_does_not_mark_partial_tiles_sharp() {
    let now = Instant::now();
    let (mut s, screen) = queued_detail(now);
    let due = s.refine_room_at(now).unwrap();
    assert!(due > now);
    assert!(s.next_frame(&screen, due - Duration::from_micros(1)).is_none());
    s.set_viewport(0, s.dims, Some(CENTRE), false, due);
    assert_eq!(s.seq, 2);
    let detail = s.next_frame(&screen, due).unwrap();
    assert_eq!((s.seq, detail.pass, detail.dirty_count), (3, Pass::Refine, 0));
    assert!(s.pending_detail.is_none() && s.viewport.unwrap().covered.is_some());
    let pieces = parts(&detail.frame.msg);
    assert_eq!(pieces.len(), 1);
    let (x, y, w, h, fmt, bytes) = pieces[0];
    assert_eq!((x, y, w, h, fmt), (16, 16, 128, 128, FMT_WEBP));
    let (dw, dh, pixels) = webp_rgba(bytes);
    assert_eq!((dw, dh), (w, h));
    for (i, pixel) in pixels.as_chunks::<4>().0.iter().enumerate() {
        assert_eq!(*pixel, [123, (i / w + y) as u8, (i % w + x) as u8, 255]);
    }
    for t in 0..16 {
        assert_eq!(detail.frame.exact[t], t == 5);
        assert_eq!(s.tiles.lossy[t], t != 5);
    }
    assert_eq!(s.detail_edges.iter().filter(|&&b| b).count(), 8);
}

#[test]
fn cancelling_an_unsent_patch_leaves_ordinary_repair_in_charge() {
    let now = Instant::now();
    for reason in ["pan", "clear", "congested", "generation", "backoff", "slower"] {
        let (mut s, mut screen) = queued_detail(now);
        s.acked = s.seq;
        match reason {
            "pan" => s.set_viewport(0, s.dims, Some([8, 8, 16, 16]), false, now),
            "clear" => s.set_viewport(0, s.dims, None, false, now),
            "congested" => s.congested = true,
            "backoff" => s.quality_backoff = 1,
            "slower" => s.bw_bps = Some(100.0),
            _ => screen.generation += 1,
        }
        assert!(s.next_frame(&screen, now).is_none(), "{reason}");
        assert!(s.pending_detail.is_none());
        assert_eq!(s.seq, 2);
        assert!(s.tiles.lossy.iter().all(|&b| b));
        assert!(s.detail_edges.is_empty());
        let later = now + Duration::from_secs(1);
        for _ in 0..16 {
            let Some(repair) = s.next_frame(&screen, later) else { break };
            assert!(repair.pass == Pass::Refine && repair.dirty_count > 0);
            s.acked = s.seq;
        }
        assert!(!s.tiles.lossy.contains(&true));
    }
    let (mut s, mut screen) = queued_detail(now);
    capture_for(&mut screen, &mut [&mut s], |_, _| [3; 3]);
    assert!(s.pending_detail.is_none());
    assert_eq!(s.next_frame(&screen, now).unwrap().pass, Pass::Moving);
}

#[test]
fn separate_detail_puts_only_complete_tiles_in_the_atlas_and_skips_redundant_edges() {
    let now = Instant::now();
    let (mut s, screen) = queued_detail(now);
    s.view.cache = true;
    s.tile_bytes = Some(4096.0);
    s.acked = s.seq;
    let detail = s.next_frame(&screen, now).unwrap();
    assert_ne!(detail.frame.msg[16] & FLAG_CACHE, 0);
    for t in 0..16 {
        let hash = cache::hash_tile(&screen.buf, screen.width, screen.height, screen.cols, t);
        assert_eq!(s.tile_cache.get(hash).is_some(), t == 5);
    }
    // Keep one frame in flight to exercise the drag hold. Once the queue
    // drains all 15 remaining tiles fit in a single normal repair.
    s.record_sent(s.seq, now, detail.frame.msg.len(), Pass::Refine);
    let at = now + Duration::from_millis(100);
    s.set_viewport(0, s.dims, Some(CENTRE), true, at);
    assert!(s.viewport.unwrap().covered.is_some());
    assert!(s.next_frame(&screen, at).is_none());
    // Allow all three newly exposed photo edges in one repair.
    s.bw_bps = Some(1_000_000.0);
    // Most of the old view is still exact. Crossing one grid line
    // promotes only the newly visible right border during the hold.
    s.set_viewport(0, s.dims, Some([2, 1, 10, 9]), true, at);
    let moved = s.next_frame(&screen, at).unwrap();
    for t in 0..16 {
        assert_eq!(moved.frame.drawn[t], [2, 6, 10].contains(&t));
    }
    s.record_sent(s.seq, at, moved.frame.msg.len(), Pass::Refine);
    // Panning needs no new capture to promote the now-visible pixels.
    s.set_viewport(0, s.dims, Some([12, 12, 16, 16]), true, at);
    assert!(s.viewport.unwrap().covered.is_some());
    assert!(s.next_frame(&screen, at + Duration::from_millis(45)).unwrap().frame.drawn[15]);
}

#[test]
fn no_speculative_patch_on_a_backed_up_or_congested_link() {
    let now = Instant::now();
    let screen = painted(256, 256, |_, _| [0; 3]);
    let mut s = ready(&screen, now);
    s.set_viewport(0, s.dims, Some(CENTRE), false, now);
    let v = s.viewport.unwrap();
    s.tile_bytes = Some(4096.0);
    s.bw_bps = Some(500_000.0);
    assert!(v.candidate(&s, now).is_some());
    s.link_free = Some(now + Duration::from_millis(170));
    assert!(v.candidate(&s, now).is_none());
    s.link_free = None;
    s.congested = true;
    assert!(v.candidate(&s, now).is_none());
    s.congested = false;
    s.quality_backoff = 1;
    assert!(v.candidate(&s, now).is_none());
    s.quality_backoff = 0;
    s.bw_bps = Some(1_000.0);
    assert!(v.candidate(&s, now).is_none());
}

#[test]
fn a_pan_reuses_only_the_last_patch_in_the_same_capture() {
    let now = Instant::now();
    let (mut s, mut screen) = queued_detail(now);
    s.acked = s.seq;
    s.next_frame(&screen, now).unwrap();
    let patch = s.viewport.unwrap().covered.unwrap();
    for cells in [[3, 4, 6, 8], [10, 10, 16, 16], CENTRE] {
        s.set_viewport(0, s.dims, Some(cells), true, now);
        assert_eq!(s.viewport.unwrap().covered, Some(patch));
    }
    // A tiny update still invalidates the optimization. The earlier
    // exact pixels are no longer evidence about this capture.
    capture_for(&mut screen, &mut [&mut s], |x, y| [x as u8, y as u8, if (x, y) == (40, 40) { 4 } else { 123 }]);
    assert!(s.viewport.unwrap().covered.is_none());
}

#[test]
fn a_preview_ack_allows_a_hint_before_the_first_sharp_repair() {
    let now = Instant::now();
    let screen = painted(1537, 913, doc);
    let mut s = session(Quality::Med, false, now);
    s.view.cache = true;
    let preview = s.next_frame(&screen, now).unwrap();
    assert_eq!((preview.pass, preview.factor), (Pass::Fresh, 2));
    s.record_sent(s.seq, now, preview.frame.msg.len(), preview.pass);
    let corner = Some([14, 14, 16, 16]);
    s.set_viewport(0, s.dims, corner, true, now);
    assert!(s.viewport.is_none());

    let at = now + Duration::from_millis(100);
    s.ack(s.seq, at);
    s.set_viewport(0, s.dims, corner, true, at);
    assert!(s.effective_viewport().is_some());
    let repair = s.next_frame(&screen, at).unwrap();
    assert_eq!((repair.pass, repair.factor), (Pass::Refine, 1));
    assert!(repair.frame.exact[repair.total - 1] && !repair.frame.drawn[0]);
    assert!(repair.frame.recalled.is_empty() && s.tiles.lossy[0]);
    assert!(s.pending_detail.is_none() && s.detail_edges.is_empty());
    s.acked = s.seq;
    s.set_viewport(0, s.dims, corner, false, at);
    for _ in 0..screen.rows {
        let Some(rest) = s.next_frame(&screen, at) else { break };
        assert_eq!((rest.pass, rest.factor), (Pass::Refine, 1));
        s.acked = s.seq;
    }
    assert!(!s.tiles.lossy.contains(&true));
}

#[test]
fn viewport_waits_for_this_fresh_picture_even_after_an_old_ack_or_wrap() {
    let now = Instant::now();
    let screen = painted(256, 256, |_, _| [0; 3]);
    for first in [1, u32::MAX - 1] {
        let mut s = ready(&screen, now);
        s.seq = first;
        s.acked = first;
        s.set_viewport(0, s.dims, Some(CENTRE), false, now);
        assert!(s.viewport.is_some());
        send(&mut s, now, 256, Pass::Moving);
        let old = s.seq;
        // A same-size hello forces a replacement picture on the same socket.
        s.dims = (0, 0);
        let fresh = s.next_frame(&screen, now).unwrap();
        assert_eq!(fresh.pass, Pass::Fresh);
        s.record_sent(s.seq, now, fresh.frame.msg.len(), Pass::Fresh);
        s.set_viewport(0, s.dims, Some(CENTRE), false, now);
        assert!(s.viewport.is_none(), "the last picture belonged to the previous view");
        s.ack(old, now);
        s.set_viewport(0, s.dims, Some(CENTRE), false, now);
        assert!(s.viewport.is_none(), "delayed ACK");
        // An ACK for a later draw covers the fresh picture too.
        send(&mut s, now, 300, Pass::Moving);
        s.ack(s.seq, now);
        s.set_viewport(0, s.dims, Some(CENTRE), false, now);
        assert!(s.viewport.is_some());
    }
}

#[test]
fn an_old_repair_waits_for_live_large_motion_even_after_the_drag_limit() {
    let now = Instant::now();
    let screen = painted(256, 256, |_, _| [0; 3]);
    let mut s = ready(&screen, now);
    s.bw_bps = Some(500_000.0);
    let at = now + Duration::from_millis(700);
    s.set_viewport(0, s.dims, Some(CENTRE), true, at);
    s.tiles.lossy[15] = true;
    s.last_large_motion = Some(at);
    let due = at + LARGE_MOTION_REFINE_HOLD;
    assert!(s.next_frame(&screen, at).is_none());
    assert_eq!(s.viewport_deadlines(at).next(), Some((15, due)));
    assert!(s.next_frame(&screen, due).unwrap().frame.drawn[15]);
}

#[test]
fn a_moving_jpeg_cannot_bridge_a_clean_partly_exact_tile() {
    let now = Instant::now();
    let (mut s, mut screen) = queued_detail(now);
    s.acked = s.seq;
    let detail = s.next_frame(&screen, now).unwrap();
    assert_eq!(detail.pass, Pass::Refine);
    let border = 1;
    assert!(s.detail_edges[border] && s.tiles.lossy[border] && !looks_flat(&screen, border));
    s.acked = s.seq;
    s.set_viewport(0, s.dims, None, false, now);
    // Large moving pass, two dirty runs with one unchanged tile between them.
    capture_for(&mut screen, &mut [&mut s], |x, y| {
        let t = y / TILE * 4 + x / TILE;
        [x as u8, y as u8, if t != 1 && t < 8 { 44 } else { 123 }]
    });
    let moving = s.next_frame(&screen, now).unwrap();
    assert_eq!(moving.pass, Pass::Moving);
    assert!(moving.frame.drawn[0] && moving.frame.drawn[2]);
    assert!(!moving.frame.drawn[border], "a clean edge would lose its exact pixels");
    assert!(s.detail_edges[border] && s.tiles.lossy[border]);
    s.acked = s.seq;
    s.bw_bps = None;
    let repair = s.next_frame(&screen, now + Duration::from_secs(1)).unwrap();
    assert!(repair.frame.exact[border]);
}

#[test]
fn photographic_edges_are_budgeted_even_after_zooming_out() {
    let now = Instant::now();
    let screen = painted(2048, 128, |x, y| {
        let mut v = (y * 2048 + x) as u32;
        v = (v ^ (v >> 16)).wrapping_mul(0x7feb352d);
        v = (v ^ (v >> 15)).wrapping_mul(0x846ca68b);
        [(v >> 8) as u8, (v >> 16) as u8, (v >> 24) as u8]
    });
    for zoomed in [true, false] {
        let mut s = ready(&screen, now);
        s.bw_bps = Some(500_000.0);
        s.tile_bytes = Some(500.0);
        s.tiles.lossy.fill(true);
        s.detail_edges = vec![true; s.tiles.lossy.len()];
        if zoomed {
            s.set_viewport(0, s.dims, Some(CENTRE), false, now);
        }
        let mut done = 0;
        for _ in 0..64 {
            let Some(repair) = s.next_frame(&screen, now + REFINE_AFTER) else { break };
            assert_eq!(repair.pass, Pass::Refine);
            assert!(repair.dirty_count > 0 && repair.dirty_count <= 2);
            assert!(repair.frame.msg.len() <= REFINE_MAX_BYTES as usize);
            done += repair.frame.exact.iter().filter(|&&e| e).count();
            s.acked = s.seq;
        }
        assert_eq!(done, 64);
        assert!(!s.tiles.lossy.contains(&true) && s.detail_edges.is_empty());
    }
}
