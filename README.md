# peek

An instant-connect remote desktop host for LAN and Tailscale. The host stays idle at ~0% CPU and only captures while a browser tab is open and visible — connecting costs one WebSocket handshake and one frame (~12–22 ms local, ~130 ms over Tailscale).

Runs on **Windows** (DXGI Desktop Duplication, logon task or Windows service) and **Linux Wayland** (wlroots compositors: niri, sway, Hyprland, river). Any modern browser is the client.

![peek in a browser: the host's desktop with the toolbar at the top and the stats panel open on the left](docs/screenshot.png)

## Quickstart

```sh
npm install -g @peculiarnewbie/peek     # or: bun add -g, pnpm add -g
peek install                            # start at logon + firewall (add --service on Windows for lock/UAC)
peek pair                               # pair a browser via peek.peculiarnewbie.com (or direct URL)
```

Or try it once without installing:

```sh
npx @peculiarnewbie/peek pair
```

- **Hosted KVM:** [peek.peculiarnewbie.com](https://peek.peculiarnewbie.com) (or [next.peek.peculiarnewbie.com](https://next.peek.peculiarnewbie.com) for `next` builds) lists all your paired machines and connects directly over Tailscale.
- **Android:** [Download Peek for Android](https://peek.peculiarnewbie.com/android/) (Android 13+).
- **Self-update:** installed hosts check for updates automatically (`peek update`, `--check`, `--rollback`, `--channel next|stable`).

Platform details (Windows service & Ctrl+Alt+Del, Linux `/dev/uinput` & systemd, Tailscale Serve, firewall rules): **[docs/setup.md](docs/setup.md)**.

## Highlights

- **Fast first frame, low idle cost:** click-to-first-frame well under 500 ms; capture stops 5 s after the last viewer hides or disconnects.
- **Adaptive video & crisp text:** lossless WebP for text/flat UI, JPEG for still photos, moving WebP for small animations, and inter-frame **H.264 / VP8** for video and games (pure-Blood encoders + hardware MFT/VA-API where available).
- **Opt-in desktop audio:** 48 kHz stereo Opus loopback (WASAPI on Windows, PipeWire/PulseAudio on Linux), zero CPU while muted, mute state persisted per machine.
- **Phone & tablet friendly:** Trackpad (default) and Touch modes, pinch zoom, and an on-demand PC keyboard bar (Ctrl/Alt/Win/Shift, Fn, arrows, Send text).
- **Extensible plugins:** built-in **Vitals**, **Power** (Sleep/Wake-on-LAN), **Files**, and **Processes**, plus custom providers/plugins.

## CLI & Flags

| Command / Flag | Meaning |
|---|---|
| `peek` | Run the host in the foreground (prints direct URL + token) |
| `peek install [--service] [FLAGS...]` | Install autostart & firewall rule (re-run with no flags to keep saved flags; `--defaults` resets) |
| `peek uninstall` | Remove autostart and firewall rule |
| `peek pair [--serve-port <n>]` | Print a 5-minute one-time pairing link & QR code (starts peek if not running) |
| `peek clients` / `peek unpair <id>` | List or revoke paired browsers |
| `peek logs [-f] [-n <lines>]` | View host logs (works for background/service installs) |
| `peek update [--check\|--rollback\|--channel <name>]` | Manage self-updates |
| `--no-token` | Drop the token; accept Tailscale (and loopback) connections only |
| `--port <n>` / `--bind <ip>` | Listen port (default `9182`) and bind address |
| `--fps <n>` | Frame rate cap (default `60`) |
| `--view-only` / `--no-clipboard` | Disable input/clipboard or clipboard sync |
| `--web <origin>` | Allowed hosted client origin (`none` disables) |
| `--keep-gpu` / `--detach` / `--service` | Windows: keep GPU warm when idle / run hidden / service mode |

## In the client

Hover (or tap) the top dot to open the icon-only toolbar; pin it to keep it open.

- **Audio:** toggle desktop Opus audio (when supported by the host); choice persists across refreshes and reconnects.
- **Settings → Stream:** pick a **Bandwidth** cap (`Auto`, `2`, `5`, `10`, `20` Mbps), **Frame rate**, and **Resolution**, or expand **▸ Advanced** for presets (`Fast`, `Saver`, `Balanced`, `Crisp`), **Moving quality** and **Bandwidth cap** sliders, **Motion** (`Sharp`/`Soft`), and **Lossless text**.
- **Stats:** live FPS, receive rate, RTT/latency breakdown, 60 s bandwidth chart, collapsible **Details** and **Plugins** sections, **Download** JSON diagnostics, and a **Codec overlay** highlighting H.264 / VP8 / moving WebP / JPEG regions.
- **Plugins:** quick dropdown in the toolbar for enabled plugin pages (Files, Processes, etc.).
- **Mobile gestures:** Trackpad mode (drag pointer, tap = click, two-finger tap = right click, two-finger drag = scroll, pinch = zoom) or Touch mode, plus the bottom text/PC keyboard bar.

## Plugins & Providers

Four plugins ship with peek (**Vitals** on by default; **Power**, **Files**, and **Processes** off until enabled in **Settings → Plugins** or `peek plugin on <name>`).

Add your own with `peek plugin init <name> [--lang ts|py]`, validate with `peek plugin check`, and preview live with `peek plugin dev`. Try [Drop](examples/provider/drop/) (machine-to-machine text/file transfer) and [Snapshots](examples/provider/snapshots/) (desktop card previews). See [docs/providers.md](docs/providers.md), [sdk/](sdk/), [docs/plugin-release.md](docs/plugin-release.md), and [docs/frames.md](docs/frames.md).

## Security & Limits

- Every connection requires the host token or a paired browser token (stored hashed) and must come from a private, link-local, or Tailscale address with a valid `Origin`. See [docs/setup.md#security](docs/setup.md#security).
- **Windows:** lock/login/UAC screens require `peek install --service`; Ctrl+Alt+Del also requires the Windows software SAS policy. Desktop audio on virtual software mixers (e.g. ASUS Sonic Studio) scales with Windows' master volume.
- **Linux:** requires a wlroots Wayland compositor (not GNOME/KDE); drawn cursor is always an arrow.
- **Browser:** Fullscreen keyboard lock (Win, Alt+Tab, Ctrl+W) requires Chrome/Edge over HTTPS; clipboard images require HTTPS.

## Build from source

peek's host and browser client are written in **Blood** (`experiments/blood-host/` and `experiments/blood-app/`):

```sh
cd experiments/blood-app/web && python build.py
cd ../../../client && bun install && bun run build:plugin-dev
cd ../experiments/blood-host
python scripts/win-codecs.py              # Windows only (static libopus + libvpx)
bun scripts/embed.ts && blood test && blood build --release --lto=thin -o peek
```

Full build, benchmark, architecture, and release instructions: **[docs/development.md](docs/development.md)** and **[experiments/blood-host/WINDOWS.md](experiments/blood-host/WINDOWS.md)**.

## Docs

- [Setup, Windows Service, Tailscale & Security](docs/setup.md)
- [Architecture, Building & Releasing](docs/development.md)
- [Windows Blood Host Guide](experiments/blood-host/WINDOWS.md)
- [Providers Protocol](docs/providers.md) · [Plugin Releases](docs/plugin-release.md) · [Page Frames](docs/frames.md) · [SDKs](sdk/)
