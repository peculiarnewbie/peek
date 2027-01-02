# Peek, all in Blood

The goal, on the branch `feat/blood-host`: every part of Peek written in Blood 0.0.30. Not for release. The Rust
host, the Solid client and the One app stay as they are and remain what ships; they are what this is
compared with.

## The parts

| Folder | What | Drawn by |
| --- | --- | --- |
| `experiments/blood-host` | the host (done for Linux; compiled, never run, for Windows) | |
| `experiments/blood-app/core` | `peek_core`: state, settings, machines, messages, effects, wording, screens over the trait `Kit` | |
| `experiments/blood-app/stream` | `peek_stream`: the client's half of protocol 4, and input | |
| `experiments/blood-app/web` | the browser client, both as a machine serves it and hosted | [`blood-web`](https://github.com/anomalyco/blood-web), HTML |
| `experiments/blood-app/android` | the Android app | `pkg/ui` |

They are members of one Blood workspace, `experiments/blood-app/workspace.blood`. `core` and `stream` have `caps: []`, no
FFI, and know nothing of a platform. `web` and `android` depend on both, never on each other.

`experiments/blood-shared` is the spike this grows from: one `core.blood` and `screen.blood`, a `Kit` for each side.
Read it, `blood-web/README.md` and `blood-android/README.md` in `experiments/` first.

## The rules

1. **Behaviour comes from the client that ships** (`client/src`, `android/solid`). Port what it does, not how. Its tests
   (`client/test`) are ported with it. Where the port differs on purpose, `README.md` of that part says so.
2. **Decisions are in Blood.** `update(mut State, move Msg) -> Vec<Effect>` changes state and returns what
   it asks of the platform as data. Nothing in `core` or `stream` reads a clock, storage or the network: times and
   replies come in as messages.
3. **JavaScript, Java and C are only for what a platform offers no other way**: a file each, with no decisions in it.
   In the browser: a binary WebSocket and canvas path fast enough for frames, `createImageBitmap`, WebCodecs, OPFS,
   clipboard images, pointer lock, wake lock, service worker, camera. On Android: Activity, OkHttp, `BitmapFactory`,
   `MediaCodec`, clipboard, camera, package installer. A README lists each such file, and why.
4. **Click to first frame under 500 ms** is a hard limit, and nothing is added per frame. Measure against the
   shipping client.
5. **Stored data is compatible**: the same `localStorage` keys and JSON as the client that ships, so machines and
   settings are kept both ways.
6. **Security is not optional**: tokens only go to their own machine and never into a log or an address shown; the
   same address rules (`links.ts`, `Routes.java`), origins, sandboxed plugin pages and signed updates.
7. Honest reporting. What was not run is said to be not run. No stubs that look finished: what is missing is in
   the README's "What is missing".

## The order

1. `core` and `stream`, at the same time. They do not depend on each other.
2. `web` and `android`, at the same time, on what 1 made.
3. The host serves the web client; the docs and changelog pages; everything measured against what ships.

Each step is reviewed and merged before the next one starts.

**1 January 2027:** all three steps are merged. Each folder's README has its numbers and what is missing. Still open
as a whole: the host on Windows (only compiled), real cameras, keyboards and mice, screen readers, package installation, and
the web client's size (407 KB for a machine's page, against 89).

## Working here

- The laptop has 7 GB of memory. Builds with `nice`, one heavy build at a time. Never an emulator or virtual machine.
- Blood: `~/.blood/bin/blood` (0.0.30; `blood guide`). Source for reading: `git clone --depth 1 --branch v0.0.30
  https://github.com/anomalyco/blood`, and `blood-web` at `902671ab369fa9dabde4d755c5154a99b82f4a38`, into a folder that git ignores.
- `blood check`, `blood lint` and `blood test` pass before a commit. Commit in small steps on your own branch. Never push,
  publish, deploy or open issues.
- AGENTS.md at the root applies: test hosts have their own `PEEK_CONFIG_DIR` and port, `peek install`, `uninstall` and
  `pair` are never run for real, test input never reaches the real desktop, stop what you start by its PID.
