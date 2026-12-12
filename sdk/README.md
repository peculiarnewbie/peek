# Build a Peek plugin

Create a working counter with a machine card, a Stats view and its own browser page.
Run these commands on the machine that will host it.

```sh
peek plugin init counter --lang ts
peek plugin check ./counter
peek plugin dev ./counter
```

| Language | Flag | Required on the host | Edit |
| --- | --- | --- | --- |
| JavaScript | `--lang js` (default) | Node.js | `provider.mjs` |
| TypeScript | `--lang ts` | Bun | `provider.ts` |
| Python | `--lang py` | Python 3.7+ | `provider.py` |

The starter includes the provider SDK and TypeScript declarations for the page.
There is no package install. The TypeScript starter includes a `tsconfig.json`
for `tsc`. Bun runs it directly. A generated plugin keeps its own copy of the
helper when Peek upgrades. To adopt a newer helper, compare your copy with
a fresh starter and update the matching declarations.

Open the URL printed by `dev`. Click **Increment** and watch the card, Stats
and app update together. Save a change to `page/index.html` and the count
stays put. Change the provider and the count starts over.

## Check a plugin before linking it

Run `peek plugin check` inside the plugin folder, or give it the folder path.
It reads the local files without starting the provider, installing packages,
contacting a host or changing Peek's configuration.

- The checker uses the installer's rules for names, contract versions and
  setting defaults. It looks up `run[0]` and `needs` on this machine and checks
  direct script paths such as `node provider.mjs`, `bun provider.ts` and
  `python3 provider.py`. A service account may have a different PATH.
- Unknown manifest fields, missing `node_modules` for declared dependencies
  and a `page/` folder without an accessible `index.html` produce warnings.
  A plugin with no page is valid.
- Use `peek plugin check ./counter --json` in CI. Standard output contains
  one object with `name`, `program`, `errors` and `warnings`. The first two
  can be null. Exit status is 1 for check errors and 0 for a clean result
  or warnings alone.

To check a saved [ABOUT announcement](../docs/providers.md#talking-to-peek),
save the JSON payload alone in a file such as `about.json`.

```json
{"places":["card","page"],"page":"page"}
```

Run `peek plugin check ./counter --about ./about.json`. The file path is
relative to your working directory. The announced page folder is relative to
the plugin. The checker counts the exact bytes in the file, including whitespace,
against the 4096-byte limit. It checks the page entry point, places, events,
peer flag and any remote operation declaration.

This checks your sample. Only starting a trusted provider can tell you what it
actually sends, whether its imports resolve and whether it answers requests.

## Preview a plugin as you edit

Run `peek plugin dev` in the plugin folder or pass its path. **Only preview
code you trust.** Peek starts the real program in that folder with your OS
permissions, PATH and environment. Even view-only mode lets the program
itself read files, write files and use the network. Supply its dependencies
before starting.

The private URL opens a local page with the machine card, Stats, toolbar,
app, recent stderr and diagnostics for the live ABOUT announcement. Keep
the URL private because it includes a session token. Peek listens on
`127.0.0.1` on a free port. To choose a different port, use a non-default
port such as `peek plugin dev ./counter --port 9321`. The preview runs one
plugin without pairing, desktop capture, installed plugins or other machines.

- Saving files in the announced page subfolder reloads the app and keeps
  the provider running. Other source or manifest changes restart it. The
  preview stays open on errors so you can fix them and save again.
- Peek checks file metadata every 300 ms and waits for a quiet interval.
  It skips directory symlinks, `.git`, `node_modules`, `target`, Python caches
  and common editor temporary files. Use **Restart** for changes outside
  the watched tree or after installing dependencies.
- **View only** restarts the provider with `PEEK_VIEW_ONLY=1` and blocks
  actions. Start with `--view-only` to lock the session in that mode.
- The provider starts even if `on_by_default` is false. It gets manifest
  defaults in `PEEK_SETTINGS` and temporary `PEEK_CONFIG_DIR` and
  `PEEK_DATA_DIR` folders. Files in its data folder survive restarts under
  the same name. Ctrl+C stops the preview and removes those folders.

When you're ready to use the plugin on a machine, run
`peek plugin add --link ./counter`. Open the counter from the app list and
change its label in **Manage plugins**. A linked plugin runs with the host's
rights and needs a manual reload for page edits or a restart for provider
edits. Removing the link keeps the source folder.

## Start with one card

Replace the generated provider with this to see a card on Machines. The page
and Stats view are optional.

```js
import { definePlugin, text, button } from './peek.mjs';

let count = 0;
await definePlugin({
  card: () => [text(count), button('Increment', 'increment')],
  actions: { increment() { count++; } },
});
```

```python
from peek import button, define_plugin, text

count = 0

def increment(_):
    global count
    count += 1

define_plugin(
    card=lambda: [text(count), button("Increment", "increment")],
    actions={"increment": increment},
)
```

The counter lives in memory and resets on restart. Use `settings` for the
owner's choices and `dataDir` (Python `data_dir`) for files that should survive
an update or restart. Define settings in [the manifest](../docs/plugin-release.md).

| SDK option | Where it appears | Protocol v1 |
| --- | --- | --- |
| `card` | Machines on the hosted site | `places: ["card"]` |
| `stats` | Stats while the panel is open | `places: ["page"]` |
| `toolbar` | One optional shortcut in the hosted toolbar | `places: ["toolbar"]` |
| `app` | A separate page on either client | `page: "page"` or `app.directory` |

Return an array of [items](../docs/providers.md#views) or an object with
`items` and optional `title` and `aside`. A card may include `again` (refresh
delay in seconds) and `record` (JSON to keep for the machine). For an app,
return an event such as `{ t: 'counter', count }` from `app.snapshot`. Peek
sends it on open and refreshes open apps and Stats views after each successful
action. An active Stats view is requested again after a provider restart.

A card can show a live image with `{ kind: 'thumbnail', jpeg, alt: 'Desktop snapshot' }`.
Use a base64 JPEG without a URL prefix, at most 320 × 200 pixels and 48 KiB
encoded. Provide up to 160 characters of alt text. The hosted client omits
thumbnail items from saved cards. Keep private pixels out of the persistent
`record` and include a status line for older clients. See
[Snapshots](../examples/provider/snapshots/) for a complete example.

### Refresh after an external change

Call `await refresh()` in JavaScript or TypeScript, or `refresh()` in Python,
when a timer, file watcher or host event changes what people are looking at.
It runs `stats` and `app.snapshot` for open subscriptions. With no subscribers
it does no rendering. Cards and toolbar shortcuts update on their next
request. Successful actions and remote writes already refresh automatically.

```js
import { definePlugin, refresh, text } from './peek.mjs';

let watching = false;
await definePlugin({
  stats: () => [text(watching ? 'Viewing' : 'Idle')],
  onScreen(state) {
    watching = state === 'active';
    return refresh();
  },
});
```

In Python, import `refresh` from `peek` and call it after updating state in
`on_screen`. JavaScript combines overlapping calls into one queued refresh.
Python serializes refreshes with provider callbacks. Keep render functions
free of side effects and stop timers in `onShutdown` (`on_shutdown`).
For a single app event, use `publish` instead.

The [Screen Blank example](../examples/provider/screen-blank/) updates Stats
both when viewing stops and when its idle timer turns the display off.

### App links and toolbar shortcuts

Give your app a page and link to it from a card or Stats with
`openApp('Review queue', 'queue')` or Python's `open_app("Review queue", "queue")`.
Omit the route to open the app's root. A route is a single public segment of
1–96 ASCII letters, digits, underscores or dashes. It can appear in browser
history and bookmarks. Keep secrets, file paths and private data out of it.

Add a `toolbar` callback to offer a hosted shortcut. The SDK advertises it
automatically. In **Settings → Shortcuts**, the user can pin the first valid
button per provider and machine. The desktop reads pinned views when the
toolbar opens after the first frame, and refreshes the action after use.
There is no polling.

```js
import { button, definePlugin, openApp, text } from './peek.mjs';

const queue = ['Build thumbnails', 'Index photos'];
await definePlugin({
  card: () => [text(`${queue.length} waiting`), openApp('Review queue', 'queue')],
  app: { snapshot: () => ({ t: 'jobs', queue }) },
  toolbar: () => [button('Run next', 'run', undefined, {
    icon: 'play', note: queue[0], disabled: queue.length ? undefined : 'Queue empty',
  })],
  actions: { run() { queue.shift(); } },
});
```

In Python, use `toolbar=lambda: [button("Run next", "run", icon="play")]`.
See [button options and icons](../docs/providers.md#buttons) and the
[complete Jobs example](../examples/provider/jobs/README.md) with its page.

### Operations across machines

Opt in on both machines. Declare only the operations another copy of the
app may call. For example, add these handlers to a queue provider with an
app page.

```js
import { definePlugin } from './peek.mjs';

const queue = ['Build', 'Test', 'Package'];
const summary = () => ({ waiting: queue.length });
const runNext = () => { queue.shift(); return summary(); };
const snapshot = () => ({ t: 'jobs', queue });
await definePlugin({
  remote: {
    contract: 'peek.jobs.v1',
    operations: {
      summary: { label: 'Read queue totals', effect: 'read', run: summary },
      runNext: { label: 'Run the next job', effect: 'write', run: runNext },
    },
  },
  app: { snapshot },
});
```

Python uses the same shape. The callback receives one argument, even when
it is `None`.

```python
from peek import define_plugin

queue = ["Build", "Test", "Package"]

def summary(_):
    return {"waiting": len(queue)}

define_plugin(remote={
    "contract": "peek.jobs.v1",
    "operations": {
        "summary": {"label": "Read queue totals", "effect": "read", "run": summary},
    },
})
```

JavaScript and Python validate the contract, operation names, labels and
effects before sending ABOUT. Keep the declaration and the complete ABOUT
under its 4096-byte limit. Do not return secrets or machine details. Read
handlers must remain read-only. Peek relies on your implementation of
`effect: "read"`.

The hosted page compares provider, contract, operation and effect on the source
and destination before allowing a selection. A read with no arguments runs after
the choice. Writes and reads with arguments require approval. Arguments are
limited to 4 KiB, results to 16 KiB, and a selected operation gets a one-use
handle that expires after 60 seconds. See the [provider operation contract](../docs/providers.md#private-cross-machine-operations).

## Reads, writes and events

- Register writes under `actions`. A button's third argument or a page's
  `call` argument reaches the handler as one value. In Python the handler
  receives `None` for an omitted argument. Validate inputs before using them.
- A page can also call `queries`. Keep them read-only. A view-only machine
  still allows queries and app links. The SDK hides card and Stats buttons,
  disables toolbar actions and refuses writes and inbound binary data.
  Use `viewOnly` (`view_only`) to disable write controls in your own page.
  The SDK can't make your own query implementation read-only.
- Call `await publish({ t: 'progress', percent: 25 })` from a JavaScript handler
  to send an update to every open app page. Python uses
  `publish({"t": "progress", "percent": 25})`. Keep private replies in the
  handler's return value.
- Use `await publishBinary(bytes)` or Python's `publish_binary(data)` to send
  samples to open app pages, including view-only pages. Both return the
  number of recipients. Pass a function instead of bytes to generate a
  single shared sample only when an app is listening. JavaScript accepts
  `Uint8Array` or `Buffer` and supports async functions. Await each send
  before generating more data. See [Notes](../examples/provider/frame/provider.mjs).
- `onScreen` (`on_screen`) receives `active` or `idle` from the host on channel
  zero. `app.onBinary` (`app["on_binary"]`) receives bytes and can return
  bytes or a JSON message such as `{ t: 'got', bytes: data.byteLength }`
  to just the sending page. View-only sessions cannot send binary input.
  Return `offer(absolutePath, name)` from a page handler for a one-use download.
  Choose and validate the file in the provider. Never offer a path supplied
  directly by the page.
- Use `log(line)` for the plugin log and `onShutdown` (`on_shutdown`) for
  cleanup on stdin EOF. Keep stdout for the pipe. JavaScript callbacks may
  return promises. Await `log` in JavaScript. Python callbacks are synchronous.
  Both helpers process one request at a time and skip payloads over 1 MiB.
  Use the [raw protocol](../docs/providers.md) for custom streaming or framing needs.

## In the page

The host serves `/p/_sdk.js` to the page. The generated `page.d.ts` describes
that import. Include it in your page project for type checking.

```ts
import { connect } from '/p/_sdk.js';

const link = connect<
  { counter: { count: number; viewOnly: boolean } },
  { increment: () => void },
  { echo: (text: string) => string }
>();
const stop = link.subscribe('counter', ({ count }) => console.log(count));

// Call these from the UI once connected.
const increment = () => link.call('increment');
const echo = (value: string) => link.query('echo', value);

function dispose() {
  stop();
  link.close();
}
```

`call` sends `{ t: "do", do: { t: name, args }, ref }`. `query` sends
`{ t: "query", query: { t: name, args }, ref }`. Both resolve with the
`value` of a `result` reply or a `file` offer. For your own protocol use
`link.request<Reply>(message)`. It adds a top-level `ref` and resolves with
the whole reply. Echo the same `ref` in success and error messages. The SDK
reserves `peek:` followed by digits for its references.

Each accepts a final `{ timeoutMs, signal }` option. Pass `undefined` for
omitted method arguments before options. Calls reject on refusal, timeout
(default 15 seconds), cancellation or disconnect. At most 128 can be pending.
Cancelling stops waiting locally. A write may already have succeeded. Read
the current state after reconnecting. Writes are never replayed.

Use `send` and `sendBinary` for one-way messages. Subscriptions survive
reconnects until unsubscribed or closed. Unsolicited messages also reach
`onJson` or `onFile`. `link.capabilities` starts as `null`. Supporting parents
report their client and available features through `onCapabilities`. Older
parents can ignore the greeting. For older hosts, the generated page shows
how to fall back to `send` and `onJson`. See [page lifecycle and tickets](../docs/frames.md).

`link.context` starts as `null`. The parent sends `onContext` the route, tab
visibility and view-only state. Older hosts may report `viewOnly: null`.
Use `setRoute(route, { replace })` for an app view or pass `null` for the root.
Call `openSettings()` and `returnToScreen()` directly from a click or tap.
The parent checks for a user gesture and a visible tab.

```js
const link = connect({
  onContext: ({ route, viewOnly }) => render(route, viewOnly),
});

queueTab.onclick = () => {
  if (!link.setRoute?.('queue')) render('queue');
};
settingsButton.onclick = () => { link.openSettings?.(); };
```

A return value of `true` means the SDK sent the request. Wait for context
to confirm a route change. Older parents may omit these features, so keep a
local fallback and hide controls that need unavailable capabilities.

When capabilities include `machine-operations`, a hosted page may ask the
parent to choose a destination for one operation. Call `pickMachine` directly
from a click or tap, then pass its opaque handle once to `invokeMachine`.

```js
summaryButton.onclick = async () => {
  try {
    const handle = await link.pickMachine('summary');
    const totals = await link.invokeMachine(handle);
    renderTotals(totals);
  } catch (error) {
    status.textContent = error.message;
  }
};
```

Both calls take a final `{ timeoutMs, signal }` option. Use
`invokeMachine(handle, args, options)` for JSON arguments, or pass
`undefined` in place of `args`. The default timeout is 90 seconds. Cancelling
stops waiting. Check the destination before retrying a write.

### Send a file with a machine operation

Declare a file operation on both machines. The receiver gets a temporary
path from the host. Save the file before returning and choose a new local
name. Keep `file.name` for display. The path and bytes never go in `args`.

```js
import { copyFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { definePlugin, dataDir } from './peek.mjs';

await definePlugin({
  app: {},
  remote: { contract: 'example.files.v1', operations: {
    save: {
      label: 'Save one file', effect: 'write', file: true,
      async run(args, file) {
        await mkdir(dataDir, { recursive: true });
        await copyFile(file.path, join(dataDir, randomUUID()));
        return { saved: true };
      },
    },
  } },
});
```

In your page, check for `machine-files` in `link.capabilities.features` and
call `pickMachine` directly from a click or tap.

```js
const handle = await link.pickMachine('save');
await link.invokeMachine(handle, null, { file: input.files[0] });
```

Python uses `"file": True` and `run(args, file)`. The file dictionary has
`name`, `size` and `path`. The host accepts one file up to 64 MiB per
approved write. Normal JSON limits still apply. Both the host and SDK
refuse uploads on view-only machines. [Drop](../examples/provider/drop/)
also shows how to offer an existing file for download and forwarding.

The page receives no machine list, host, token or grant. A handle is bound to
the selected provider, contract, operation and effect for 60 seconds. The
hosted client asks for approval before writes and before reads with arguments.
The methods reject when the page is hidden, the provider changes, the grant is
expired or the request is cancelled. Direct clients and older parents should
hide these controls and provide a local fallback.

## Rust and other languages

Add `peek-provider = { path = "path/to/peek/sdk/rust" }` and `serde_json`
to your Cargo dependencies. [Files](../apps/files/src/lib.rs) shows a
blocking request loop. [Processes](../apps/processes/src/lib.rs) shows a
watch that survives provider restarts. The Rust helper exposes `events(limit)`,
`events_with_operations(limit)`, `Pipe::stdout()`, `settings()` and
`view_only()`. Choose a request size limit, check your own write permissions
and save only read subscriptions in `state`.

[Vitals](../src/vitals.rs) shares one sample across all viewers.
`Pipe::broadcast_text(channels, value)` serializes the JSON once and sends
it to each channel in the iterator. Track subscriptions with `Event::Open`
and `Event::Close` so work stops when the last viewer leaves.

[Power](../src/power.rs) requests the [provisional peer list](../docs/providers.md#other-machines-provisional)
with `"peers": true` in its `about` frame. Use `peers::<Record>(&request)`
to decode the browser's list into `Vec<Peer<Record>>`. Each provider defines
its own deserializable record. A peer may have no record, and a malformed
entry is skipped independently. Check permissions locally for every action,
including requests from another machine.

`events_with_operations` yields `EventOrOperation::Operation` for dedicated
kind 9 frames. The normal `events` iterator ignores that kind, so ordinary
provider text stays text. Reply with `Pipe::text(channel,
json!({"t":"result","value":…}))` or an error object on the fresh
one-shot channel. See the [operation framing contract](../docs/providers.md#private-cross-machine-operations).

The [shared wire fixture](test/v1.json) starts with a hex-encoded app open.
Append its input frames in order and compare decoded messages with `output`.
Channel numbers are strings to preserve all 64 bits. See the
[test providers](test/provider.test.mjs) for the callbacks and settings used.

From the repository root, with the three runtimes and client dependencies installed, run

```sh
node --test sdk/test/*.test.mjs
client/node_modules/.bin/tsc --ignoreConfig --noEmit --strict --target es2022 --module esnext --moduleResolution bundler sdk/test/types.ts
cargo test --locked --manifest-path sdk/rust/Cargo.toml
```

The complete Jobs example demonstrates these pieces. See
[examples/provider/jobs](../examples/provider/jobs/README.md).
