# Peek in a browser

Blood 0.0.28, Bun and the pinned blood-web checkout (the build clones it
under `../.src`, or set `BLOOD_WEB`). From this directory run

```sh
export BLOOD_JOBS=1
nice blood check && nice blood lint && nice blood test
python3 build.py --compare
./test.sh                  # input pixels cache preview selection flows provider controls
./test.sh assets shots     # HTTP checks and the independent Solid comparison
nice bun measure.ts        # direct, ten alternating pairs per condition
./test.sh hosted frames    # hosted loads and CPU
./test.sh split            # ten unthrottled visits per build variant
```

Without `--compare`, the build omits the inline preview and combined wasm
comparisons. Serve `../.out/site` with the Blood host's `--client DIR`.
`../.out/hosted` is a static site with hashed assets, a prerendered welcome
page and an integrity-checked offline shell. Apply its `_headers` and
`_redirects`, including the rewrite of `/screen/*` to the root document.
`../.out/plugin` is for a provider's `/p/<name>/` page with a ticket fragment.

Each test part runs separately. Tests need built hosts, bwrap, OpenSSL,
Python, Chromium, Firefox and zbar. The compositor runs in isolation, with
fresh configs, loopback ports 19581–19587 and no host uinput. The Rust rig
disables the fake clipboard because it can stall before hello. Set
`PEEK_BUILD_ROOT` for hosts and client dependencies in another checkout.
`assets` uses this worktree's Blood binary. `shots` uses ImageMagick and the
client's Vite dependencies. `hosted` also needs the built shipping site in
`client/.cloudflare/output/v0/workers/default/assets`.

## Split and browser bindings

The machine page starts desktop.wasm before it imports the app, even for a
returning browser. First frame, rejection or a 350 ms fallback releases the
controls. The hosted list loads the app first, then imports the desktop on
connect. Both use the same Kit, core and stream. The build uses `--opt z`,
full LTO and blood-web's DOM kernel without motion, HMR or network packages.

- `desktop.js` lends buffers to wasm, owns the socket, Canvas, WebCodecs,
  clipboard images, pointer events and wake lock. `early.js` holds a speculative
  socket and JPEG promise only for the preview comparison.
- `app.js` bridges DOM events and browser resources including history, fetch,
  aborts, files, focus, storage, camera, fullscreen, keyboard lock and frames.
  `bus.js` connects private effects to blood-web's broadcast ABI without
  putting credentials on the DOM event bus.
- `tiles.js` owns worker-only OPFS handles and snapshots. `sw.js` is the
  shipping service worker for each mode, with hosted wasm and shell entries
  added at build time. The other JS is the pinned blood-web runtime.
  TypeScript and the Vite fixture are test code.

## Results

Headless Chromium 158, software rendering, Blood host, fake 1920×1080 output.
Medians of ten alternating visits. Picture approximates presentation with
a task after the next animation frame following a canvas write. Bytes count
Brotli response bodies before the first write and through startup, excluding
WebSocket traffic. PSS is the largest renderer. Slow means 4× CPU throttling,
1.6 Mbit/s down and 150 ms latency.

| Direct | Shipping ms | Blood ms | Shipping bytes | Blood bytes | PSS MiB, shipping / Blood |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cold | 177 | 121 | 82,342 / 82,342 | 125,773 / 460,993 | 95 / 97 |
| Return | 164 | 105 | 82,070 / 82,070 | 10,530 / 10,809 | 83 / 85 |
| Slow cold | 1,280 | 1,374 | 82,342 / 82,342 | 125,773 / 460,714 | 97 / 99 |
| Slow return | 1,263 | 715 | 82,070 / 82,070 | 10,530 / 10,530 | 83 / 86 |

| Hosted (cold) | List ms | Click to picture ms | Bytes at list / picture | PSS MiB |
| --- | ---: | ---: | ---: | ---: |
| Shipping | 50 | 169 | 95,694 / 157,361 | 92 |
| Blood | 115 | 113 | 346,680 / 461,671 | 112 |

The slowest unthrottled Blood visits in those runs took 132 ms direct
and 141 ms from the hosted click. Shipping / Blood CPU was 2.7 / 1.5% of one core idle,
28.2 / 22.2 ms per ACK scrolling, 40.6 / 46.8 ms per ACK with video.
Renderer PSS while scrolling was 110 / 104 MiB and with video 364 / 465 MiB.
Shipping's video samples varied from 252 to 475 MiB.

After the last small dialog and CSS edits, a separate ten-load comparison
gave cold / return medians of 124 / 109 ms split, 126 / 116 ms combined,
141 / 121 ms inline preview and 177 / 169 ms shipping. The split build
used 125,787 of 461,123 bytes before painting cold, compared with 398,518
of 411,784 combined and 177,936 of 513,272 preview. The slowest split
picture was 153 ms. The split saves startup bytes at a cost in total bytes.

The relay bypasses service workers for timing, refetches HTML and caches
modules for an hour. Shipping embeds its code in HTML. Much of the return
advantage comes from that cache policy. The actual Blood host revalidates
assets with weak ETags and can return 304. The hosted test seeds one paired
machine, measures its link after layout and clicks it. CPU uses the whole
browser process tree, two alternating runs of 40 updates per scene.

Chromium 158 and Firefox 160 passed direct and hosted sessions on both hosts.
The pixel rig compared 148 whole desktop canvases, including H.264 and VP8
on Blood, and still rectangles on Rust. Chromium checked offline startup,
OPFS removal across tabs and provider pages. The Rust host completed
cross-machine echo and file upload. The Blood host omits operation labels,
so the client rejects that catalog before approval. See [the visual
comparison](shots/README.md) for the UI differences.

## CSP

Serve wasm as `application/wasm`. If applying CSP to the machine page, allow
self scripts and workers with `'wasm-unsafe-eval'`, inline styles, self
fetches and frames, the machine's WS or WSS origin, and self, blob and data
images. The hosted policy also permits HTTPS frames and HTTPS/WSS requests
to `*.ts.net` on any port. Add explicit origins for other networks. Only the
comparison preview needs inline script. A provider page needs its parent
allowed by `frame-ancestors`.

## What is missing

- Some toolbar, settings, keyboard, dialog and provider layouts differ.
  No nested settings frame, plugin development shell or separate docs and
  changelog build. The embedded screen test intercepts the socket constructor.
- Permission prompts, real cameras, touch hardware, system IMEs, OS key locks,
  privileged Ctrl+Alt+Del, real multi-display selection, updates and restarts
  have no end-to-end verification. The scanner requires BarcodeDetector.
- Frame samples cross wasm heaps once per second, so a download can miss the
  current partial second. Stretch uses the half-size flag. The event log covers
  open, close and hello. OPFS still uses full canvas snapshots.
- Some browser policy remains in JavaScript, including capture gestures,
  storage invalidation and clear retries. A changed machine identity reloads
  the document. Tests use loopback and a fake compositor, without WAN or GPU
  measurements. No assistive technology audit.
