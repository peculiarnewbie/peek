# Peek desktop in Blood

An experimental protocol 4 viewer. The shipping client and both hosts are unchanged.

```sh
# From experiments/blood-app/web with Blood 0.0.28 and Bun on PATH
export BLOOD_JOBS=1
nice blood check && nice blood lint && nice blood test
python3 build.py --compare
./test.sh                           # or input, pixels, cache, preview, selection
./test.sh loads                     # 10 alternating cold/return pairs per condition
./test.sh frames                    # 1080p scroll and video
```

The build pins blood-web at 6c5bf35a. Set `BLOOD_WEB` to that checkout or let it
clone into the ignored `.src`. Serve `../.out/site/` with wasm as
`application/wasm`, forwarding `/ws` and `/api/clip/` to the same machine.
Omit `--compare` for just the stream-first page. Neither host's built-in
asset table serves these additional paths yet.

Tests need Chromium, Firefox, bwrap, OpenSSL, Python and built hosts
`experiments/blood-host/peek-blood` and `target/release/peek`. Set
`PEEK_BUILD_ROOT` if those are in a different checkout. The rig runs one
browser at a time, uses ports 19581 and 19582, fresh configs and the fake
Wayland compositor with /dev/uinput hidden. A loopback relay serves either
page, checks the browser origin and forwards to that rig alone.

## Where things go

- `desktop.blood` owns Stream, Decoder, pooled Frames and effect order.
  `paint.blood` lends image and pixel slices to synchronous browser calls.
  `input.blood` handles focus, layout, gestures and keyboard actions.
  `toolbar.blood` is the blood-web mount above the canvas. Its button
  switches between trackpad and direct touch. The stage accepts
  `peek-monitor` (numeric detail) and `peek-lock` (during a user gesture).
- By default login uses this origin's fragment or `peek-token`. A hosted
  Kit can set `data-machine-id` on the stage before startup. Blood looks up
  both host and token from that one `peek-machines` record. Invalid or missing
  records stop there. The comparison preview only speculates on local pages.
- `desktop.js` is the browser adapter for binary WebSocket, Canvas 2D,
  ImageBitmap, WebCodecs, DOM events, browser storage, clipboard, pointer
  and wake locks. A WebSocket ArrayBuffer needs one copy into reusable wasm
  scratch. Commands use borrowed memory until return, then callbacks carry
  the socket generation. The blood-web runtime mounts separately from paint.
- `tiles.js` provides the worker-only OPFS sync handles and canvas snapshots.
  `tiles.blood` uses peek_stream's PC01 validation, padding, CRC and LRU.
  `early.js` is only in the optional inline comparison. It holds the socket,
  events and JPEG promise for `early.blood`. Replay requires an exact match
  with the live request. Other JS assets are the pinned blood-web runtime.
  TypeScript is test and measurement code only.

## Results

Ryzen 5 5600U, headless Chromium 158, software rendering, Blood host, 1920×1080.
Each row summarizes ten navigations by median. Cold uses a new browser context.
Returning navigates away and back with storage and HTTP cache intact. The
HTML is re-fetched, subresources can be cached. Slow uses CDP's 4× CPU
slowdown, 1.6 Mbit/s down and 150 ms latency. First picture uses a task after
the first animation frame following a desktop canvas write, a presentation
estimate. PSS is the largest renderer after startup.

| Visit | Picture ms | First write ms | Brotli bytes before / total | PSS MiB |
| --- | ---: | ---: | ---: | ---: |
| Shipping cold | 168.6 | 131.5 | 81,791 / 81,791 | 91.2 |
| Blood cold | 126.5 | 96.8 | 156,334 / 156,334 | 78.6 |
| Shipping return | 159.4 | 122.9 | 81,791 / 81,791 | 91.1 |
| Blood return | 113.4 | 83.3 | 617 / 617 | 69.1 |
| Shipping slow cold | 1,299.0 | 1,152.0 | 81,791 / 81,791 | 92.7 |
| Blood slow cold | 1,455.5 | 1,271.6 | 127,837 / 156,334 | 87.6 |
| Shipping slow return | 1,288.3 | 1,147.4 | 81,791 / 81,791 | 92.6 |
| Blood slow return | 701.0 | 569.4 | 617 / 617 | 70.8 |

160 alternating loads across four pages, one socket per load. Worst
unthrottled Blood picture was 140.8 ms. Cold, Blood transfers 74,543 more
bytes than shipping. The extra bytes before dialing contributed to
a 156.5 ms deficit on the slow cold path. On return, shipping downloads its inline
bundle again while the separate wasm and JS stay cached.

Start the stream wasm first, then load the toolbar island while connecting.
Combining both saved 10,746 bytes but delayed the socket, giving 131.5 ms
cold and 1,591.5 ms slow cold. The inline JPEG decoder and socket gave
133.2 and 1,292.3 ms respectively. It won slow cold, but added 52,018
bytes on every visit and took 881.8 ms on slow returns. The default split
won both unthrottled cases and slow returns. OPFS has its own worker wasm.

Brotli bytes count response bodies, excluding headers. The before column uses
the first canvas write and includes partial subresource transfers reported by
CDP. The initial WebSocket exchange added about 4.4 KB. OPFS returns are a
separate HTTPS test. The first visit with saving enabled and the return used
329 and 2.6 KB from the Blood host, 335 and 284 KB from Rust. Both returned
the identical canvas. Rust still sent substantial image data alongside hits.

| 1080p, ms/frame | Shipping | Blood |
| --- | ---: | ---: |
| Scroll, receipt to ACK | 14.2 | 10.2 |
| Scroll, browser CPU | 26.7 | 21.2 |
| Video, receipt to ACK | 23.4 | 21.4 |
| Video, browser CPU | 47.6 | 44.8 |

Two runs in opposite orders, 40 changes each after six warmups. Mean of
the two run medians for receipt to ACK, total browser process CPU divided
by ACKs for CPU cost. 82/81 scroll ACKs including refinements and 80/80
video decodes. Video renderer PSS reached 469/467 MiB.

Full browser suite in about two minutes. 148 full RGBA comparisons against
shipping, after each ACK on identical packets from both hosts, in Chromium
and Firefox 160. Both pages configured H.264 and VP8 on Blood packets.
Rust sent still-image rectangles for motion. First picture, text, scroll,
drag, photo, video, refinement, resize, monitor and reconnect matched.
Input, toolbar focus, pause/resume and 4401/4403/4426 ran on all four pairs.
Chromium also exercised failed video decode and cache return. The gated
preview painted with one socket, one decode and one live ACK.

## CSP

The machine root in `src/server.rs` needs no CSP relaxation. Its
`frame-ancestors` directive is for provider pages. For the hosted policy in
`client/vite.config.ts`, add `'wasm-unsafe-eval'` to `script-src` on both page
and worker responses. Keep self scripts, self workers, inline styles and
self fetches. The existing HTTPS and WSS allowances for *.ts.net cover
paired machines there. Other saved domains need explicit connect-src entries
for their WSS socket and HTTPS clipboard route. Only preview.html uses an
inline script, already permitted by the hosted policy.

## What is missing

- Core's Kit, routing, pairing, plugin tickets, settings migration, per-machine
  overrides, remap and dock UI, stats and provider messages. The stand-in
  reads common stream fields only. A pairing code never becomes a token.
- One fake output. Monitor selection uses a synthetic second hello with a real
  resized frame. No real touch hardware, OS IME, clipboard permissions,
  pointer lock or wake lock verification. Touch, paste, composition and
  visibility are synthetic. The Rust rig disables clipboard because it could
  stall before hello with the fake clipboard enabled.
- No cross-tab OPFS wipe retries or close watchdog. Full canvas snapshots
  cost more memory than cropped ones. No GPU, real WAN or real hosted
  connection measurements. The shipping page includes UI this viewer lacks.
