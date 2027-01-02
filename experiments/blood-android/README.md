# Peek for Android in Blood

An experiment: Peek's welcome screen, its list of machines and the way to a desktop, drawn by
[Blood](https://github.com/anomalyco/blood) 0.0.28's `pkg/ui` instead of One and Solid
([`android/solid`](../../android/solid/)), to compare how fast they start. It is an app of its own,
"Peek Blood" (`dev.peek.blood`).

The desktop itself is Peek's own: `Pixels.java` and `StreamTransport.java` from `android/solid`, compiled in
unchanged. Blood draws the interface over them, decides where the desktop goes, and asks for it through `bridge.c`.
There is no pairing. The app only connects to `host.ts` over adb.

Whether the same interface could serve the web is in [`blood-web`](../blood-web/README.md): not yet.

```
python3 build.py             # .out/peek-blood.apk; needs an Android SDK with an NDK. Installs nothing.
adb install -r .out/peek-blood.apk
python3 measure.py 12        # beside the installed Peek; --video checks it against a screen recording
```

## To the desktop

31 December 2026, the same phone, Peek 0.4.3 built as Peek Test. Both apps launched cold in turn, against
`host.ts`, which sends a 1920x1080 picture in 32 JPEG tiles (411 KB) at once. Median ms.

| | Peek | Blood |
| --- | ---: | ---: |
| Launch to the machine list, 10 launches ([each](opens.jsonl)) | 568 (540-622) | 365 (348-404) |
| First tap to the desktop | 173 (164-188) | 104 (95-110) |
| Second tap to the desktop | 127 (122-136) | 100 (86-149) |
| Seen in a recording, 4 launches ([each](opens-video.jsonl)): list | 677 | 507 |
| first tap | 210 | 106 |
| second tap | 129 | 97 |

- The host is on the same cable, so these are the apps' own share. A real network adds the same to both.
- In Peek the desktop is first drawn dimmed under "Connecting…", and clears a frame or so later. The recording
  counts it once clear. That comes from `host.ts`, which sends its picture in the same instant it accepts the
  connection: Peek clears both when the connection opens, and a real host's first picture is later than that.
- Memory with the desktop open (PSS, once): Peek 224 MB, Blood 121 MB. APK: 49 MB and 1.5 MB.
- Blood's surface has to be on top of the window (`setZOrderOnTop`): as BloodView sets it up, it lies behind the
  window and cuts a hole through the desktop's view. What a full-screen layer on top costs per frame is not measured.

```
bun host.ts & adb reverse tcp:19321 tcp:19321
adb shell am start -n dev.peek.blood/.MainActivity --ez test true     # saves the test host
python3 ../../android/solid/build.py --test-host                      # Peek Test; pair it with peek.test:19321
python3 measure_open.py 10
```

## Cold start, welcome screen

POCO 2409FPCC4G (MediaTek MT6855, PowerVR BXM-8-256, Android 16), 31 December 2026, Peek 0.4.3, launched with
`am start`, apps taking turns. Median ms from the launch request.

| | Page drawn, 12 launches ([each](launches.jsonl)) | Page visible in a recording, 4 launches |
| --- | ---: | ---: |
| Peek (One, Solid, Bun) | 621 (568-664) | 754 |
| Blood as it comes | 801 (764-842) | 929 |
| Blood with `pipeline-cache.patch` | 410 (370-449) | 526 |
| A blank Java activity | 294 (276-341) | 539 |

The two columns are separate runs. Recording slows everything by some 100 ms.

- As it comes, Blood compiles its three Vulkan pipelines at every launch: about 420 ms here.
  [`pipeline-cache.patch`](pipeline-cache.patch) keeps them in a file, which makes that 6 ms. The first launch
  after an install still compiles them. `--ez stock true` on the launch intent leaves the cache out.
- With the cache the page is ready before Android's launch animation is over, so it is seen no later than a
  blank activity's one line of text.
- Blood's layout, text and drawing take 22-35 ms. Most of the rest is Vulkan's start: instance, device and
  swapchain, about 70 ms.
- Memory once open (PSS): Peek 202 MB, Blood 113 MB. APK: 49 MB and 1.3 MB.

## What is missing

Pairing, input to the desktop, zoom, the pointer, reconnecting, settings, plugins, QR codes, updates. Buttons
other than a machine and Back do nothing. Links have no underline and code no background, the page does not scroll
a field above the keyboard, and screen readers get nothing.
