# Peek Blood for Android

Arm64, Android 13+, Blood 0.0.28, JDK 17, SDK 37, build-tools 37.0.0, NDK and
rsvg-convert. From this directory with Blood on PATH and BLOOD_JOBS=1, run the local checks and builds.

```sh
nice blood check && nice blood lint && nice blood test
nice python3 -B build.py --check
nice python3 -B build.py                 # signed .out/peek-blood.apk, HTTPS only
nice python3 -B build.py --test-host     # also permits 127.0.0.1, local test feed
```

Neither build installs. The builder pins the spike's Blood checkout, pipeline
cache patch and UI lock, and uses the shipping Android dependencies and icons.
Set BLOOD_SRC for an already patched checkout and PEEK_BLOOD_KEY for an existing
local.jks. The default signing key and the separate local test feed key stay
under .out. The application id is always dev.peek.blood. The default build has
no update source, signing public key for releases, or installation permission.

## How it fits

[Core](../core/) owns state, wording, Kit views and effects. [Stream](../stream/)
owns protocol, input, timing, ACKs, retries and caches. The phone package in
[app](app/) is staged with both for Android. The Kit and native editor use pkg/ui.
[The headless painter](src/) keeps RGBA and the session atlas in Blood.
A connection-owned pthread decodes compressed jobs off the input worker.
After paint and one presenter copy, Blood sends Drawn. Only pending and spare
bitmaps are writable. The previous front can return as a spare after the
replacement frame commits. A disconnect invalidates outstanding callbacks.

The table counts source lines before R8.

| File | Lines | Platform service |
|---|---:|---|
| [MainActivity](app/java/MainActivity.java) | 453 | Activity, BloodView, insets, input dispatch, Canvas, frame commits, OkHttp socket, private preferences, clipboard, haptics, system intents |
| [Requests](app/java/Requests.java) | 62 | Bounded cancellable OkHttp requests and file bodies, redirects disabled |
| [Pages](app/java/Pages.java) | 116 | WebView positioning, message callbacks, opaque handles for complete files |
| [QrImage](app/java/QrImage.java) | 22 | ZXing QR encoder |
| [Feed](app/java/Feed.java) | 34 | Package verifier and installer callbacks |
| [TileStore](app/java/TileStore.java) | 87 | Serialized random access, sync, free space and erasure under noBackupFilesDir |
| [bridge.c](app/bridge.c) | 106 | JNI handles, direct buffers and clocks |
| [codec.c](app/codec.c) | 143 | AImageDecoder, AMediaCodec, AImageReader and YUV planes |
| [jobs.c](app/jobs.c) | 145 | Worker lifetime, copied compressed bytes and reusable output slab |

[build.py](build.py) stages [shipping Java](../../../android/solid/android/) under
the Blood package. ClipImages (121) supplies a content provider. Downloads (61)
and FileName (27) write Android downloads. QrOverlay (350) and QrDecoder (56)
use Camera2 and ZXing. PluginWebView (376) and the machine-URL part of Routes
(30) supply AndroidX WebKit origin, gesture and chooser checks. The adapter
also guards outgoing origin, document lifetime, 64 KiB messages and one file
up to 64 MiB. Updates (429), Release (87), Delta (89) and UpdateReceiver (86)
retain the shipping signature, scope, certificate, version, size, digest and
installer checks with the local test identity. Generated Build and BuildConfig
hold flags and test materials. Test-only InputTest (186), codec_jni.c (13)
and Reference (112) drive Android instrumentation, the decoder comparison and
the shipping JVM decoder respectively.

## Reproduce

```sh
nice bun tests/record.ts ../../blood-host/peek-blood
nice bun tests/cache.ts ../../blood-host/peek-blood
nice python3 -B tests/pixels.py
nice bun tests/replay.ts                  # loopback, port 19321
# With adb reverse tcp:19321 tcp:19321 and both test APKs paired
nice python3 -B tests/measure_phone.py 10 still
CADENCE=1 nice python3 -B tests/measure_phone.py 3 scroll video
nice python3 -B tests/lifecycle.py
nice python3 -B tests/phone_flows.py
```

Pair to peek.test:19321 with ABCD-EFGH-2345. Use the spike's install.py
only for Peek Blood. Stop replay by PID before running
`nice bun tests/live.ts ../../blood-host/peek-blood` with --test-host --instrument.
The rig requires bwrap, private config, fake Wayland and hidden /dev/uinput.
The live list contains four plugin filters. The plain replay list has none.
For QR instrumentation, start on Welcome and pass -e scanY 2080 to am instrument
on this POCO. For file tests set FILES=1 on replay, reverse 19322 too, pair a
second machine there and POST /rich. The files provider passes a generated
1,048,577-byte sample through the real WebView to an in-memory receiver.
CARD=1 with /rich serves a synthetic gradient instead. Remove both reverses.

For updates, save the test APK as .out/one.apk, build --test-host --reuse
--next-test and save as .out/two.apk. Run
`nice python3 -B tests/feed.py .out/one.apk .out/two.apk` and open App updates
in version one. POST /bad corrupts the signature. POST /plain resets replay.

## POCO 2409FPCC4G, Android 16, 1 January 2027

| Median | Peek Test 0.4.3 | Peek Blood |
|---|---:|---:|
| Cold start to list, ms | 548.0 | 378.6 |
| First tap to desktop, ms | 172.8 | 100.1 |
| Second tap, ms | 123.8 | 93.2 |
| Worst of 20 taps, ms | 194.3 | 116.8 |
| Scroll ACK / latch / CPU, ms | 40.16 / 40.49 / 36.95 | 10.90 / 20.00 / 12.57 |
| H.264 ACK / latch / CPU, ms | 72.37 / 59.33 / 67.60 | 42.24 / 41.80 / 34.62 |
| PSS after scroll / video, MiB | 259.3 / 247.0 | 269.9 / 227.5 |
| Test APK, decimal MB | 49.12 | 2.93 |

[Ten cold starts each](tests/app-launches.jsonl), alternating order, warm
pipeline cache, round zero excluded. Timed at 0249c83, before the final
Tab and mouse dispatch fix. Perfetto correlates Dequeue and Latch
on the desktop layer after the drawing marker, as in measure_open.py.
Both replay the same 99,339-byte first packet. [Three motion runs each](tests/app-motion.jsonl)
send 105 scroll or 104 video updates at ACK pace including USB round trips.
CPU is process user + system milliseconds per acknowledged update. PSS is
sampled 250 ms after the final ACK. Latches include UI changes. The View
coalesces rapid scrolling, with 55 buffers versus 106 for Peek Test. The ACK
interval alone overstates visible speed. The extra graphics buffers cost
memory. Blood PSS varied between 248 and 288 MiB after scrolling. The
earlier layer trial attributed most of this variation to Android graphics.

The earlier [presentation trial](tests/motion.jsonl) favored a View under
translucent Blood. A [single Vulkan layer](tests/launches.jsonl) opened in 90
versus 94 ms and used 152 versus 292 MiB after scrolling. Uploading the whole
image through pkg/ui cost 14.10 versus 10.76 CPU ms scrolling and 39.33 versus
31.25 for video, with a 16 MiB limit. The View supports 25 MP. VULKAN=1 adds
that path to the test rotation. In 24 alternating 960×540 trials after four
warmups, JPEG / WebP median decode to RGBA took 4.57 / 10.48 ms through the
NDK and 5.06 / 10.96 through BitmapFactory plus copy.

The optional private tile cache trades a more expensive fill for repeat visits.
On a static 1920×1080 fake desktop the fill cost 679,644 bytes. Three warm
visits each cost 5,763 bytes including inventory versus 301,474 uncached.
The phone restored 510 tiles even after a process restart. Reading and checking
510 warm 16 KiB blocks took 4.35 ms, the initial synced write 22.03 ms.
The cache is off by default. Turning it off or forgetting the machine clears it.

## Evidence and limits

- Headless, the workspace and staged checks and lint pass. The staged tests
  cover 140 workspace and 137 staged cases, including 25 screen states at
  384×853 and 853×384. JVM comparison matched
  125 complete surfaces over three fixtures and 122 recorded frames, including
  107 copies, 34 session hits and 33 spliced JPEGs. Both sides use the same
  decoded samples after comparing job bytes. Codec rounding is outside that test.
- Phone, pairing by code, link and QR luminance fixture, forget, list, toolbar,
  dock, full keyboard, send menu, direct and trackpad taps, pinch, scrolling,
  pause, 15 fps configuration on the wire, rotation, background recovery,
  reconnect and 4401 / 4403 / 4426. The live isolated host received two clicks,
  11 axis events and one composed Unicode string. The replay exercised H.264,
  the earlier desktop trial also decoded 29 VP8 packets.
- Phone, the final key fix passed eight recorder assertions covering pairing
  from shared text, synthetic hardware Tab and mouse, pause, tap-to-resume,
  fullscreen Back, Plugins and the provider handshake. The favorite shortcut
  intent opened a desktop. Stats moved on a diagonal title drag. Predominantly
  vertical swipes were unreliable.
- Phone, plugin list, WebView handshake, approved two-chunk upload with byte
  comparison, thumbnail, update offered, download verified and bad signature
  refused. No installer or production feed. Sixteen paired screen captures
  and additional Blood states were kept locally outside git.

## What is missing

Exact visual parity remains open. The compact settings choices, typography,
headers, menus, dialogs and chart differ from One. Intro links are flattened
and the Android core omits the site's header links. The text editor and font
scale need more devices, larger scales and TalkBack testing. Android keeps
system key combinations. The full keyboard sends taps and latched modifiers.
It lacks physical-key-style repeat while held. Thumbnail rendering is capped
at twelve live list items. Stored tiles are private but unencrypted.

Physical peripherals, camera permissions and a live scan, clipboard
round trips, downloads to shared storage, the A/B shortcuts,
monitor changes, blocked input, host sleep, plugin installation, malicious
provider cases, release deltas and installation were not exercised on this
phone. Several of these decisions have headless core or stream coverage.
No production update path, store deployment or migration between app sandboxes.
