# Earlier Android client

[Peek Hosted](hosted/README.md) is now the main download. It uses the hosted
Solid interface. The earlier app below has a separate package and machine store.

[Download Peek for Android](https://peek.peculiarnewbie.com/android/native) for Android 13 or later.
This early access app uses Android views, Android Keystore, OkHttp WebSockets
and a native bitmap canvas. It contains no browser or JavaScript runtime.

The signed release installs as **Peek** (`dev.peek.mobile`). It coexists with
**Peek Android** development builds (`dev.peek.android`) and the earlier
**Peek Preview** experiment. Pair your machines in Peek. Install later
versions from the same page to keep your pairings. Updates are manual.

## Development build

Use Python 3, Bun, JDK 17, Android SDK Build Tools 37.0.0 and platform
android-37.0. Set `ANDROID_HOME` to your SDK. The default is `~/Android/Sdk`.
Override `ANDROID_PLATFORM` and `BUILD_TOOLS` to use another SDK installation.

```sh
python3 android/test.py
python3 android/build.py
adb install -r android/.local/peek.apk
```

The build downloads three checksum-pinned Maven jars on first use and
generates a local development signing key in `.local/`. Rebuild in the same
checkout to update in place. Do not distribute the development key or use
it for a public release. The app runs on Android 13 or later.

## Publish a native release

The [registry guide](../client/android-registry/README.md) describes signing
keys and deployment. Increment `NUMBER` and set `VERSION` in
[release.py](release.py) for each new APK. The first command stages a signed
APK and manifest locally. Install that APK on a test phone and check it before
publishing. The second command uploads the staged files without rebuilding.

```sh
python3 android/release.py
python3 android/release.py --publish
```

## Connect

1. Get a fresh pairing code or link from the host. Share a pairing link to
   **Peek**, paste it in the address field, or enter the machine address
   and the code. Confirm the displayed address before tapping **Pair machine**.
2. For Tailscale Serve use the full HTTPS machine name and any nonstandard
   port. A private IPv4 address defaults to HTTP on port 9182. Include the
   port for a different listener. HTTP sends the code, credential and screen
   traffic unencrypted. Use it only on a trusted network.
3. Tap a machine to connect. Its menu lets you rename it, re-pair, forget
   it or enable **Open on launch**. Back returns to Machines. Forgetting removes
   the local credential. Revoke it separately on the host to invalidate it.
4. Tap to click, hold for right-click, and drag to select. Scroll with two
   fingers at fit, pinch to zoom, and pan with two fingers when zoomed. In
   view-only mode a single finger can also pan. The keyboard button opens
   a text draft and shortcut keys. Send text with **Send**. An empty draft
   sends Enter. The session menu selects displays and offers explicit
   text clipboard actions when the host allows them. Back exits full screen.

## Scope

The browser and Android use the same [protocol constants and picture presets](../client/src/screen-protocol.ts).
Bun generates Java constants at build time. The APK requests baseline JPEG
and WebP frames. It composites updates in order, acknowledges after drawing
to the desktop bitmap, and asks for full resolution on zoom. It does not
negotiate the browser's optional palette, stripped JPEG, scroll-copy or tile
cache codecs. The renderer, controls and machine store are platform-specific.
Pairing authorizes each device separately. Browser data, provider pages,
plugins, image clipboard, QR scanning and automatic updates are outside this build.

## Device checks

Use an isolated host and a separate config directory as described in
[AGENTS.md](../AGENTS.md). To exercise control without sending commands to a
desktop, run `bun android/test/input-host.ts` with ImageMagick installed and
`adb reverse tcp:19324 tcp:19324`. Pair `127.0.0.1:19324` with
`ABCD-EFGH-2345`. The recorder produces a synthetic picture and prints input
events. It does not inject input. Use only test text. Remove the pairing,
stop the recorder and run `adb reverse --remove tcp:19324` when finished.

The [POCO measurement script](../experiments/one-android/measure.py) uses a
temporary touch device, Android screenrecord and Winscope timestamps.
It assumes a portrait 1080 × 2400 POCO with ProLauncher, Python with NumPy,
ffmpeg and an isolated host on a reversed port 19321. Pair a 16:9 display
showing visible detail first. The two modes require different launch settings.

```sh
# With Open on launch disabled and the test machine listed first
python3 experiments/one-android/measure.py --native --rounds 3
# With Open on launch enabled for that machine
python3 experiments/one-android/measure.py --direct --rounds 3
```

The normal run times the list and desktop from their own touch-down events.
The direct run measures one launcher tap to the desktop. The launcher's
animation is included. Cold trials force-stop just the Android client.
Return trials keep its process alive and reopen the socket. USB removes
most network latency. Neither test measures a new pairing or internet latency.

### Recorded run

[Raw timings](measurements.csv) were collected on a POCO 2409FPCC4G with
Android 16 and HyperOS, using the local signed build. The stock Rust host
captured a headless Wayland desktop with two live terminals. The selected
1920 × 1080 display streamed at 960 × 540 in portrait using Balanced.
Three force-stopped and three same-process runs were recorded per mode.
The final normal return trial resumed after the temporary host restarted.

All times are in milliseconds. `list_ms` and `second_tap_ms` are relative
to the launcher touch. In normal mode, the remaining timings start at
the machine touch. In direct mode they start at the launcher touch.
`dispatch_ms` marks the app starting to open the machine, `socket_ms`
the WebSocket opening, and `draw_ms` the first Android draw. Use
`desktop_ms` for the visible desktop in the recording. The detector uses
the first of two consecutive frames that match the settled content.
The direct cold median exceeded the 500 ms target. A saved machine tap
met it in every trial.
