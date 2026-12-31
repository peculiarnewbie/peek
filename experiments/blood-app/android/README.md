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
| [MainActivity](app/java/MainActivity.java) | 490 | Activity, BloodView, insets, input dispatch, Canvas, frame commits, OkHttp socket, private preferences, clipboard, haptics, system intents |
| [Requests](app/java/Requests.java) | 62 | Bounded cancellable OkHttp requests and file bodies, redirects disabled |
| [Pages](app/java/Pages.java) | 116 | WebView positioning, message callbacks, opaque handles for complete files |
| [QrImage](app/java/QrImage.java) | 22 | ZXing QR encoder |
| [Feed](app/java/Feed.java) | 34 | Package verifier and installer callbacks |
| [TileStore](app/java/TileStore.java) | 87 | Serialized random access, sync, free space and erasure under noBackupFilesDir |
| [bridge.c](app/bridge.c) | 107 | JNI handles, direct buffers and clocks |
| [codec.c](app/codec.c) | 143 | AImageDecoder, AMediaCodec, AImageReader and YUV planes |
| [jobs.c](app/jobs.c) | 149 | Worker lifetime, copied compressed bytes and reusable output slab |

[build.py](build.py) stages [shipping Java](../../../android/solid/android/) under
the Blood package. ClipImages (121) supplies a content provider. Downloads (61)
and FileName (27) write Android downloads. QrOverlay (350) and QrDecoder (56)
use Camera2 and ZXing. PluginWebView (376) and the machine-URL part of Routes
(30) supply AndroidX WebKit origin, gesture and chooser checks. The adapter
also guards outgoing origin, document lifetime, 64 KiB messages and one file
up to 64 MiB. Updates (429), Release (87), Delta (89) and UpdateReceiver (86)
retain the shipping signature, scope, certificate, version, size, digest and
installer checks with the local test identity. Generated Build and BuildConfig
hold flags and test materials. Test-only InputTest (319), codec_jni.c (13)
and Reference (112) drive Android instrumentation, the decoder comparison and
the shipping JVM decoder respectively.

## Reproduce

```sh
nice bun tests/record.ts ../../blood-host/peek-blood
nice bun tests/cache.ts ../../blood-host/peek-blood
nice python3 -B tests/pixels.py
nice bun tests/replay.ts                  # loopback, port 19321
# With adb reverse tcp:19321 tcp:19321 and both test APKs paired
nice python3 -B tests/measure_phone.py 11 still
CADENCE=1 nice python3 -B tests/measure_phone.py 3 scroll video
nice python3 -B tests/lifecycle.py
nice python3 -B tests/phone_flows.py
# With --test-host --instrument and just the local recorder paired
nice python3 -B tests/phone_controls.py reader timing controls shortcuts
nice python3 -B tests/phone_controls.py clipboard download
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

## Screen comparisons

Use the portrait POCO and the still replay above. For each build, start on
Welcome and run both commands below. Use `shipping` for Peek Test, `before`
for e421ee4 and `after` for d096d66. Omit --fresh if already paired.
Check that each capture shows the expected state before scoring.

```sh
nice python3 -B tests/look.py shipping --fresh
nice python3 -B tests/look.py shipping --extra
# Also exercise the current Blood build at two font scales
nice python3 -B tests/look.py after --font
MAGICK_THREAD_LIMIT=1 nice python3 -B tests/look.py --compare
```

[22 states](tests/look-scores.json), same recorder and packet. Open
`.out/look/index.html` beside the local captures to compare either version
with Peek Test and its red/cyan overlay. Scores exclude system bars, with
no alignment or masking. The median share of differing pixels fell from
63.02% to 23.32%. Counting only changes above 12/255 in any RGB channel,
the median fell from 28.24% to 3.21%. All 22 improved by both measures.
Small differences include resampling of the desktop, shadows and font
rasterization. Live stats, update versions and test feeds differ.

Latency now uses frame and pong totals instead of averaging averages.
The client clock ends when decoding finishes. Publication is a separate
timestamp in the log. Wait for a pong and the next one-second tick.
The still capture shows 36 ms including 33 ms client, versus 8.2 and
5.3 in Peek Test. [Five cold opens](tests/look-decode.jsonl), microseconds,
gave medians of 7 parsing, 4,085 preparing, 29,517 dispatching and decoding,
and 10,569 returning, painting and publishing. Median time through decode
was 33.2 ms. The packet contains one 960×540 JPEG. AImageDecoder expands it
to 1920×1080 for the full-resolution painter. Peek Test decodes at native
size and scales during drawing, outside its client clock.

## POCO 2409FPCC4G, Android 16, 1 January 2027

| Median | Peek Test 0.4.3 | Blood before | Blood now |
|---|---:|---:|---:|
| Cold start to list, ms | 588.4 | 378.6 | 412.5 |
| First tap to desktop, ms | 172.1 | 100.1 | 109.6 |
| Second tap, ms | 131.8 | 93.2 | 105.8 |
| Worst tap, ms | 191.5 | 116.8 | 133.4 |
| Scroll ACK / latch / CPU, ms | 41.89 / 42.09 / 39.71 | 10.90 / 20.00 / 12.57 | 10.80 / 20.05 / 13.43 |
| H.264 ACK / latch / CPU, ms | 68.75 / 57.73 / 63.94 | 42.24 / 41.80 / 34.62 | 44.23 / 43.74 / 39.13 |
| PSS after scroll / video, MiB | 257.1 / 245.8 | 269.9 / 227.5 | 251.1 / 231.0 |
| Latched buffers, scroll / video | 106 / 128 | 55 / 104 | 52 / 104 |
| Test APK, decimal MB | 49.12 | 2.93 | 3.01 |

[Eleven cold starts each](tests/look-launches.jsonl) at d096d66, alternating
order, warm pipeline cache, round zero excluded. A separate interrupted
series is excluded. Perfetto correlates Dequeue and Latch on the desktop
layer after the drawing marker, as in measure_open.py. Both clients replay
the same 99,339-byte first packet. [Three motion runs each](tests/look-motion.jsonl)
send 105 scroll or 104 video updates at ACK pace including USB round trips.
CPU is process user + system milliseconds per acknowledged update. PSS is
sampled 250 ms after the final ACK. The View coalesces scroll updates.
Latches also include UI changes, so neither count alone measures visible speed.

The [earlier starts](tests/app-launches.jsonl) and [motion runs](tests/app-motion.jsonl)
were separate trials at 0249c83. Blood took 33.9 ms longer to reach the list
and 9.5 / 12.6 ms longer to show the first / second picture. Peek Test also
took 40.4 ms longer to reach the list and 8.0 ms longer on the second tap.
Blood CPU rose by 0.86 ms per scroll update and 4.51 ms per video update.
The runs do not isolate the cost of the UI changes. Blood used less memory
than Peek Test at the median, but video PSS ranged from 230.7 to 289.5 MiB.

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

- Headless, the workspace and staged checks and lint pass. Tests passed
  in 145 workspace and 138 staged cases, including 25 screen states at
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
- Phone, eight recorder checks covered shared pairing, Tab, mouse,
  pause/resume, fullscreen Back, Plugins and a provider handshake. The new
  checks passed both shortcut intents, 14 key events on a 920 ms hold with
  no further repeat on release, two monitor switches, blocked and restored
  clicks, stream sleep and tap to resume. A vertical title drag moved Stats
  by 487 physical pixels. Both arrow and text cursors were visible.
- Phone, inspected the list with uiautomator and drove seven accessibility
  actions through UiAutomation. Checked the selected Keyboard tab and
  section names. At font scales 1.3 and 2.0 checked the list, Stream and
  Keyboard. Reflow applies to body text. Compact controls retain at least
  320 dp of layout width.
- Phone, round-tripped synthetic text and PNG through an initially empty
  clipboard and cleared them. Wrote a unique app-owned MediaStore download,
  compared its bytes and removed it. The synthetic plugin service received
  one inspect, then one install after approval. It runs no plugin code.
  Earlier checks covered a two-chunk upload, thumbnail, update offer, signed
  download and bad signature rejection.

## What is missing

The largest visible differences are Welcome, General, Shortcuts and Keyboard.
Line breaks shift following controls. Some inline links and code styling are
flattened, icons, key labels and chips differ, and the Blood confirmation has
an opaque backdrop. Machines has an extra private tile-cache preference.
The stats panel scrolls to show its session details. Only the list was paired
in landscape. Scanner, picker, expanded provider cards, all dialog and update
variants and larger fonts lack full paired coverage. TalkBack stayed off.
The tree repeats some card text and full navigation order, speech and
unclipped large text across every screen are unverified.

Android reserves system key combinations. Thumbnails are capped at twelve
live list items. Stored tiles are private but unencrypted. Physical peripherals,
a live camera scan, host power changes, hostile providers, real plugin
installation, update deltas and the package installer were not exercised.
There is no production update path, store deployment or migration between
app sandboxes.
