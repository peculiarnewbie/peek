# peek's host in Blood

A protocol 4 host written in [Blood](https://github.com/anomalyco/blood)
0.0.30. It is `peek 0.6.0-blood.1`: installed, it takes the place of the Rust
host, with the same names, folders and port
([below](#in-place-of-the-rust-host)). It embeds the [Blood browser client](../blood-app/web/README.md).
It supports Linux (Wayland `wlr-screencopy` on niri, sway and others)
and has a Windows implementation (DXGI Desktop Duplication + GDI fallback, `SendInput`,
Win32 clipboard, native vitals/power/files/processes, logon task + firewall
install, self-update).

```
export BLOOD_JOBS=1
cd experiments/blood-app/web
nice python3 build.py
cd ../../../client
bun install && nice bun run build:plugin-dev
cd ../experiments/blood-host
nice bun scripts/embed.ts
nice blood build peek.main -o ./peek --lto=thin

# Cross-emit Windows MSVC LLVM IR + turnkey bootstrap.ps1 (builds peek.exe with clang.exe):
blood build peek.main --target x86_64-pc-windows-msvc --emit ir -o /tmp/peek-win-ir
```

Run the embed step before compiling or testing a fresh checkout. It bundles
the plugin templates and SDKs for `plugin init` and writes
the ignored `c/embedded_data.inc` with the machine page, its six modules,
PWA files, page SDK, plugin manager, Files and Processes pages, and the `plugin dev` page
from `client/dist-plugin-dev`. Rebuild
the client, regenerate the include and relink after changes. Brotli and
gzip are generated at build time where smaller. Identity requests inflate
the stored gzip when needed. The six modules use a single content-hashed
directory with immutable one-year caching, including both sides of the
app/desktop import cycle. The other client files revalidate with ETags.

`--client DIR` accepts either `../blood-app/.out/site` or a shipping
`../../client/dist`. Disk overrides have unversioned URLs, ETags and
startup compression. The binary links only `libc.so.6` on Linux and loads
optional codec libraries lazily via `dlopen` (`libavcodec`/`libavutil`
for hardware H.264 by VA-API `h264_vaapi`, and nothing else) — zero vendored C codec
libraries, zero hard codec `.so` dependencies and zero GPL code. Software H.264, VP8 video, WebP, JPEG and Brotli are pure Blood. It
listens on `0.0.0.0:9182`, as the Rust host does (or IPv6 such as `--bind ::1` / `--bind ::`),
and answers only private, loopback and Tailscale addresses. It
handles `SIGINT`/`SIGTERM` cleanly (releasing held keys/buttons and stopping
all providers), and stores its token in `$XDG_CONFIG_HOME/peek`, `~/.config/peek` or
`PEEK_CONFIG_DIR`. Give a test host a `PEEK_CONFIG_DIR`, a `--bind 127.0.0.1` and a `--port` of its own.

`--fps N` caps capture at 1–240 frames per second (default 60). `--verbose`
logs input events and throughput. `--log FILE` appends host diagnostics to a
file. Use `peek logs [-n LINES] [-f]` for the latest messages on the
running host (50 by default, up to 1,000) and to follow new ones.

`--web ORIGIN` lets a page from elsewhere pair and connect (`--web none`
refuses them all). By default stable and next are allowed, with the build’s
channel first. Next builds also allow the dev site. `--no-clipboard` leaves the clipboard alone, `--version`
prints the version. `./peek pair [--serve-port 443|8443|10000]` sets up
Tailscale Serve when Tailscale is up and prints a code and link for a new
browser (starting the host in place if none is running yet), `clients` lists
the paired ones, `unpair ID` removes one.
`install [--defaults] [FLAGS...]` copies the binary to
`$XDG_DATA_HOME/peek/peek` and installs a `peek.service`
systemd user unit (keeping prior flags unless new ones or `--defaults` are
given), `uninstall` removes both and reminds if Tailscale Serve still forwards
to its port. `update [--channel blood|stable|next] [--check] [--no-restart]
[--rollback]` downloads and verifies a release (`version.json` +
`SHA256SUMS` + `--version`), swaps atomically with `.prev` rollback, and asks
a running installed host to update and restart in place; `restart`
restarts a running host in place. See [updates](#updates).
Use `plugin init NAME [--dir FOLDER] [--lang js|ts|py]` to create a sample
plugin. `plugin check [FOLDER] [--about FILE] [--json]` checks its manifest
and optional saved provider announcement without running it.
`plugin dev [FOLDER] [--view-only]` runs one trusted plugin with a live
preview of its card, page and Stats line, on `127.0.0.1` and any free port
(or `--port PORT`). It prints the link to open. An edit to the page reloads the page; any
other starts the provider again. Files in `.git`, `node_modules`,
`__pycache__` and `target` are not watched. The plugin's data goes in a
temporary folder, removed on Ctrl+C, and nothing installed is touched.
`--view-only` (or `PEEK_VIEW_ONLY=1`) locks the preview to view-only.
`plugin list|on|off|add|update|link|remove|remote-install` and
`provider add NAME -- COMMAND…|remove` manage the programs beside it, as
`peek`'s own commands do.

## What it does

- Picture: capture with damage, 64-pixel tiles, rotated/flipped monitors
  (`wl_output::transform` 0..=7 + `y_invert`), JPEG and lossy VP8 WebP
  (`webp=1`, encoded in pure Blood) for motion, exact palettes (deflate level 4) and
  lossless WebP for text and flat areas, a sharp pass once a tile is still,
  and warm pre-encoded single-rect previews (`seq=1`, compatible with the
  client's speculative instant boot) kept ready when idle.
- Little traffic: 1D vertical scrolls and 2D window drags / pans sent as
  canvas copies (`FLAG_COPY`), tiles seen before recalled from the viewer's
  cache, the JPEG header sent once, viewport hints (`viewport: 2`) sharpening
  the visible zoomed area first on slower links, and hybrid hot-region
  inter-frame video (`FMT_VIDEO = 4`: for H.264 Constrained Baseline `vid=2`
  hardware first, VA-API `h264_vaapi` or Media Foundation, and the encoder in
  pure Blood where there is none or it fails,
  or VP8 `vid=1` in pure Blood + browser WebCodecs / Android `MediaCodec`) with
  live `link.bps` bitrate capping and hot-box resize hysteresis while static
  UI stays lossless/cached.
- Return visits: a browser set to keep tiles on disk gets back what it has of
  the first picture, sharp, for four bytes a tile, and only the rest is sent.
  Only exact pixels go into the file. A refined JPEG can still be reused
  at matching quality in the in-memory cache.
- Slow links: paces frames by what the viewer has received, measures the link
  and lowers the quality of motion (and video bitrate ceiling) until it fits,
  as `src/engine.rs` does.
- Networking & assets: IPv4 and IPv6 (`::1`, `::`, ULA/Tailscale `fc00::/7`,
  link-local `fe80::/10`, IPv4-mapped `::ffff:...`), Brotli, gzip, wasm MIME and
  conditional GETs for client files.
- Several monitors and viewers, with quality, scale, frame limit and bandwidth
  cap each. A viewer sets them in the query or a `cfg` message: `q` is a name
  (`lowest`, `low`, `med`, `high`) or a number from 20 to 85 for what moves,
  and `bw` is the most to send in kbit/s, 0 for no cap. Other hosts pass over
  `bw` and a `q` that is a number.
- Mouse, wheel and keys, let go of when a viewer leaves. Typing text (phone
  keyboards) whatever the layout here.
- Clipboard both ways, text and images.
- Providers, plugins, and cross-machine operations (`docs/providers.md`,
  `docs/frames.md`): started with the host, restarted when they end, with
  their cards, pages, sockets, downloads, settings, plugin fetching from local
  folders / HTTPS git / npm (`plugin add`, `plugin update`,
  `plugin remote-install on|off`, browser `inspect`/`install`/`update`), and
  cross-machine browser-mediated operations (`POST /api/operations/{name}` and
  streamed disk-backed `POST /api/operations/{name}/file` up to 64 MiB with
  one-use grants, concurrency cap, and temp-file cleanup). Four built-in apps
  come with it: `vitals` (on by default), `power`, `files`, and `processes`
  (off until turned on, with embedded HTML pages at `/p/files/` and
  `/p/processes/`), matching Rust's on Linux.
- Pairing codes and one token per browser, beside the `Origin` and
  private-address rules of `src/server.rs`, plus Tailscale Serve discovery,
  automatic `tailscale serve --bg` setup (`--serve-port`), hosted/own/LAN
  pairing links, and `X-Forwarded-For` client IP logging behind Serve.
- Autostart install/uninstall (`peek install` / `uninstall`) on Linux via a
  `peek.service` systemd user unit, preserving flags across reinstalls.
- Self-update from the `blood` channel, rollback and in-place `execve` restart (`peek update`,
  `peek restart`, `POST /api/update`, `POST /api/restart`), verifying
  `SHA256SUMS` and `--version` before swapping.
- Windows support (`win.blood` + `c/win_platform.c`, wired under
  `Ffi.windows` in `package.blood` and across `server`, `film`, `pipe`,
  `provider`, `plugins`, `vitals`, `power`, `files`, `processes`, `install`,
  `update`, and `tailscale`): DXGI Desktop Duplication + GDI first-frame
  fallback, input-desktop following (lock screen / UAC), elevation detection
  (`blocked`) and `sas.dll` Ctrl+Alt+Del, `SendInput` mouse/scancode/VK/Unicode
  typing, cursor shape sync, Win32 clipboard, JobObject-supervised child
  providers, native vitals (`GetSystemTimes`/`GlobalMemoryStatusEx`), power
  (S3/Modern standby, wake timers, `GetAdaptersAddresses`, UDP WoL), processes
  (`NtQuerySystemInformation`/`TerminateProcess`), elevated PowerShell logon task
  and firewall setup, detached self-update restart, and Tailscale discovery. Cross-target
  LLVM IR emission (`--target x86_64-pc-windows-msvc --emit ir`) compiles cleanly
  into 73 shards + `bootstrap.ps1` with zero reachable Linux-only symbols.
  Built and run natively too: see [Windows](#windows) for what does not work yet.
- Lets go of the capture 5 s after the last viewer, and finds the compositor
  again after it restarts.

## In place of the Rust host

`peek install` over a Rust `peek` takes that install over: same executable,
unit, service or task, firewall rule, config folder and log. With no flags it
keeps the ones of the last install, read from the unit, the service or the
task itself. Everything in the config folder stays: `token`, `host-id`,
`local-secret`, `clients.json`, `plugins.json`, `providers.json`, `plugins/`
and `plugin-data/`. Browsers stay paired and the machine keeps its place in
their lists. Only open provider pages need loading again.

| | Linux | Windows, service | Windows, logon task |
|---|---|---|---|
| executable | `$XDG_DATA_HOME/peek/peek` (`~/.local/share`) | `%ProgramFiles%\peek\peek.exe` | `%LOCALAPPDATA%\Programs\peek\peek.exe` |
| config | `$XDG_CONFIG_HOME/peek` (`~/.config`) | `%ProgramData%\peek` | `%APPDATA%\peek` |
| started by | `peek.service`, a user unit | service `peek` | task `peek` |

On Windows, run the new `peek.exe install` from where it was downloaded. It
keeps the kind that is installed: `--service` and `--task` choose one, and
also keep the flags. The installer takes over the service's folders only if none but
administrators could have written there. It then closes `%ProgramData%\peek`
to everyone else, so unlike with the Rust host, `peek pair` and the other
commands for the service need an elevated terminal.

To go back, run `peek install` from a Rust build, or
`peek update --channel stable` with a release that is published there.

## Updates

An installed host looks for a new version 30 seconds after it starts and
every 6 hours, and a browser can ask it to update, as with the Rust host. All
of that, and `peek update` with no `--channel`, uses the `blood` channel: the
rolling GitHub prerelease tagged `blood`, at
`https://github.com/peculiarnewbie/peek/releases/download/blood/`. It holds
what a nightly does: `version.json`, `SHA256SUMS`, and `peek-win32-x64.exe`,
`peek-linux-x64` and `peek-linux-arm64` as far as they are built. Each
binary's `--version` must print `peek ` and the version in `version.json`, so
change `VERSION` in `update.blood` for each one.

`--channel stable` and `--channel next` install the Rust host's releases, which then
follow their own channel. `PEEK_UPDATE_URL` (HTTPS, or a local test server)
stands in for every channel, and `PEEK_UPDATE_TARGET` for the installed file.

## The files

`main` (flags, commands, token) → `server` (the loop: one thread on epoll,
warm preview cache, Brotli/gzip assets) → `client` (what one viewer is owed,
viewport hints, smoothed hot-region video tracker), `link` (pacing and
quality), `cache` (tiles the viewer has, in memory and on disk), `film` (the
capture buffers, mapped once and read in place), `screen` (changed tiles,
rotated monitor orientation, 1D scrolls and 2D window-drag copies), `frame`
(encoding on a thread pool, single-rect warm previews), `jpeg` (the encoder
for motion), `webp` + `vp8_enc` + `vp8_tables` (lossy VP8 WebP for motion in pure Blood with SIMD, no `libwebp`), `vp8_video` (VP8 inter-frame video
on the same parts: motion search, rate control and the decoder's own picture, no `libvpx`; `vp8_check` is the plain decoder its tests compare with),
`video` (the streams: VP8 by `vp8_video`, H.264 by hardware, VA-API loaded via `dlopen` or Media Foundation, and otherwise by `h264_enc`, with live `link.bps` capping), `h264_enc` + `h264_tables` (software H.264 Constrained Baseline with CAVLC
in pure Blood with SIMD, on the parts of `vp8_video`; `h264_check` is the plain decoder its tests compare with), `wayland` + `wire` (the compositor, with no libwayland),
`seat` (its clipboard and virtual keyboard), `clipboard`, `keys` (uinput),
`win` + `c/win_platform.c` (Windows DXGI/SendInput/clipboard/install layer),
`pairing`, `tailscale` (Tailscale Serve and LAN discovery), `install` (systemd
user unit and binary copy), `update` (channel downloads, SHA-256 verification,
atomic swap/rollback and `execve` restart), `http` (IPv4/IPv6 rules, Brotli,
CORS), `chunks` and `ws` (all three over the parsers in Blood's `http`
package, which touches no socket here), `plugins` (catalogue, fetching, staging, settings),
`check_plugin` and `scaffold` (`plugin check` and `plugin init`), `dev` and
`watch` (`plugin dev`: its server, and what changed in the folder), `operations`
(cross-machine grants and validation), `provider` (one running provider),
`pipe` (framed IPC), `pages` (provider/operation HTTP & WebSocket routing),
`vitals`, `power`, `files`, and `processes` (built-in providers), and `sys` (C syscalls).

## Tests

```
nice blood check && nice blood lint && nice blood test    # 215 tests, and 3 more on Windows
nice bun tests/start.ts [OLD_BINARY]  # ten interleaved starts per build
nice bun tests/e2e.ts [PART...]       # serial, parts named at the end
bun tests/ops.ts [PART...]    # install, tailscale, update (isolated fakes)
bun tests/features.ts         # IPv6, Brotli, cross-machine operations, plugin fetching
bun tests/bandwidth.ts        # H.264 vs VP8 vs WebP vs JPEG (PEEK_TEST_VAAPI=1 for VA-API)
bun tests/compare.ts          # beside target/release/peek, a minute
cc -O2 tests/vaapi_rate.c -o /tmp/vaapi_rate && /tmp/vaapi_rate  # VA-API bitrate at 24, 30 and 60 fps
python3 tests/twins.py        # vitals and power, beside Rust's
bun ../../bench/plugin-dev.ts ./peek  # plugin dev, the same test as Rust's
```

`e2e.ts` uses the real client in headless Chromium and a socket of its own,
against a fake compositor. The browser, operations and features suites
run hosts with `/dev/uinput` hidden by bwrap. `ops.ts` runs against fake `systemctl` and
`tailscale` scripts on `PATH`, temporary `HOME`/`XDG_*`/`PEEK_CONFIG_DIR`
folders, and a local mock release server. `twins.py` has a network of its own,
for the wake packets. Keys are therefore not tested end to end.

## What is missing

On Windows, see [the first run there](#windows). This integration was otherwise exercised on Linux with a fake compositor. The screen-plugin test
uses the Rust screen provider inside the sandbox. No physical display,
real input device, live Tailscale configuration, autostart or system update
was used. Browser gaps and the client size breakdown are in the
[web report](../blood-app/web/README.md).

## Measured

The x86-64 Linux binary with thin LTO grew from 2,783,616 to 3,546,184
bytes. Median startup fell from 28.2 to 7.7 ms over ten alternating starts
per binary. The new binary serves precompressed files and no longer
compresses the main page on startup. The timing includes bwrap, token
creation in an empty configuration directory and a loopback discovery
request polled every 2 ms.

The embedded page passed the Linux browser and protocol suite (67 checks).
The isolated operations and features suites passed 33 and 23 checks.
The browser also completed cross-machine echo and file upload from Blood
to both Blood and Rust, with operation labels preserved.

2026-12-28, Blood 0.0.23, Ryzen 5 5600U (Radeon Renoir VCN), over loopback, `tests/compare.ts`:
1920×1080, with what the client asks for (`auto=1`). CPU and bytes are for
each frame sent.

| | Rust | Blood |
|---|---|---|
| first frame, cold | 21.1–21.2 ms, 64 KB | **12.9–14.4 ms**, 62 KB |
| first frame, warm | 0.8 ms (max 1.2 ms) | **0.5 ms** (max 0.8 ms) |
| still picture | 0 % CPU | 0 % CPU |
| photo moving, 60 Hz | 17.1 ms CPU, 162.6 KB | **8.2 ms CPU, 49.1 KB** |
| text scrolling, 60 Hz | 7.8 ms CPU, 6.2 KB | **2.9 ms CPU, 6.1 KB** |
| typing | 1.0 ms CPU, 0.4 KB | **0.5 ms CPU, 0.4 KB** |
| photo moving, 4 Mbit/s | 57 frames/s, 8.9 KB | **60 frames/s, 6.4 KB** |
| memory, most | **34 MB** | 41 MB |

On a 1920×1080 non-translational animated video scene (`tests/bandwidth.ts`):
- **JPEG (`webp=0, vid=0`)**: 520.0 KB/frame (11.2 ms CPU)
- **Lossy WebP (`webp=1`)**: 278.5 KB/frame (64.0 ms CPU), measured with the former `libwebp` encoder
- **Hybrid VP8 (`vid=1`)**: 53.1 KB/frame (31.2 ms CPU) — 9.8× smaller than JPEG, measured with the former `libvpx` encoder
- **Hybrid H.264 (`vid=2`, software)**: 86.9 KB/frame (34.4 ms CPU) — 6.0× smaller than JPEG, measured with the former `libopenh264` encoder
- **Hybrid H.264 (`vid=2`, VA-API `h264_vaapi` hardware)**: **43.3 KB/frame (8.8 ms CPU)** — **12.0× smaller and lower CPU than JPEG**, decoded live in Chromium WebCodecs (`avc1.42E01F`) with zero errors

Before the exact-only file cache change, a return visit in Chromium with tiles kept on disk, a page of text with a photo
on it. The times are from opening the page, over loopback, where bytes are free:

| | Rust | Blood |
|---|---|---|
| nothing changed | 283 KB: blurry at 147 ms, sharp at 206 ms | 2 KB: sharp at 177 ms |
| one small change | 286 KB: blurry at 147 ms, sharp at 212 ms | 6 KB: first picture at 176 ms, complete at 181 ms |

## Windows

The Windows logon task and firewall rule are both named `peek`.
The task runs `%LOCALAPPDATA%\Programs\peek\peek.exe` at the
user's highest available level with `--detach` and a log under
`%APPDATA%\peek`. Give host flags after `install`. Reinstalling keeps the
flags on the task's command line. Use `install --defaults` to discard them.
Uninstall leaves the profile and log intact. If an install fails, what ran
before is started again.

On Windows, use `peek install --service` to
switch to the LocalSystem service, or `peek install --task` to switch
back to logon. Use the same administrator account for elevation. With no
new flags either switch preserves the saved flags. A bare install keeps
the existing mode. The service runs from `%ProgramFiles%\peek` and
uses `%ProgramData%\peek`. Only the token, host ID and paired browsers
follow a switch or an uninstall, and they move: no old copy is left behind
for an unpaired browser to return with. Run management commands from an elevated terminal.

Service access includes the lock, sign-in and UAC desktops. Treat anyone
with a token or a paired browser as an administrator. Ctrl+Alt+Del requires
the Windows software SAS policy for services. Installation leaves policy
alone. Providers and plugins also run as SYSTEM. Browser plugin installation
defaults to off in service mode. Use only administrator-controlled programs
and plugin directories. This experimental mode still needs live VM testing.

There is nothing to build before running Blood on Windows: no C codec library
is vendored or linked, and H.264 comes from Media Foundation.
[WINDOWS.md](WINDOWS.md) covers the tools and the fallback. The first-run
results below predate this.

First run there, 2027-01-01, following [WINDOWS.md](WINDOWS.md): Windows 11 Pro
10.0.26300, Ryzen 9 5950X, one 1920x1080 virtual display, Blood 0.0.28, LLVM
23.1.7, MSVC 14.44, SDK 10.0.26100, Bun 1.4.4, Python 3.12. `build.py`, `embed.ts`
and `blood check` worked as they were. The native build and the host needed
six fixes, one commit each: `UNICODE` in the C shim, who connects, sending to
providers, the sharp pass, a busy loop on a still screen, and a first picture
that waited 200 ms for the D3D11 device.

Works: start, page, Ctrl+C (exit 0 in 0.04 s), picture at the right size,
exact colours, no pixel off once still, after scrolling and after video;
Vitals, Power, Files (empty list only) and Processes; pointer, five buttons, wheel, keys,
Unicode typing, cursor shapes, letting go on disconnect; clipboard text both ways.

Does not work:

- Holding a key types it once: `hold_win_key` drops the browser's repeats,
  which nothing on Windows makes up for.
- Clipboard images, either way: `put_on_clipboard` takes only text there and
  `capture_win` reads only text.
- `--no-token` refuses everyone, and IPv6 peers are refused: `getsockname` and
  `getpeername` in `codecs.c` are given Blood's descriptor, not a SOCKET.
- Vitals names the disks `/`.
- `blood test`: 90 of 98 passed then. Four needed the codecs added since. Two
  need Linux descriptors, one `sh`, and one takes `/usr` for a folder.

Beside the Rust host of the same commit, with other work on the machine:

| | Rust | Blood |
|---|---|---|
| first real picture, socket, cold (median of 5) | 35 ms | **29 ms** |
| the same, soon after another viewer | 39 ms | **0.5 ms** |
| first real picture, page opened in Chrome, cold | 88 ms | **80 ms** |
| still, watched | 0.6 % of a core | 0.6 % |
| text scrolling, 60 frames/s | 40 % of a core, 6.5 KB a frame | **37 %, 4.8 KB** |
| 720p video, 60 frames/s | 125 % of a core, 100.8 KB a frame | **46 %, 97.7 KB** |
| memory, watched, most | 69 MB | 80 MB |
| start to first answer (median of 10) | 43 ms | **32 ms** |
| binary | 8,368,640 bytes | **3,622,912** |

Creating the D3D11 device takes 180 to 220 ms. As in Rust, a GDI picture goes
first; here a thread creates the device meanwhile, and it is kept for 5 s
after the last viewer leaves. Waiting for it made the first picture take 209 ms
(socket) and 310 ms (Chrome), and once 508 ms, over the limit.

Not tried: a second monitor, rotation, resolution changes, lock screen, UAC,
Ctrl+Alt+Del, sleep, file downloads, `install`, `restart`, `uninstall`,
`update`, `pair`, and `blood test` on Linux with these fixes.

## Speed that comes and goes

The compiler does not always inline what says `@inline(always)`, and which
functions it leaves out changes with unrelated edits. One helper of `jpeg` that
took its lane numbers as arguments made a moving photo cost 16 ms instead of 3
in some builds. So such helpers have their lanes written out, and `--lto=thin`
is worth its few seconds. Measure (`tests/compare.ts`) what you built.
