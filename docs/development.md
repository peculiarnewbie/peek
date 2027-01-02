# Architecture, Building & Releasing

## How peek works

- **Capture:** DXGI Desktop Duplication on Windows; `wlr-screencopy` on Linux Wayland. Capture runs only while a viewer tab is open and visible, and releases after 5 s of idle (zero idle CPU).
- **Diff:** the screen is split into 64 px tiles; changed tiles merge into dirty rectangles, with scroll detection to copy moved regions instead of re-encoding them.
- **Adaptive encode:**
  - **Still / text / UI:** lossless WebP for flat/text tiles (exact on the first frame, ~240 B per typed character) and JPEG for photos/gradients; soft moving regions sharpen once still.
  - **Sustained motion (video, games):** switches automatically to inter-frame **H.264** (Windows Media Foundation hardware/software MFT, Linux VA-API, or pure-Blood Constrained Baseline H.264) or pure-Blood **VP8**, with moving lossy WebP (pure-Blood SIMD encoder) for smaller animations.
  - **Audio:** opt-in 48 kHz stereo **Opus** desktop loopback (WASAPI shared-mode loopback on Windows with statically linked `libopus 1.5.2`; PipeWire/PulseAudio `@DEFAULT_MONITOR@` on Linux). Zero capture threads or CPU while muted.
- **Backpressure:** the viewer acknowledges frames after drawing and the host bounds in-flight frames and adapts quality/bitrate to measured link bandwidth, RTT, and any user-configured bandwidth cap.
- **Input & clipboard:** normalized pointer coordinates and physical key codes (`SendInput` on Windows; virtual pointer + `uinput` + virtual keyboard on Wayland). Bidirectional text (up to 1 MB) and PNG/bitmap image (up to 8 MB) clipboard sync.

## Repository layout

```
experiments/blood-host/     Primary host, written in Blood (HTTP/WS, capture, pure-Blood WebP/VP8/H.264/JPEG, Opus audio, plugins, install/service)
experiments/blood-app/      Primary web client, written in Blood + WASM (core/, stream/, web/)
docs/                       Setup, development, provider/plugin/page protocol docs
sdk/                        Plugin SDKs (JS, TS, Python)
examples/provider/          Example providers (hello, Drop, Snapshots)
bench/                      First-frame latency benchmark (bench/first-frame.ts)
src/, apps/, client/        Legacy Rust host, built-in apps, Solid client & TanStack Start hosted site
android/                    Android companion apps
npm/, scripts/              npm package wrapper and release scripts
```

## Building the Blood host & client

Requirements: [Blood](https://github.com/anomalyco/blood) **0.0.30**, LLVM (`clang`, `lld-link`, `wasm-ld`), [Bun](https://bun.sh), Python 3, Git (and Visual Studio Build Tools + Windows SDK on Windows; see [experiments/blood-host/WINDOWS.md](../experiments/blood-host/WINDOWS.md)).

```sh
# 1. Build the Blood web client (writes experiments/blood-app/.out/site & hosted)
cd experiments/blood-app/web
python build.py

# 2. Build the `plugin dev` preview page
cd ../../../client
bun install && bun run build:plugin-dev

# 3. (Windows only) Build static vendored libopus (+ libvpx) under vendor/
cd ../experiments/blood-host
python scripts/win-codecs.py

# 4. Embed assets, test, and build the host binary
bun scripts/embed.ts
blood test
blood build --release --lto=thin -o peek        # peek.exe on Windows
```

## Running an isolated test host

Always use a dedicated `PEEK_CONFIG_DIR` and port so you don't collide with an installed peek:

```sh
PEEK_CONFIG_DIR=$(mktemp -d) ./peek --view-only --no-clipboard --bind 127.0.0.1 --port 9320
```

## Benchmarking first-frame latency

```sh
bun bench/first-frame.ts ws://127.0.0.1:9182/ws 20 [token]      # cold (waits 5 s idle release)
bun bench/first-frame.ts ws://127.0.0.1:9182/ws 20 --warm       # warm (back-to-back)
```

Typical medians (1920×1080 / 1920×1200): **~12–22 ms** local, **~125–150 ms** over Tailscale (hard limit: < 500 ms click-to-first-frame).

## Legacy Rust host & hosted site dev

The Rust host (`cargo build --release`, `cargo test`) and TanStack Start hosted site (`cd client && bun run dev:hosted`) still live at the repo root while the Blood migration settles:

- Hosted site deploy: `cd client && bun run deploy:hosted` (configure worker/domain in `client/cloudflare.config.ts`).
- Live client dev tunnel: `cd client && npm run dev:tunnel` (`https://dev.peek.peculiarnewbie.com`, trusted by `--channel next` hosts).
- Release scripts: `node scripts/npm-release.mjs [--stage]`, `node scripts/github-release.mjs --skip-build`, `node scripts/nightly.mjs`.
