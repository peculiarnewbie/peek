# Peek desktop for Android in Blood

Arm64, API 33+, Blood 0.0.28, Android SDK 37 with build-tools 37.0.0, NDK and JDK 17.
Run here. The build signs `.out/peek-blood.apk` locally and installs nothing.

```sh
export PATH="$HOME/.blood/bin:$PATH" BLOOD_JOBS=1
nice blood check && nice blood lint && nice blood test
nice python3 build.py --check                 # also check, lint and test the staged phone package
nice python3 build.py                         # HTTPS only, empty list until core
nice python3 build.py --test-host             # one fixed test machine, cleartext only to 127.0.0.1
nice bun tests/record.ts ../../blood-host/peek-blood
nice python3 -B tests/pixels.py               # JDK, Bun, ImageMagick
nice bun tests/replay.ts                      # loopback only, port 19321
```

The build reuses [the spike's](../../blood-android/) UI lock and pipeline-cache patch. Set
`BLOOD_SRC` to an already patched checkout or let the builder fetch it. Set `PEEK_BLOOD_KEY`
to the spike's local.jks to update its installation. Pair **Peek Test** with peek.test:19321
and ABCD-EFGH-2345. With both test apps installed and `adb reverse tcp:19321 tcp:19321`,
run these from another terminal, then stop replay by PID.

```sh
python3 -B tests/measure_phone.py 10 still
python3 -B tests/measure_phone.py 3 scroll video
CADENCE=1 python3 -B tests/measure_phone.py 1 scroll video
python3 -B tests/lifecycle.py
```

For a live test, build and install with `--test-host --instrument` and run
`nice bun tests/live.ts ../../blood-host/peek-blood`. Remove the reverse when done.
The rig uses bwrap, no /dev/uinput, private config and fake Wayland. Never aim these tests at a desktop.

## How it fits

- The workspace member in `src/` paints into retained RGBA and owns the session atlas.
  The builder stages it with stream, `app/` and Blood's Android host in a private workspace.
  `screen.blood` is the place for core's screens. `main.blood` drives pkg/ui and its native
  editor. `input.blood` passes pointers, physical keys and drafts to stream.
- `desktop.blood` runs stream's effects in order on BloodView's worker. One borrowed packet,
  one pooled Frame, one decoded slab. Ready follows the last codec job. Drawn follows the
  retained paint and presenter copy. Android may combine several updates at the next vsync.
- `MainActivity.java` supplies Activity lifetime, Android events, storage, vibration, OkHttp
  without redirects, clipboard and a Canvas View. The build takes the shipping ClipImages
  provider without its transport helper. `bridge.c` owns JNI references and borrows the
  RGBA buffer for one call. `codec.c` exposes AImageDecoder and AMediaCodec with an
  AImageReader for hardware YUV planes. No Java frame parser ships in this APK.
- Test only, Reference.java runs the shipping parsers with ImageIO and ImageMagick.
  InputTest.java injects MotionEvents and composing edits into this Activity only.
  codec_jni.c exposes the same C decoder to that benchmark.

## POCO 2409FPCC4G, Android 16, 1 January 2027

| Median | Peek Test 0.4.3 | Blood View | Blood Vulkan |
|---|---:|---:|---:|
| Cold launch to list, ms | 517 | 378 | 380 |
| First tap to picture, ms | 194 | 94 | 90 |
| Second tap, ms | 119 | 91 | 82 |
| Scroll, ms per ACK / process CPU ms | 41.38 / 37.52 | 9.01 / 10.76 | 14.06 / 14.10 |
| H.264, ms per ACK / process CPU ms | 72.70 / 68.17 | 38.22 / 31.25 | 49.95 / 39.33 |
| PSS after scroll / video, MiB | 265 / 253 | 292 / 218 | 152 / 174 |
| Test APK, decimal MB | 49.12 | 1.72 | same APK |

[Ten cold launches each](tests/launches.jsonl), rotating order, warm pipeline cache,
round zero excluded. Same 99,339-byte 1920×1080 opening packet over USB. Perfetto
latch of the list and first buffer dequeued after the drawing marker, as in measure_open.py.
Worst Blood tap 134 ms. [Three runs each](tests/motion.jsonl) with identical recorded
packets, sent as soon as the previous ACK arrives. Means over 105 scroll or 104 video
updates, including codec startup. CPU is process user + system ticks, PSS sampled 250 ms
after the last ACK. This measures client throughput and includes USB round trips.

I chose the **View under translucent Blood**. Vulkan saves a few ms opening and
uses less memory, but reuploads through pkg/ui's 16 MiB image store and redraws
the UI on updates. The View covers the full 25 MP limit and costs less CPU.
[One separate Perfetto run](tests/cadence.jsonl) saw mean desktop-layer latch
intervals of 44.9 / 19.3 / 18.4 ms scrolling and 59.0 / 40.1 / 61.2 ms with
video, in table order. Latches can include UI changes. The View coalesced 105
scroll updates into 50 buffers. Its memory cost is real. In one more run Android's
Graphics bucket rose from 86 to 198 MiB during scroll and stayed there a second
later, versus 72 to 68 MiB for Vulkan. Native heaps ended within 1 MiB of each other.

On the POCO, 24 alternating 960×540 decodes to reusable RGBA after four warmups
gave median JPEG / WebP times of 4.59 / 10.51 ms with AImageDecoder versus
5.15 / 10.97 ms with BitmapFactory and copy. Video uses NDK buffers to avoid
Java per-pixel access. The video numbers include the whole pipeline.

- Phone, live Blood host on the fake compositor. Two clicks reached Wayland,
  11 scroll events and one composed Unicode string. On replay the test APK pinched
  from half to full resolution, sent Tab and decoded all 29 packets of a VP8
  replay. The H.264 runs had 98 video parts each. `tests/lifecycle.py` with
  replay verified rotation, background, reconnect and terminal 4401/4403/4426.
- Headless, 125 complete RGBA hashes matched the JVM over three fixtures and
  122 recorded packets, including 107 copies, 34 cache hits and 33 spliced JPEGs.
  Both sides use the same still image samples after comparing the job bytes.
  This checks composition independently of the device's codec rounding.

## What is missing

Only the test build has a machine. No pairing, settings UI, plugins, persistent
file cache, full shortcut palette or storage migration. The toolbar shows
connection state. A generic pointer marks the remote cursor. The optional `--ez vulkan true` trial
lacks that pointer and is limited to 16 MiB of image data. No phone tests of
clipboard exchange, external keyboards/mice, real TLS endpoints or WAN faults.
No pixel comparison of device video output. Codec stalls can delay input because
decoding and UI events share the BloodView worker. Launch timings preceded the
focused draft rendering fix. No changes to the shipping clients or host.
