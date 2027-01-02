# First run on Windows

The Windows half has only ever been cross-compiled. This is the order to
try it in, and what to write down. A coding agent can follow it.

## Leave alone

- The installed `peek` and its port 9182, which this host would take by
  default. Everything here uses port 9320 and a config folder of its own:
  always give both.
- `peek install`, `uninstall`, `update` and `pair`: they change the
  real logon task, firewall rule, binary or Tailscale Serve. Ask first.
- Mouse, keys, clipboard and Ctrl+Alt+Del act on the real desktop. Start
  with `--view-only`, and ask before running without it.
- Lock screen, UAC and sleep tests need someone at the machine.

Stop what you start by its PID, not by name.

## Tools

- Blood **0.0.30** for `experiments/blood-host` (`blood-app` still pins
  0.0.28). Blood's `tools/install/install.ps1` takes `-Version 0.0.30`.
  Read it before running it.
- LLVM with `clang.exe`, `lld-link.exe` and `wasm-ld.exe`
  (`winget install LLVM.LLVM`).
- Visual Studio Build Tools: C++ desktop workload and a Windows SDK.
- Bun, Python 3 and Git.

Check out with LF line endings, in a folder of its own:

```powershell
git clone -c core.autocrlf=false -c core.eol=lf -b feat/blood-host https://github.com/peculiarnewbie/peek.git peek-blood-win
cd peek-blood-win
```

## Build

```powershell
$env:PYTHONUTF8 = "1"
$env:BLOOD_JOBS = "1"      # raise it if there is memory to spare
cd experiments\blood-app\web
python build.py            # clones blood-web; writes ..\.out\site
cd ..\..\..\client
bun install
bun run build:plugin-dev   # the page of `plugin dev`
cd ..\experiments\blood-host
bun scripts/embed.ts       # writes c\embedded_data.inc
blood check
blood test
blood build peek.main -o peek.exe --lto=thin
```

If `build.py` does not work on Windows, note why and go on. The client is
the same bytes on every system, so copy `c/embedded_data.inc` from a Linux
build, and continue at `blood check`.

If the native build fails, there is a second way. On Linux, after the embed step:
`blood build peek.main --target x86_64-pc-windows-msvc --emit ir -o peek-win-ir`.
Copy that folder over and run its `bootstrap.ps1`, which needs only
`clang.exe` and the Build Tools. It names the result `blood0.exe`.

VP8, WebP, JPEG, Brotli and software H.264 are written in Blood, and hardware
H.264 is reached through Windows' own Media Foundation. The x64 codec script
(`scripts/win-codecs.py`) uses Python 3.12, Windows tar and LLVM (`clang`,
`llvm-lib`) to build only libopus 1.5.2 (BSD-3-Clause) under ignored `vendor/`
for WASAPI desktop audio. Ship `vendor/CODECS.txt` with the executable.
No codec DLLs or separate installs are needed on the viewer or host.

## Run

```powershell
$env:PEEK_CONFIG_DIR = Join-Path $env:TEMP "peek-test"
New-Item -ItemType Directory -Force $env:PEEK_CONFIG_DIR | Out-Null
.\peek.exe --view-only --no-clipboard --bind 127.0.0.1 --port 9320
```

Open the link it prints in a browser on the same machine. The token in
that link is a secret: leave it out of reports.

## Try, in this order

1. It starts, serves its page, and stops cleanly on Ctrl+C.
2. A first picture appears, at the right size and colours. Then scrolling,
   a playing video, and a second monitor if there is one.
3. With no viewer it uses no CPU, and it lets go of the capture after 5 s.
4. Vitals and the machine card. Then Power, Files and Processes, which are
   off until turned on. Look only: do not end a process or sleep the PC.
5. After asking, without `--view-only`: mouse, wheel, keys, held keys let
   go when the page closes, typed Unicode, the cursor's shape.
6. After asking, without `--no-clipboard`: text and an image, both ways.
7. With someone at the machine: lock screen, a UAC prompt, Ctrl+Alt+Del,
   changing resolution, sleep and wake.
8. Last, and only if agreed: `install`, `restart`, `uninstall`.

Ask for `webp=1` for moving WebP, `vid=1` for sustained VP8 motion, or
`vid=2` for H.264. The host tries hardware Media Foundation transforms, and
requires low-latency Annex B output with Constrained Baseline SPS, PPS and
IDR. If there is none, it uses its own H.264 encoder (`h264_enc.blood`).
A worker opens and primes a hardware encoder while the server sends ordinary
tiles; the host's own encoders start with the first frame. If the hardware
fails later, one frame goes as tiles and the host's own H.264 encoder takes
over with a new stream and a key frame.

## Measure

Beside the installed Rust `peek` or a release build of it, same screen and
viewer, viewer on the same machine: time from click to first picture (five
each, alternating, medians), CPU and memory while still, scrolling and
playing video, start time and binary size. First picture under 500 ms is
the hard limit.

## Afterwards

Stop the test host, remove its config folder, and add a "Windows" section
to `README.md` here: versions, what worked, what did not with the exact
error, numbers, what was not tried. Fix small build errors in
`win.blood` and `c/win_platform.c` on a branch from `feat/blood-host`, one
commit per problem. Linux must keep passing: `blood test` there, too.
