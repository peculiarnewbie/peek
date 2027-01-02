# peek_stream

Blood 0.0.30, protocol 4, no capabilities, FFI or dependency on core.
The two TypeScript files here are for measurement only.

## Hosting a stream

- One `Stream` per machine. Make its target with `page_login` (actual page origin,
  hash and stored token), `local` (plugin ticket and name) or `remote` (one saved
  host/token pair, page origin, strict Android rules). Apply Login's storage and
  fragment changes on that origin. Never log credentials, socket URLs or messages.
  Only `address` is for display. Use `monitor_key` and `remembered` before Start.
- Call `update(mut s, Msg { id, now, event })` with monotonic milliseconds.
  Process effects in order. Use s.id for commands, the Open id for **all**
  asynchronous replies. Dial `socket_url(request)` with request.origin, without
  redirects. Deliver Opened, Text, Closed. Write and Binary go to this socket.
  Schedule takes an absolute Tick deadline. Animate requests one animation-frame
  callback. Visibility distinguishes watching from awake enough to retry.
  ProbeH264 returns H264(bool). Fetch uses no-store and returns Copied.
- Pass capabilities as data. For example, Android can use video 2, viewport 1,
  reload false, storage false and Decoder with argb and wait_for_key. Video 1
  starts VP8 and probes H.264. Fail(Video) steps H.264 down to VP8 and VP8 to
  none, and H.264 is not probed for again. For early startup use `speculate` and `early`.
  Queue original events on socket 0, without ACKs. Decode Preview once and
  report Painted. On `adopt`, Replay transfers the socket to s.id and drains the
  queue once, reusing the preview decode. HidePreview removes the overlay.
- Keep one Decoder per socket and one pooled Frame per in-flight packet.
  Call `receive(mut s, id, now, mut decoder, bytes, mut frame)` in arrival order.
  Keep bytes and frame until done. Decode(seq) starts frame.images in order.
  Reply Ready(seq) when all are available, even for zero jobs. Paint(seq)
  resizes the retained surface if needed and runs frame.ops. Only then send
  Drawn(seq), which produces the ACK. Report any failure with Fail. Forget
  cancels pending work and releases its buffers, atlas and video decoder.

## Paint contract

Rect coordinates are pixels on frame.head.width × height, origin top left.
All offsets and indices are zero based. Execute in list order.

| Op | Adapter action |
| --- | --- |
| Copy(dst,sx,sy) | Copy dst.w × dst.h from the current surface through an overlap-safe temporary. |
| Reset | Discard the session atlas. |
| Get(tile) | Copy the slot's top left dst.w × dst.h to tile.dst, no filtering. |
| Draw(dst,image) | Stretch decoded frame.images[image] into dst. |
| Fill(dst,color) | Solid opaque color in the same format as Pixels. |
| Pixels(dst,start) | Blit dst.w × dst.h words from frame.pixels[start], stride dst.w. Only the first frame.used words are valid. Default 0xFFBBGGRR (little-endian RGBA), argb selects 0xFFRRGGBB. |
| Put(tile) | Copy tile.dst to the slot, or for file puts defer to Snapshot below. |

Image start and len count bytes. Jpeg and Webp use the packet, Spliced uses
frame.jpeg (complete JPEG). Video uses the packet **after** its 11-byte header.
Reset the decoder when source.reset, configure codec.w/h and VP8 or H.264
Constrained Baseline Annex B per codec.h264. Feed key/delta and micros in
order. A new stream needs a key. wait_for_key skips premature deltas.

Session slots start at ((slot % 32) × 64, (slot / 32) × 64) in a 2048² atlas.
For tile.file use the OPFS pixels file at slot × 16384. OpenTiles gives the
machine and token-epoch directories. Check `enough_space`, `restore` the PC01
index and return Tiles(inventory). Use one FIFO worker. Validate all blocks
with `recalled` before publishing a recall. Snapshot(seq) captures file puts
after ACK, before the next paint. Return SnapshotReady(seq), then on Save(seq)
use `block` to pad RGBA, write each block, call `saved` with tile.hash and
return Saved once per batch. At Index.due or close, flush pixels, write and
truncate the index from `commit`, flush and return Committed. StorageLost
distinguishes corruption from unavailable handles.

For input, feed `key`, `key_tick`, `paste`, `combo`, `dock` and `pointer` into
Actions. Route messages through Input. Honor browser passthrough, timers,
vibration and animation requests. Use `layout` with available height and send
Layout on geometry changes. While Watch is enabled send Contact for down,
motion, release (including capture loss or zero buttons) and reset on blur.

## Reproduction

From this directory, with Blood and Bun on PATH, run the following.

```
export BLOOD_JOBS=1
nice blood check && nice blood lint && nice blood test
nice blood test --release --engine native
nice bun bench.ts
# Optional replacement fixtures from an existing Blood host binary, port 19327
nice bun capture.ts ../../blood-host/peek-blood
```

Ryzen 5 5600U, Bun 1.5.0, release builds, median µs per operation over seven
batches. The harness copies this package unchanged into a temporary workspace.
Only its separate caller owns clock access and wasm exports. Both targets
check headers, operation counts, geometry and pixel checksums against
boot-script.ts and codecs.ts on the same bytes from the fake compositor.
The parser case takes the first frame's cache section with no image parts.
TS uses Bun's raw inflate and a reused tile, Blood uses bounded std DEFLATE
and retains all pixels until paint. Wasm includes one fixture unpack per batch.

| Work | Native | wasm32-unknown-unknown | TS |
| --- | ---: | ---: | ---: |
| Parser, 257 puts | 2.20 | 2.53 | 3.08 |
| 64² two-color palette | 2.57 | 5.46 | 4.97 |
| Scroll | 226.63 | 436.57 | 378.90 |
| First 1920×1080, reused buffers | 730.47 | 1487.55 | 1384.13 |
| Same, fresh Blood buffers | 1618.82 | 2854.74 | 1401.21 |
| Tile | 0.25 | 0.47 | 0.93 |

With --opt z --lto full, the decoder probe adds 51,730 bytes (18,615 Brotli)
over a 2,219-byte empty export. The larger stream, boot, cache, keyboard and
pointer probe adds 226,603 bytes (83,007 Brotli). Dead-code elimination and
shared runtime costs will differ in the apps. Blood warned of a Clang 23.1.5
loop-vectorization bug. Both native test profiles passed.

## What is missing

- No real sockets, rendering, codec APIs, clipboard, pointer capture, OPFS
  handles, Java/JS bridge or UI here. Click to paint under 500 ms remains
  unverified. Wasm palette and scroll work still costs more than TS.
- Paint waits for all decode jobs. The browser can start copies earlier.
  Both ports use the 25 MP limit, reject invalid indices and bad atlas slots,
  cap the packet at 128 MiB and bound inflation across a frame to 16 MiB.
- The caller supplies validated settings, focus, clipboard permission,
  local modifier policy, platform event buffering and OS details. No plugin
  routing, pairing exchange, stat-log formatting, Android UI batching,
  cross-tab file deletion retries or storage close watchdog. The key layout
  follows the shipped dock. Locked deltas accumulate into normalized positions.
- Tests group related shipping scenarios. They do not replay every browser
  or JVM test, exercise real drivers, or cover unrelated QR and filename tests.
