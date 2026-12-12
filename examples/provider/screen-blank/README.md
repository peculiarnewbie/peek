# Screen Blank

This Linux example controls the laptop backlight while you view it remotely.
It needs Node.js and permission to run `brightnessctl` on the selected device.
With display power management enabled, it also uses Niri in the host session.

```sh
peek plugin check examples/provider/screen-blank
peek plugin add --link examples/provider/screen-blank
```

Use **Blank screen** on the machine card or in Stats. To keep a shortcut
in the desktop toolbar, pin Screen Blank under **Settings → Shortcuts**.
Choose **Restore screen** to recover the saved brightness. Restore it before
removing or disabling the plugin. Preview mode also runs real display commands.

Upgrading from 0.1 keeps the saved brightness, settings and pinned shortcut.
If a button was already on screen during the upgrade, reopen the toolbar
or refresh the page. Version 0.2 rejects the old button format.

- `device` selects a backlight by name. Leave it empty to use the backlight class.
- `dpms` controls whether Niri can power the display off. Disable it for
  backlight control alone.
- `idle_seconds` is the delay after the last viewer leaves, five seconds by
  default. A returning viewer cancels the timer. Blanking an already idle
  machine turns the display off immediately when display power management is on.

The [provider](index.mjs) keeps the original brightness in
`PEEK_DATA_DIR/state.json` across restarts. It listens for screen events and
calls `refresh()` when the viewing state changes or the timer fires.
The [SDK](../../../sdk/README.md#refresh-after-an-external-change) handles
Stats subscriptions, refresh after an action, and view-only controls.
The provider also ignores screen events in view-only mode.

The folder includes its own copy of `sdk/peek.mjs` so it works when copied
out of the repository. After changing the SDK, copy the updated file here.
Run `node --test sdk/test/*.test.mjs` from the repository root to check the
copy and exercise the provider with simulated display commands.
