use super::*;
use crate::screen::Transport;

fn established(screen: &Screen, now: Instant) -> Session {
    let mut s = session(Quality::Med, false, now);
    let initial = s.next_frame(screen, now).unwrap();
    s.record_sent(s.seq, now, initial.frame.msg.len(), Pass::Fresh);
    s.ack(s.seq, now);
    s
}

fn update(s: &mut Session, screen: &mut Screen, data: &[u8], now: Instant) {
    let prev = screen.generation;
    let px = Pixels::bgra(screen.width, screen.height, screen.width * 4, data);
    s.watch_input(screen, &px, now);
    screen.update(px, false);
    s.note_capture(screen, prev);
}

fn paint(buf: &mut [u8], width: usize, r: Rect, value: u8) {
    for y in r.y..r.y + r.h {
        buf[4 * (y * width + r.x)..][..4 * r.w].fill(value);
    }
}

fn draw_lossless(canvas: &mut [u8], width: usize, msg: &[u8]) {
    assert_eq!(msg[0], 1);
    assert_eq!(msg[16] & (FLAG_LOSSLESS | FLAG_COPY | FLAG_CACHE), FLAG_LOSSLESS);
    for (x, y, w, h, fmt, data) in parts(msg) {
        assert_eq!(fmt, FMT_WEBP);
        let (dw, dh, rgba) = webp_rgba(data);
        assert_eq!((dw, dh), (w, h));
        for (i, &[r, g, b, _]) in rgba.as_chunks::<4>().0.iter().enumerate() {
            let off = ((y + i / w) * width + x + i % w) * 4;
            canvas[off..][..3].copy_from_slice(&[b, g, r]);
        }
    }
}

const PANEL: Rect = Rect { x: 0, y: 0, w: 512, h: 512 };
const EDIT: Rect = Rect { x: 889, y: 280, w: 15, h: 19 };

#[test]
fn click_and_displaced_typing_go_first_and_converge_including_tile_seams() {
    for typing in [false, true] {
        let start = Instant::now();
        let mut screen = screen(1024, 576);
        let mut s = established(&screen, start);
        let now = start + Duration::from_secs(1);
        if typing {
            // An ordinary edit teaches the anchor. The parked mouse and
            // the last click are both in the unrelated moving panel.
            let mut pixels = screen.buf.clone();
            paint(&mut pixels, 1024, Rect { x: 865, y: 270, w: 2, h: 15 }, 90);
            update(&mut s, &mut screen, &pixels, start);
            let edit = s.next_frame(&screen, start).unwrap();
            assert!(edit.frame.exact[4 * screen.cols + 13]);
            s.record_sent(s.seq, start, edit.frame.msg.len(), Pass::Moving);
            s.ack(s.seq, start);
            s.focus.input(Input::Pointer { x: 0.1, y: 0.1, down: true }, s.dims, now);
            s.focus.input(Input::Typing, s.dims, now);
        } else {
            s.focus.input(Input::Pointer { x: 0.854, y: 0.51, down: true }, s.dims, now);
            s.focus.input(Input::Pointer { x: 0.2, y: 0.5, down: false }, s.dims, now);
        }
        let mut canvas = screen.buf.clone();
        let mut data = canvas.clone();
        paint(&mut data, 1024, PANEL, 47);
        paint(&mut data, 1024, EDIT, 217);
        // Another edit in the same tile, outside the immediate hit. The
        // entire tile's delta must be reconciled. Alpha is irrelevant.
        data[(291 * 1024 + 919) * 4] = 175;
        data[(301 * 1024 + 936) * 4 + 3] = 255;
        update(&mut s, &mut screen, &data, now);
        let strike = s.first_strike(&screen, now).unwrap();
        let pieces = parts(&strike);
        assert_eq!(pieces.len(), 1);
        let (x, y, w, h, _, _) = pieces[0];
        assert_eq!((x, y, w, h), (889, 280, 31, 19));
        assert!(strike.len() < 512);
        draw_lossless(&mut canvas, 1024, &strike);
        assert_eq!(canvas[0], 0);
        assert_eq!(canvas[(291 * 1024 + 919) * 4], 175);
        s.record_sent(s.seq, now, strike.len(), Pass::Moving);
        let background = s.next_frame(&screen, now).unwrap();
        assert_eq!(background.pass, Pass::Moving);
        assert_eq!(background.dirty_count, 64);
        assert!(!background.frame.drawn[4 * screen.cols + 13]);
        assert!(!background.frame.drawn[4 * screen.cols + 14]);
        let seq = |bytes: &[u8]| u32::from_le_bytes(bytes[1..5].try_into().unwrap());
        assert_eq!(seq(&background.frame.msg), seq(&strike) + 1);
        s.record_sent(s.seq, now, background.frame.msg.len(), Pass::Moving);
        s.ack(s.seq, now);
        let repair = s.next_frame(&screen, now + Duration::from_secs(1)).unwrap();
        draw_lossless(&mut canvas, 1024, &repair.frame.msg);
        assert!(same_rgb(&canvas, &data));
        assert!(!s.tiles.dirty.contains(&true) && !s.tiles.lossy.contains(&true));
        eprintln!(
            "typing={typing} strike {} bytes ({w}x{h}), background {} bytes, 0 wrong RGB pixels",
            strike.len(),
            background.frame.msg.len()
        );
    }
}

#[test]
fn misses_stale_input_connected_motion_and_backlog_keep_the_normal_frame() {
    for case in ["miss", "stale", "motion", "behind", "small", "no input"] {
        let now = Instant::now();
        let mut screen = screen(1024, 576);
        let mut s = established(&screen, now);
        let mut control = established(&screen, now);
        let mut data = screen.buf.clone();
        if case != "small" {
            paint(&mut data, 1024, PANEL, 130);
        }
        if case != "motion" {
            paint(&mut data, 1024, EDIT, 150);
        }
        if case != "no input" {
            let x = if case == "miss" {
                0.66
            } else if case == "motion" {
                0.2
            } else {
                0.87
            };
            s.focus.input(Input::Pointer { x, y: 0.5, down: true }, s.dims, now);
        }
        if case == "behind" {
            s.tiles.dirty[3] = true;
            control.tiles.dirty[3] = true;
        }
        let at = if case == "stale" { now + Duration::from_millis(251) } else { now };
        if case == "miss" {
            let px = Pixels::bgra(screen.width, screen.height, screen.width * 4, &data);
            let began = Instant::now();
            for _ in 0..100 {
                s.watch_input(std::hint::black_box(&screen), &px, at);
            }
            eprintln!("host-only 3x3 hint miss, mean {:?} over 100 searches", began.elapsed() / 100);
        }
        let prev = screen.generation;
        update(&mut s, &mut screen, &data, at);
        control.note_capture(&screen, prev);
        assert!(s.first_strike(&screen, at).is_none(), "{case}");
        assert_eq!(s.next_frame(&screen, at).unwrap().frame.msg, control.next_frame(&screen, at).unwrap().frame.msg, "{case}");
    }
}

#[test]
fn cancelling_pan_scroll_and_capture_never_commit_an_unsent_wave() {
    let start = Instant::now();
    let mut screen = painted(1024, 640, doc);
    let mut s = established(&screen, start);
    let socket = Arc::new(Transport::new(None));
    s.transport = Some(socket.clone());
    s.bw_bps = Some(500_000.);
    s.tile_bytes = Some(1800.);
    s.view.cache = true;
    s.view.strip = true;
    s.tiles.lossy.fill(true);
    let mut canvas = vec![0; screen.buf.len()];
    let mut now = start + Duration::from_millis(150);
    let seq = s.seq;
    s.set_viewport(0, s.dims, Some([0, 0, 4, 4]), true, now);
    s.repair_wave(&screen, now).unwrap();
    assert!(s.repair_wave(&screen, now).is_none());
    s.set_viewport(0, s.dims, Some([12, 12, 16, 16]), true, now);
    assert!(socket.take().is_none());
    assert_eq!(s.seq, seq);
    assert!(s.tiles.lossy.iter().all(|&b| b));
    let size = s.repair_wave(&screen, now).unwrap();
    let taken = socket.take().unwrap();
    assert_eq!(size, taken.len());
    assert!(parts(&taken).iter().all(|p| p.0 >= 768 && p.1 >= 448));
    draw_lossless(&mut canvas, screen.width, &taken);
    // The writer won this race. The pan must account for the claimed wave
    // even when its WaveStarted command is still in the engine mailbox.
    s.set_viewport(0, s.dims, None, false, now);
    assert_eq!(s.seq, seq + 1);
    s.ack(s.seq, now);
    s.repair_wave(&screen, now).unwrap();
    s.cancel_wave(now);
    assert!(socket.take().is_none());
    s.repair_wave(&screen, now).unwrap();
    let mut data = screen.buf.clone();
    paint(&mut data, 1024, Rect { x: 0, y: 0, w: 640, h: 384 }, 27);
    update(&mut s, &mut screen, &data, now);
    assert!(socket.take().is_none());
    assert_eq!(s.seq, seq + 1);
    assert!(s.jpeg_primed.is_empty());
    let motion = s.next_frame(&screen, now).unwrap();
    assert_eq!(motion.pass, Pass::Moving);
    s.record_sent(s.seq, now, motion.frame.msg.len(), Pass::Moving);
    s.ack(s.seq, now);
    now += Duration::from_secs(1);
    let mut waves = 0;
    let mut largest = 0;
    while s.tiles.lossy.contains(&true) {
        let n = s.repair_wave(&screen, now).unwrap();
        assert!(n <= 16 * 1024);
        largest = largest.max(n);
        let msg = socket.take().unwrap();
        draw_lossless(&mut canvas, screen.width, &msg);
        s.commit_wave(now);
        s.ack(s.seq, now);
        waves += 1;
        assert!(waves <= screen.changed.len());
    }
    assert!(same_rgb(&canvas, &data));
    eprintln!("3 withdrawals, 0 stale waves, {waves} final waves, largest {largest} B, 0 wrong RGB pixels");
}

#[test]
fn kernel_samples_ignore_repeats_and_application_limited_drops() {
    let mut s = session(Quality::Med, false, Instant::now());
    s.bw_bps = Some(375_000.);
    let mut info = crate::tcp_tune::Info {
        min_rtt: Duration::from_millis(10),
        rtt: Duration::from_millis(12),
        delivery_rate: Some(100_000),
        app_limited: true,
        ..Default::default()
    };
    s.kernel_sample(info);
    assert_eq!(s.bw_bps, Some(375_000.));
    info.delivery_rate = Some(5_625_000);
    s.kernel_sample(info);
    let first = s.bw_bps.unwrap();
    assert!(first > 375_000.);
    s.kernel_sample(info);
    assert_eq!(s.bw_bps, Some(first));
    info.delivery_rate = Some(80_000);
    info.app_limited = false;
    s.kernel_sample(info);
    assert!(s.bw_bps.unwrap() < first);
}

#[test]
fn motion_recovers_after_a_45_to_3_to_45_mbps_step_even_without_tcp_info() {
    let start = Instant::now();
    let screen = painted(640, 384, doc);
    let mut s = established(&screen, start);
    s.view.auto_scale = true;
    s.bw_bps = Some(5_625_000.);
    s.min_rtt.update(Duration::from_millis(10), start);
    let mut now = start;
    let mut factors = Vec::new();
    let mut sizes = Vec::new();
    let mut restored = now;
    let socket = Arc::new(Transport::new(None));
    s.transport = Some(socket.clone());
    let mut first_full = None;
    for i in 0..90 {
        if i == 60 {
            restored = now;
            // At the step, settled detail competes for the same sender.
            // A fresh capture must win without spending the probe's slot.
            assert!(s.wave_mode());
            s.repair_wave(&screen, now).unwrap();
            s.note_capture(&screen, screen.generation);
            assert!(socket.take().is_none());
        }
        let slow = (10..60).contains(&i);
        let rate = if slow { 375_000. } else { 5_625_000. };
        let rtt = Duration::from_millis(if slow { 100 } else { 10 });
        s.tiles.dirty.fill(true);
        let frame = s.next_frame(&screen, now).unwrap();
        let bytes = frame.frame.msg.len();
        factors.push(frame.factor);
        sizes.push(bytes);
        if i >= 60 && frame.factor == 1 {
            first_full.get_or_insert(now - restored);
        }
        s.note_motion_bytes(frame.factor, bytes, frame.dirty_count);
        s.record_sent(s.seq, now, bytes, Pass::Moving);
        let drawn = now + rtt + Duration::from_secs_f64(bytes as f64 / rate);
        s.ack(s.seq, drawn);
        now = drawn.max(now + Duration::from_millis(100));
    }
    eprintln!("45/3/45 Mbps, {} B full, {} B quarter, first full {first_full:?}", sizes[0], sizes[59]);
    assert!(factors[..10].iter().all(|&f| f == 1));
    assert_eq!(factors[59], 4);
    assert!(sizes[59] < LARGE_FRAME_BYTES);
    assert!(first_full.is_some_and(|d| d <= Duration::from_secs(1)));
    assert!(factors[80..].iter().all(|&f| f == 1));
}

#[test]
fn partial_damage_diagonal_and_an_old_lossy_tile_preserve_exact_pixels_and_the_atlas() {
    let now = Instant::now();
    let mut screen = painted(1024, 576, |_, _| [9, 17, 25]);
    let mut s = established(&screen, now);
    s.view.cache = true;
    let mut data = screen.buf.clone();
    let a = 3 * screen.cols + 13;
    let b = 4 * screen.cols + 14;
    s.tiles.lossy[a] = true;
    let x = 895;
    let y = 255;
    let mut canvas = data.clone();
    // The upper right and lower left pixels of the tight crop did not
    // change. Nor did unreported capture garbage later in the same tile.
    for (x, y) in [(x, y), (x + 1, y + 1), (x + 15, y + 15)] {
        data[(y * 1024 + x) * 4] = 122;
    }
    paint(&mut data, 1024, PANEL, 68);
    let mut px = Pixels::bgra(1024, 576, 4096, &data);
    let damage = [DamageRect { x: 0, y: 0, w: 512, h: 512 }, DamageRect { x, y, w: 2, h: 2 }];
    px.damage = Some(&damage);
    let prev = screen.generation;
    s.focus.input(Input::Pointer { x: 0.87, y: 0.44, down: false }, s.dims, now);
    s.watch_input(&screen, &px, now);
    screen.update(px, false);
    s.note_capture(&screen, prev);
    let msg = s.first_strike(&screen, now).unwrap();
    draw_lossless(&mut canvas, 1024, &msg);
    assert_eq!(parts(&msg)[0].2, 2);
    assert!(same_rgb(&canvas[256 * 4096 + 880 * 4..257 * 4096], &screen.buf[256 * 4096 + 880 * 4..257 * 4096]));
    assert!(s.tiles.lossy[a] && !s.tiles.lossy[b]);
    assert!(s.detail_edges[a] && s.detail_edges[b]);
    let hash = cache::hash_tile(&screen.buf, 1024, 576, screen.cols, a);
    assert!(s.tile_cache.get(hash).is_none());
    // An atlas hit may be a JPEG, so cannot discharge this repair.
    s.tile_cache.put_if_new(hash);
    let background = s.next_frame(&screen, now).unwrap();
    assert!(!background.frame.drawn[a] && !background.frame.drawn[b]);
    s.acked = s.seq;
    let repair = s.next_frame(&screen, now + Duration::from_secs(1)).unwrap();
    assert!(repair.frame.exact[a]);
    assert!(!s.tiles.lossy.contains(&true));
}

#[test]
fn recovery_probe_is_bounded_on_an_unchanged_slow_path_and_respects_explicit_scale() {
    let start = Instant::now();
    let screen = painted(640, 384, doc);
    let mut s = established(&screen, start);
    s.view.auto_scale = true;
    s.bw_bps = Some(375_000.);
    s.motion_bytes = [Some(3500.), Some(570.), Some(50.)];
    s.min_rtt.update(Duration::from_millis(60), start);
    let mut probes = 0;
    let mut last = None;
    for n in 0..32 {
        let now = start + Duration::from_millis(n * 200);
        s.tiles.dirty.fill(true);
        let frame = s.next_frame(&screen, now).unwrap();
        if frame.factor != 4 {
            assert_eq!(frame.factor, 2);
            assert!(frame.frame.msg.len() < 38_000);
            if let Some(previous) = last {
                assert!(now.duration_since(previous) >= Duration::from_millis(800));
            }
            probes += 1;
            last = Some(now);
        }
        let bytes = frame.frame.msg.len();
        s.record_sent(s.seq, now, bytes, Pass::Moving);
        s.ack(s.seq, now + Duration::from_millis(60) + Duration::from_secs_f64(bytes as f64 / 375_000.));
    }
    assert!((1..=8).contains(&probes));
    s.view.auto_scale = false;
    s.view.soft = true;
    s.tiles.dirty.fill(true);
    assert_eq!(s.next_frame(&screen, start + Duration::from_secs(10)).unwrap().factor, 2);
}

#[test]
fn production_sender_orders_the_crop_motion_and_cancellable_repairs_at_half_canvas_scale() {
    let start = Instant::now();
    let mut screen = screen(1023, 575);
    let mut s = session(Quality::Med, false, start);
    s.view.scale = 2;
    s.view.cache = true;
    s.view.strip = true;
    let (tx, rx) = std::sync::mpsc::channel();
    s.tx = Arc::new(move |out| tx.send(out).unwrap());
    let socket = Arc::new(Transport::new(None));
    s.transport = Some(socket.clone());
    let mut stats = Stats::default();
    let pop = || match rx.try_recv().unwrap() {
        Out::Binary(msg) => msg,
        _ => panic!("expected v4 pixels"),
    };
    assert_eq!(Engine::send_frame(&mut s, &screen, &mut stats, start), Some(Pass::Fresh));
    let _initial = pop();
    s.ack(s.seq, start);
    s.bw_bps = Some(375_000.);
    let now = Instant::now();
    s.focus.input(Input::Pointer { x: 1., y: 1., down: true }, s.dims, now);
    let mut data = screen.buf.clone();
    paint(&mut data, screen.width, PANEL, 43);
    paint(&mut data, screen.width, Rect { x: 1017, y: 568, w: 6, h: 7 }, 137);
    update(&mut s, &mut screen, &data, now);
    assert_eq!(Engine::send_frame(&mut s, &screen, &mut stats, now), Some(Pass::Moving));
    let first = pop();
    let bg = pop();
    assert_eq!(u32::from_le_bytes(first[1..5].try_into().unwrap()), 2);
    assert_eq!(u32::from_le_bytes(bg[1..5].try_into().unwrap()), 3);
    assert_eq!(u16::from_le_bytes(first[5..7].try_into().unwrap()), 512);
    let (x, y, w, h, _, data) = parts(&first)[0];
    assert_eq!((x, y, w, h), (508, 284, 4, 4));
    let (_, _, rgba) = webp_rgba(data);
    assert_eq!(&rgba[..3], &[69; 3]);
    assert_eq!(&rgba[rgba.len() - 4..][..3], &[137; 3]);
    s.ack(s.seq, Instant::now());
    let now = Instant::now() + Duration::from_secs(1);
    assert_eq!(Engine::send_frame(&mut s, &screen, &mut stats, now), Some(Pass::Refine));
    assert!(rx.try_recv().is_err());
    assert_eq!(s.seq, 3);
    s.cancel_wave(now);
    assert!(socket.take().is_none());
    assert!(s.tiles.lossy.contains(&true));
}

#[test]
fn waves_sweep_in_scanline_order_and_fit_dense_text_in_one_shot_on_healthy_links() {
    let start = Instant::now();
    let screen = painted(1024, 640, |x, y| if (x / 8 + y / 16) % 2 == 0 { [24, 24, 28] } else { [200, 210, 220] });
    let mut s = established(&screen, start);
    let socket = Arc::new(Transport::new(None));
    s.transport = Some(socket.clone());
    s.min_rtt.update(Duration::from_millis(30), start);
    let now = start + Duration::from_secs(1);

    // Slow link: multiple waves sweep top-to-bottom, not a circle around the cursor.
    s.bw_bps = Some(500_000.);
    s.tile_bytes = Some(1800.);
    s.focus.input(Input::Pointer { x: 0.5, y: 0.5, down: true }, s.dims, now);
    s.tiles.lossy.fill(true);
    s.repair_wave(&screen, now).unwrap();
    let first = socket.take().unwrap();
    let first_y = parts(&first).iter().map(|p| p.1).min().unwrap();
    assert_eq!(first_y, 0);
    s.cancel_wave(now);

    // Healthy 20 Mbps link with compact text tiles: all 160 tiles fit in one wave.
    s.bw_bps = Some(2_500_000.);
    s.tile_bytes = Some(200.);
    s.tiles.lossy.fill(true);
    let bytes = s.repair_wave(&screen, now).unwrap();
    assert!(bytes <= 48 * 1024);
    let _ = socket.take().unwrap();
    s.commit_wave(now);
    assert!(!s.tiles.lossy.contains(&true));
}

#[test]
fn loopback_proxy_tcp_info_does_not_collapse_wave_window_or_pipelining() {
    let start = Instant::now();
    let screen = painted(1024, 640, doc);
    let mut s = established(&screen, start);
    s.bw_bps = Some(1_250_000.); // 10 Mbps
    s.min_rtt.update(Duration::from_millis(55), start);
    s.service_info = Some((
        start,
        crate::tcp_tune::Info {
            rtt: Duration::from_micros(60),
            min_rtt: Duration::from_micros(50),
            delivery_rate: Some(200_000_000),
            ..Default::default()
        },
    ));
    assert!(s.tcp_info().is_none());

    let socket = Arc::new(Transport::new(None));
    s.transport = Some(socket.clone());
    s.tile_bytes = Some(600.);
    s.tiles.lossy.fill(true);
    let now = start + Duration::from_secs(1);
    let first = s.repair_wave(&screen, now).unwrap();
    assert!(first > waves::MAX_BYTES, "expected wave > 16 KiB on 10 Mbps / 55 ms link, got {first} B");
    let _ = socket.take().unwrap();
    s.commit_wave(now);
    // Without acking wave 1 yet, wave 2 should pipeline once wire time elapses.
    let next = now + Duration::from_millis(30);
    let second = s.repair_wave(&screen, next);
    assert!(second.is_some(), "second wave should pipeline within the 55 ms BDP window");
}
