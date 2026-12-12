# Build a Peek plugin

Create a working counter with a machine card, a Stats view and its own browser page.
Run these commands on the machine that will host it.

```sh
peek plugin init counter --lang ts
peek plugin add --link ./counter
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

Open the counter from the app list. Change its label in **Manage plugins**.
For provider edits, restart the plugin there. For `page/index.html` edits,
reload the page. A linked plugin runs from its folder and keeps that folder
when removed. Only link code you trust. It runs with the host's rights.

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
- `onScreen` (`on_screen`) receives `active` or `idle` from the host on channel
  zero. `app.onBinary` (`app["on_binary"]`) receives bytes and can return bytes.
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

## Rust and other languages

Add `peek-provider = { path = "path/to/peek/sdk/rust" }` and `serde_json`
to your Cargo dependencies. [Files](../apps/files/src/lib.rs) shows a
blocking request loop. [Processes](../apps/processes/src/lib.rs) shows a
watch that survives provider restarts. The Rust helper exposes `events(limit)`,
`Pipe::stdout()`, `settings()` and `view_only()`. Choose a request size limit,
check your own write permissions and save only read subscriptions in `state`.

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
