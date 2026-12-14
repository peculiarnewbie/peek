# Provider pages in frames

A provider can have a page of its own, written with anything a browser runs. The machine serves the page, and the client shows it in a frame. Released in 0.3.0, as contract version 1.

This started as a spike, and records it. The follow-up hardening and current
release gates are in [plugin-release.md](plugin-release.md), including
contract versioning, bounded sockets, linked-path checks, CLI/package tests,
and automatic frame-ticket recovery after a host restart.

## How it works

1. **The provider names a folder** in what it says of itself: `{"page": "C:\\…\\page"}`, or a path relative to the folder it runs in (a plugin's own: `{"page": "page"}`). A folder that is not there gives no page, and peek's log says so. The descriptor (`/.well-known/peek`) doesn't show the path, only `"frame": true`.
2. **Peek serves that folder** at `/p/<name>/` on the machine. Only plain file names are allowed, and nothing outside the folder is served. The page may be framed only by the hosted client and by the machine's own pages (`frame-ancestors`).
3. **The client asks for a ticket**: `POST /api/frame/<name>`, with its token in the JSON body or `Authorization: Bearer <token>`. A ticket lasts up to 12 hours for that installation and access mode, including across restarts with the same configuration. The token never enters the frame.
4. **The client opens a frame** at `https://<machine>/p/<name>/#ticket=…`:
   - sandbox: `allow-scripts allow-same-origin allow-forms`;
   - no top navigation, no pop-ups, no dialogs;
   - `fullscreen` and `clipboard-write` are handed over on purpose;
   - the box always names the provider and the machine.
5. **The page opens its own socket** to its provider: `/api/frame/<name>/ws?ticket=…`, from its own origin only.
   - Text and binary pass both ways, as they are.
   - The provider sees the channel open with `{"from":"page"}`.
   - On a view-only host, `do` and `peer` are refused, and binary is refused too. Providers must enforce view-only for their own text commands.
6. **The client sends its colours** once the frame loads (`{"t":"theme","vars":{…}}`), only to the machine's origin.

Peek checks the issuing pairing on every new socket, including the Plugins
page. Unpairing closes that browser's desktop, plugin and management sockets
with code `4403` and blocks reconnections. Work already accepted by the host
may finish. Tickets issued with direct host access follow the host token
or tokenless mode. A change to view-only mode, a different install source or
a reinstall under the same name requires a fresh ticket. The page SDK requests
one from its parent on close code `4403`. Pages using the old ticket format
may need to be reopened once after upgrading.

The plugin list reports the enabled choice as `on`, a live process as
`status.running`, and a current startup announcement as `status.ready`.
`status` is null when no process is supervised. A page is available only
after that announcement, including for the built-in Files and Processes apps.
During restart backoff discovery drops `frame` and ticket requests return 404.

### Page SDK

See the [SDK guide](../sdk/) for typed calls, read-only queries, subscriptions,
app routes, toolbar shortcuts, file offers and TypeScript declarations. A page
sends `{t:"peek-hello"}` on startup. A supporting parent checks the frame
window and origin and replies to that origin with
`{t:"peek-capabilities",version:1,client:"hosted"|"direct",features:[…]}`.
Current features include `theme`, `renew-ticket`, `changed`, `context`,
`route`, `screen` and `settings`. A hosted page opened with a paired browser
and a provider remote declaration may also receive `machine-operations`.
Direct pages never receive that feature. An older parent can ignore the
greeting. No socket waits for it, and no credentials are shared.

Import `connect` from `/p/_sdk.js` inside a plugin page. It uses the page's
path and frame ticket, applies the client's theme variables, and reconnects
after a drop. If the ticket is refused, it asks the parent for a fresh one.

```js
import { connect } from '/p/_sdk.js';

const link = connect({
  onOpen: () => link.send({ t: 'view', place: 'page' }),
  onJson: message => console.log(message),
  onContext: ({ route, visible, viewOnly }) => console.log(route, visible, viewOnly),
});
```

`onBinary` receives an `ArrayBuffer`, `onFile` receives file offers, and
`onClose` receives the WebSocket close event. `send` and `sendBinary` return
whether the socket was open and the message was queued. Call `close()` to
stop reconnecting, or `notifyChanged()` to ask the parent to refresh providers.

The [Notes provider](../examples/provider/frame/provider.mjs) uses
`await publishBinary(waveform)` to send a block of 32 floats to every open
app page. The SDK calls `waveform` once per update while there are listeners.
The [page](../examples/provider/frame/page/index.html) draws the samples in
`onBinary` and submits text through `link.call('note', text)`. A successful
action refreshes the notes snapshot on all open pages.

When the page greets the parent and when route or tab visibility changes,
the parent sends `{t:"peek-context",version:1,route,visible,viewOnly}` to
the frame's origin. The SDK passes the last three fields to `onContext`.
The root route is `null`. An older host can leave `viewOnly` unknown
(`null`). Enforce permissions in the provider regardless of this hint.

The parent checks the current frame window, origin and ticket request. It
derives the provider and machine itself. The page may request three things.

| SDK method | Message | Effect |
|---|---|---|
| `setRoute(route, {replace})` | `{t:"peek-navigate",to:"route",route,replace}` | Set a route or `null`. On the hosted site `replace` defaults to `false`, adding a history entry. |
| `openSettings()` | `{t:"peek-navigate",to:"settings"}` | Open Plugins at this provider. |
| `returnToScreen()` | `{t:"peek-navigate",to:"screen"}` | Show this machine's screen. |

The parent ignores navigation from hidden tabs. Leaving the page requires
recent user activation, so request settings or Screen from a click or tap.
The methods return whether the SDK sent the request. Check capabilities
and provide a fallback for older clients.

```js
tabs.completed.onclick = () => {
  if (!link.setRoute?.('completed')) render('completed');
};
settings.onclick = () => { link.openSettings?.(); };
```

The hosted address is `/screen/<machine>/<provider>/<route>`. The app owns
the final segment, which accepts 1–96 ASCII letters, digits, `_` or `-`.
Treat it as public UI state. Keep secrets, paths and commands out of it.
Changing the route reuses the open page and socket.

### Operations across machines

When `machine-operations` is present, the page can ask its hosted parent to
choose another paired machine for one declared operation.

```js
const handle = await link.pickMachine('summary'); // call from a click or tap
const totals = await link.invokeMachine(handle);
```

The parent checks the source page ticket and asks the other paired hosts
whether the same provider offers this operation with the same contract and
effect. The picker marks incompatible and unreachable machines unavailable.
Names, hosts, tokens and grants stay in the hosted document. Each frame has
one selection at a time. A new selection, a reload or hiding the tab clears
the previous one. Its opaque handle expires after 60 seconds and is consumed
by the first invocation, including a cancelled write.

The hosted picker lets the user choose a destination. A write, or a read with
arguments, asks for a second confirmation. Arguments are limited to 4 KiB and
replies to 16 KiB. The app receives only the returned value or an error.
Keep credentials and other secrets out of operation arguments and results.
Providers are responsible for keeping read handlers read-only.

When the parent also advertises `machine-files`, a hosted page may pass a
single `File` to a write operation declaring `file: true` on both hosts.
Call `link.invokeMachine(handle, args, { file })`. The picker displays the
filename and byte count before it asks for approval. Only the metadata goes
in the grant. The browser uploads the bytes directly to the destination
over HTTPS after approval. The 64 MiB file limit is independent of the
JSON limits. See [Drop](../examples/provider/drop/) for a complete example.

See [private provider operations](providers.md#private-cross-machine-operations)
for the ABOUT declaration, authentication boundary and kind 9 provider frame.

## Where a page shows

- **In place of the screen,** at `/screen/<machine>/<provider>` on the hosted client.
  - A tab bar has Screen and each app with a page; the toolbar gets a button for each app too.
  - Back, Forward, bookmarks, Favorite and reloads preserve the app route.
  - Opening an app directly takes a frame ticket and no desktop socket.
    Screen opens that socket on demand. Switching back to an app pauses
    the connected desktop until the user returns.
- **In a panel over the screen,** on the client a machine serves itself, opened from a toolbar button for each app. Its route stays in memory until the panel closes.
- **Manage** opens the Plugins page from the hosted machine list or plugin overview. Both clients also offer it under Settings.

## Downloads

A provider can hand peek a file. On the pipe, `OFFER` (kind 8) is sent on the page's channel with `{"path": …, "name": …, "ref": …}`.

1. Peek makes a link that works once, within a minute.
2. Peek sends the link on that channel: `{"t":"file","ref":…,"url":"/api/frame/<name>/file/<id>","name":…,"size":…}`.
3. The page opens the link. Peek streams the file as a download (`Content-Disposition`, with the name in UTF-8), and the browser's download manager takes it from there.

The frame needs `allow-downloads` for this. Which files a provider may offer is its own business: it runs as peek's user, and could send the bytes itself.

`apps/files` is a file explorer built into peek, off by default. Turn it on and choose folders on the Plugins page. It is also buildable alone as an example plugin in its own Rust crate (with `serde_json` and the Rust provider SDK):
- the machine's owner names the shared folders in its settings;
- the browser can't add a folder;
- paths are checked after links and junctions are followed;
- hidden files are skipped: names starting with a dot, Windows' own files, and anything marked hidden or system;
- it's read-only.

## Plugins

A plugin is a folder with a `peek-plugin.json`:

```json
{
  "name": "my-files",
  "version": "1.0.0",
  "description": "Browse the folders you share, and download their files.",
  "run": ["bin/peek-files"],
  "settings": { "folders": { "label": "Shared folders", "kind": "folders", "default": [] } }
}
```

- **Its name:** lowercase letters, digits and dashes, and none of peek's own (`screen`, `vitals`, `power`, `plugins`, `files`, `processes`): the example above is `my-files`, as `files` is built in.
- **Where it lives:** `plugins/<name>/` in peek's config folder, or its source folder if linked.
- **How it starts:** `run` is started in that folder. Its first word is a program on the machine (`node`), or one the plugin brings (`bin/peek-files`, which is `bin\peek-files.exe` on Windows).
- **What it's written in:** anything that reads and writes its stdin and stdout. The examples are one of each: `files` in Rust (a 213 KB program, which ran in about 4 MB, 0.6 MB of it its own), `frame` (notes) in Node (an idle Node is about 35 MB).
- **What isn't copied:** a folder's `.git`, and `target/`, where building a Rust plugin leaves its output.
- **Its data:** `PEEK_DATA_DIR` names a separate folder for persistent data.
- **Default state:** `on_by_default` is an optional boolean, true by default.
- **Its version:** `version` is an optional string shown when inspecting a plugin.
- **Its settings** (kinds `folders`, `text`, `switch`) reach it as JSON in `PEEK_SETTINGS`.
- **What it needs:** peek checks `needs` and says what's missing. It doesn't bundle a runtime.

### Managing them

The **Plugins** page is peek's own page, served by peek itself at `/p/plugins/`, and opened from Settings → Manage plugins. It lists:
- peek's own providers;
- commands added with `peek provider add`;
- plugins.

For each it shows whether it runs, how often it has started, how it last ended, its recent log, and what it runs. You can turn each on and off and restart it, and for plugins also change settings and remove. None of this restarts peek.

### Installing

From a folder on the machine, an https git address, or an npm package:
- `peek plugin add <source>` on the machine;
- or the Plugins page, which first fetches the plugin to look at, then shows exactly what it runs (with peek's user's full rights), what it needs, and whether it brings npm dependencies (installed without their install scripts).

Peek can't hold a plugin to what it says it does; the page says so.

For local development, `peek plugin init my-plugin` generates a Node provider,
a local SDK, a manifest and a page. Use `--lang ts` for TypeScript on Bun,
`--lang py` for Python or `--dir <path>` to choose
the target. Run [`peek plugin check ./my-plugin`](../sdk/README.md#check-a-plugin-before-linking-it)
to check the manifest and local programs without executing the plugin.
For trusted code, [`peek plugin dev ./my-plugin`](../sdk/README.md#preview-a-plugin-as-you-edit)
previews the live provider and its page on loopback with temporary data.
It reloads page edits, restarts on provider edits and reports errors in
the live ABOUT. It has no paired machines or desktop.

Run `peek plugin add --link ./my-plugin` to use the folder in
place, with its runtime and dependencies already available. Reload the page
after editing its assets, and restart the provider after editing its code.
Removing a link keeps the source folder.

`peek plugin update <name> [source]` updates an installed plugin, using its recorded source if none is given. Settings that remain valid, its on/off state and its data are kept. Removing a plugin keeps its data; `peek plugin remove <name> --purge` deletes it, including data kept after an earlier removal.

### Who may change what

- **Any paired browser:** can look.
- **A view-only machine:** refuses everything else.
- **Remote install** (`peek plugin remote-install on|off`): when off, a browser can only turn plugins on and off and restart them. Installing, removing and settings are refused. It defaults to off for a Windows service and on for other hosts. An explicit setting takes precedence.
- **Never possible:** turning off the screen, or removing peek's own providers.
- **npm names and git addresses** are checked before anything runs; nothing goes through a shell's parsing.

### The client

A paired browser can send the Plugins page's requests without the page: `POST /api/plugins` with `{ "token": …, "t": "list" }`, or `on`, `inspect`, `install`, `update`, and so on, answered as on the page's socket and under the same rules above. The hosted client asks for `{"t":"list","summary":true}` with the same authentication. The summary omits the fixed screen, command lines, settings, data inventory and logs. It includes installation state and runtime status (`running`, `ready`, `starts`, `ended`) when supervised. Older machines may return the full list and omit `ready`. The client uses the current discovery descriptor to decide which pages to offer. A view-only machine refuses mutations. Disabling remote installs still permits `on` and `restart`.

A page can tell the client the machine's providers changed (`postMessage({t:"changed"})`). The client listens only to the machine's own origin, and re-reads the providers. That's how a plugin's tab appears as soon as it's installed.

## Why the sandbox can be loose

The page runs as the machine's origin, never as the hosted client's. So the browser keeps it away from the client's page and storage, which hold the token for every machine.

`allow-scripts` with `allow-same-origin` is only an escape when the frame shares its parent's origin, and here it doesn't. What the page can reach on the machine, its provider already has: the provider runs as peek's user and can read peek's token file.

## Checked in a browser (Chrome)

Setup:
- the hosted client, built, and served with the site's own headers (port rule widened to reach a test copy on :10000);
- a test copy of peek on this PC through Tailscale Serve;
- `examples/provider/frame`.

Results:
- **What the page could do:**
  - draw a live chart from binary samples (32 floats at 30 Hz, about 4 KB/s);
  - take typed notes, which the provider kept;
  - use its own storage;
  - use WebGPU.
- **What was blocked:**
  - reading the client's storage, page or address (SecurityError);
  - navigating the client's tab (blocked by the sandbox);
  - opening a window (blocked by the sandbox).
- **Refused by the server:** no token, another site's origin, paths that leave the folder, a provider with no page.
- **A fault found and fixed:** focus moving into the frame paused the screen as if the window had gone to the background.
- **The file explorer, as its own page:**
  - it browsed two shared folders;
  - a non-ASCII file name (`Résumé – final.txt`) downloaded under its own name;
  - a 1 GB file downloaded through the browser and Tailscale Serve in about 6 s on this PC, with peek steady at about 32 MB.
- **Refused, driving the provider directly:**
  - `..`;
  - a junction that leads out of a share (not listed either);
  - backslashes;
  - absolute paths;
  - a hidden file;
  - an unknown share;
  - a folder asked for as a file;
  - a link used a second time;
  - another provider's ticket;
  - the right ticket from another origin.

- **files, again, rewritten in Rust** (test copy, driven as its page does):
  - installed from its folder over the Plugins page's socket, with nothing needed on the machine and its `target/` left behind;
  - every refusal above held again, and a file marked hidden by Windows was left out (the Node version didn't look at attributes);
  - the non-ASCII download and a single-use link, as before; 64 MB downloaded whole;
  - its page, unchanged, worked against it;
  - about 4 MB working set and 0.6 MB private, against about 35 MB for an idle Node.
- **Plugins, in the browser** (built hosted client, test copy through Serve):
  - files installed from a folder and running, without restarting peek;
  - its shared folder set in its settings (a folder that doesn't exist was refused), and files restarted sharing it;
  - notes installed, with its tab appearing at once;
  - two client faults found and fixed: a tab that didn't appear after a restart, and the frame reloading whenever the machine's saved data changed.
- **Plugins, over the page's socket:**
  - on, off and restart;
  - the screen refused as a thing to turn off;
  - removal, which deletes the folder;
  - a view-only machine refusing all changes;
  - with remote install off, install, remove and settings refused while on and off still worked;
  - bad sources refused before anything ran: an npm name with `&`, http, a folder with no manifest, a made-up id;
  - a real GitHub repository cloned and refused for having no manifest;
  - a missing npm package refused with npm's own 404.

## Open questions

- **The page's files aren't behind the ticket.** Anyone who can reach the machine can fetch them, like peek's own page. Its data is behind the ticket.
- **The origin is shared.** The page shares an origin with the client the machine serves itself, which keeps that machine's token. The provider has that token anyway; a separate origin would need another Serve port.
- **Port 443 only.** The site's policy allows Tailscale names on port 443 only, for frames as for everything else.
- **Mobile Safari and Firefox are untested.** So is Chrome's local network prompt from inside a frame.
- **No frame on a machine's card yet.**
- **Pausing the screen on a page wasn't seen working.** The test tab was in the background, so the screen read 0 fps whatever was shown.
- **Not tried across two machines.** All of it ran on one PC: a test copy of peek, reached through Tailscale Serve.
- **The explorer can't search** beyond the folder it shows, and has no previews.
- **`peek plugin` commands weren't run here.** On a machine with the service installed they act on the service's config folder, which needs an administrator. They're covered by unit tests through the same code.
- **No automatic updates.** Peek does not check for newer versions.
- **No real install from npm or git.** No plugin is published yet.
- **Under the service, `node` must be on the machine's PATH,** not just the user's: a Node from a per-user installer like scoop won't be found by SYSTEM. A plugin that brings its own program doesn't have this problem.
- **A plugin that brings a program needs one for each OS and processor.** A folder holds the one for its machine; how a git repository or an npm package would carry several (npm's per-platform packages, as esbuild does, say) isn't decided.
- **A page's socket can't tell a refused ticket from a dropped connection** in every client: Bun saw 1006, not 4403.
