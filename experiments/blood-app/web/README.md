# Peek in a browser

Blood 0.0.30, Bun and the pinned blood-web checkout. The build clones it
under `../.src`, or set `BLOOD_WEB`. Run these from this directory.

```sh
export BLOOD_JOBS=1
nice blood check && nice blood lint && nice blood test
nice python3 build.py --compare --profile
(cd ../../blood-host && nice bun scripts/embed.ts && nice blood build peek.main -o ./peek-blood --lto=thin)
./test.sh
./test.sh assets docs shots
for host in blood rust; do
  nice bun measure.ts "$host"
  nice bun measure.ts "$host" hosted
  SCENES=10 nice bun measure.ts "$host" frames
done
```

A normal `build.py` produces `../.out/site` for a machine, `../.out/hosted`
for static hosting and `../.out/plugin` for a screen provider’s page.
`--compare` adds the combined wasm and inline preview used in tests.
`--profile` also links named modules for `size.py`. Apply the hosted
`_headers` and `_redirects` files, especially the rewrite of `/screen/*`
to the root. The native blood-web Site build reproduces `/docs/`,
`/changelog/`, their styles and the public metadata files without scripts.
The welcome form is in the HTML before scripts run.

Run any part separately with `./test.sh NAME`. The default runs input,
pixels, cache, preview, selection, flows, provider, controls, screen and codecs.
Use this checkout’s Blood binary. Set `PEEK_BUILD_ROOT` to a checkout
with the Rust release binary, built shipping client and site, and Vite
dependencies. Tests need bwrap, OpenSSL, Python, Chromium, Firefox, zbar
and ImageMagick. The fake compositor uses separate temporary configs
and loopback ports 19581–19589. The sandbox hides uinput. Rust uses
`--no-clipboard` because the fake clipboard can stall before hello.

## Split and browser bindings

The direct page starts desktop.wasm immediately. First frame, rejection
or a 350 ms fallback releases the controls. The hosted app loads the
desktop on connect. On a cold visit with saved machines, list.wasm renders
their cards and real links first. A controlling service worker already
has the interactive app cached, so it skips this step. Both app builds
use the same source. The temporary wasm workspace folds core’s two mode
flags for dead code elimination with `--opt z` and full LTO. The runtime
includes only the DOM kernel from blood-web.

- `desktop.js` bridges binary sockets, canvas, WebCodecs, clipboard images,
  pointers, OPFS deletion and wake locks. VideoFrame goes straight to Canvas
  and closes with its paint batch. `early.js` holds a speculative socket
  and JPEG promise for the preview comparison only.
- `app.js` connects DOM events, browser storage, history, HTTP, timers,
  files, focus, camera, fullscreen, keyboard lock and sandboxed frames.
  `bus.js` carries blood-web broadcasts privately between wasm and JS.
- `codecs.js` draws the codec overlay, switched on in Stats: green H.264,
  cyan VP8, orange moving WebP, blue JPEG, refine and lossless. It draws on
  a canvas of its own, never on `#screen`, and runs nothing while off.
- `tiles.js` owns worker-only synchronous OPFS handles and snapshots.
  `sw.js` uses the shipping service worker for each mode with the hosted
  shell and integrity hashes added at build time. The remaining runtime
  comes from blood-web’s DOM kernel. TypeScript is test code.

## Size

`size.py` matches the function names from a second link with `--symbols`
to the stripped bodies by index. Inlined code belongs to its caller.
The totals exclude body length prefixes. Repeated names can include
different type instantiations and are counted in their own groups.

| Function bytes | Original app | Direct | Hosted |
| --- | ---: | ---: | ---: |
| Core | 398,941 | 238,148 | 379,461 |
| Web Kit and adapters | 46,277 | 62,411 | 52,754 |
| blood-web | 73,430 | 60,428 | 73,436 |
| Closure thunks | 73,432 | 64,003 | 76,078 |
| URL and IDNA | 56,642 | 56,578 | 56,642 |
| JSON | 23,155 | 22,845 | 23,155 |
| Clone, retain, rehome and drop | 23,013 | 21,438 | 22,786 |
| Formatting | 11,316 | 12,102 | 11,316 |
| Other standard library | 118,112 | 113,208 | 118,112 |
| Stream and runtime | 21,409 | 18,933 | 21,133 |
| Total bodies | 845,727 | 670,094 | 834,873 |
| Data section | 115,879 | 110,567 | 114,727 |
| Brotli, whole module | 322,070 | 266,867 | 318,935 |

The old 848,093-byte code section included 63,845 bytes for update,
62,475 for draw and 49,621 for replies. Direct now spends 47,501 on
update, 41,556 on settings, 26,131 on drawing the desktop and 20,012 on
stats. Repeated names outside the compiler glue account for 3,380
bytes, down from 10,564. Distinct specializations can share a name.

Desktop alone costs 110,780 Brotli bytes. With its JS and HTML that leaves
123 KB for all controls to fit in 250 KB, even before optional tile storage
(31,630 bytes). The cold list reuses core storage readers and the Kit in a
separate heap, adding 142,826 bytes through first picture. That duplication
is why we have kept settings, plugins and stats in one interactive module.

## Measurements

Headless Chromium 158, software rendering, fake 1920×1080 output. Medians
of ten alternating pairs, new contexts, service workers bypassed. A task
after the next animation frame following the first canvas write estimates
presentation. Direct bytes count HTTP bodies before that write and through
startup. Hosted counts complete bodies at list layout and presentation.
Neither includes socket traffic. PSS is the largest renderer in MiB.
Slow uses 4× CPU throttling, 1.6 Mbit/s down and 150 ms latency.
All paired CPU, time and memory values are shipping / Blood.

| Direct | Picture ms | Shipping bytes | Blood bytes | PSS |
| --- | ---: | ---: | ---: | ---: |
| Blood cold | 195.9 / 132.4 | 88,895 / 88,895 | 126,848 / 407,241 | 95.4 / 94.6 |
| Blood return | 169.9 / 117.1 | 279 / 279 | 0 / 279 | 82.6 / 82.4 |
| Blood slow cold | 1,311.7 / 1,380.8 | 88,895 / 88,895 | 126,848 / 406,962 | 97.0 / 96.4 |
| Blood slow return | 975.2 / 739.3 | 279 / 279 | 0 / 0 | 83.3 / 83.1 |
| Rust cold | 165.9 / 126.9 | 81,205 / 81,205 | 126,816 / 407,187 | 79.7 / 95.1 |
| Rust return | 160.2 / 107.3 | 81,205 / 81,205 | 10,544 / 10,801 | 67.3 / 83.0 |
| Rust slow cold | 1,117.2 / 1,377.2 | 80,693 / 81,205 | 126,816 / 406,930 | 81.1 / 97.3 |
| Rust slow return | 1,129.3 / 718.4 | 80,693 / 81,205 | 10,544 / 10,544 | 68.4 / 84.2 |

| Hosted | List ms | Click to picture ms | Shipping bytes | Blood bytes | PSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| Blood | 48.3 / 80.9 | 163.7 / 117.5 | 95,694 / 157,361 | 168,287 / 603,505 | 89.4 / 115.2 |
| Rust | 51.0 / 92.0 | 171.5 / 163.3 | 95,694 / 157,361 | 168,287 / 603,505 | 94.7 / 115.5 |

The Blood host serves both direct pages. Shipping uses `--client` with
Brotli 6. Embedded modules use Brotli 11. Both revalidate the HTML. Rust
serves its own shipping page, with no client override. A loopback relay
serves the Blood files for Rust and both hosted sites over the same local
test network. It caches modules for an hour and refetches direct HTML.

On Blood both clients transfer only 279 bytes on a normal return. The
earlier 82 KB shipping cold result used Brotli 11. On Rust, serving the
shipping bundle inside the HTML makes it download again. The relay’s
return-byte advantage comes from caching the modules separately. The
slowest unthrottled Blood picture was 186.5 ms direct and 221.1 ms
from a hosted click.

| Host | Idle % | Scroll ms/ACK | Motion ms/ACK | Idle PSS | Scroll PSS | Motion PSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Blood | 2.2 / 2.0 | 24.2 / 19.4 | 45.1 / 38.4 | 94.6 / 93.3 | 109.8 / 105.6 | 464.1 / 473.5 |
| Rust | 0.5 / 1.7 | 24.9 / 20.4 | 79.8 / 73.6 | 88.1 / 95.1 | 105.9 / 108.6 | 110.1 / 114.2 |

CPU covers the browser process tree, with two seconds idle (% of one core)
and 40 changes per scene after warmup. The video path no longer converts
each decoded VideoFrame to an ImageBitmap. At 1920×1080 H.264 the medians
were 45.5 / 38.4 ms per ACK and 464.7 / 473.5 MiB (9 / 10 runs). One
shipping run switched to 960×540 VP8 at 249.9 MiB. That resolution change
alone is larger than the previous two-run memory gap. Full-size PSS
ranges overlapped. The Blood wasm memories had a median capacity of 3.5
MiB during video. PSS includes the renderer’s canvas and codec allocations.
Rust sent still image rectangles in motion, with no WebCodecs frames.

Chromium 158 and Firefox 160 passed eight flows in total across direct
and hosted modes on both hosts, including downloads and recovery. The four
input runs covered visibility and rejection codes. All 148 whole-canvas
comparisons matched.
Chromium also exercised offline lists, two-tab OPFS removal, nested settings,
the embedded screen with a real Rust provider, and cross-machine echo and
upload for Blood to Blood, Blood to Rust and Rust to Rust.

## CSP

Serve wasm as `application/wasm`. If applying CSP to the machine page, allow
self scripts and workers with `'wasm-unsafe-eval'`, inline styles, self
fetches and frames, the machine's WS or WSS origin, and self, blob and data
images. The hosted policy also permits HTTPS frames and HTTPS/WSS requests
to `*.ts.net` on any port. Add explicit origins for other networks. Only the
comparison preview needs inline script. A provider page needs its parent
allowed by `frame-ancestors`.

## What is missing

- Direct still exceeds 250 KB. Hosted list rendering is smaller, with more
  total bytes through the first desktop. Early list buttons wait for the app.
- [Twelve static comparisons differ](shots/README.md). No plugin development
  shell or interactive copy buttons on the script-free docs. Scanning needs
  BarcodeDetector, as in the shipping client. The test simulates a camera.
- The stats log records all eight event kinds and flushes frames on
  download. Stretch still comes from the half-size flag. OPFS uses full
  canvas snapshots.
  Changing machine identity in another tab reloads the document.
- No hardware input, permission prompt, OS lock, privileged Ctrl+Alt+Del,
  real multi-monitor, GPU, WAN, live update, restart or assistive technology
  verification. Linux only. No deployment.
