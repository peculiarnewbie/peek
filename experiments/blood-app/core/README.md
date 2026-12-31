# peek_core

Shared client state, decisions, wording and screen descriptions for Blood
0.0.28. No capabilities, FFI or dependencies. Run `blood check`, `blood lint`
and `blood test .` here.

## Hosting

Create one `State.new(mode, touch, origin, user_agent)` for `.Hosted`, `.Direct`
or `.Android`. Feed `.Start` to `update(mut state, move msg)`. Execute the effects
in order without waiting for I/O. Queue replies back into the same loop with
the original request, session or document id. For `.Load`, return `.Loaded`
with the raw `peek-*` strings, pathname, search and hash including any leading
`?` and `#`. Apply `.Save` and `.Remove` literally. Machine records keep unknown
fields. Settings validate and prune their layers separately.

Implement `Kit<V>` on a local adapter and call `draw(state, Adapter {}, mut v)`.
The 15 required methods in `screens.blood` receive typed views. A machine
card has separate open, star, forget, app, provider and update controls.
Match on `Item`, `RowControl`, `Reach`, `Icon`, `ButtonKind` and `Tone`. Keys
only identify siblings. Render strings as text. Dispatch enabled buttons’
messages, use `changed(input, move text)` for editors and retain rule targets
for edits. Supply chart bounds, pointer ids and positions through `.Chart`.
Locale-format provider timestamps in the UI. Resources stay with the adapter.

## What stream and the platforms fill in

- Map `.Connect` to a local or remote stream with the resolved config. Keep
  the app session separate from the socket generation. Map `.Configure` to
  `.Set`, `.Visible` to `.Visibility` and `.Disconnect` to `.Stop`. Stream owns
  protocol, reconnect, decoding, tile storage, input and key labels. Translate
  socket and host events into `.Desktop` messages including `.Welcome`,
  `.FirstFrame`, `.Scale` on subscription changes, `.Page` and `.PairOffer`.
  Return `.Stats` samples and `.TileStatus`. Use `record_frame` directly for
  the current session without scheduling a redraw. Supply trusted telemetry,
  UTC timestamp, bare origin, local filename stamp and display figures.
- Run `.Http` at HTTPS on the specified authority, or the page origin for an
  empty direct host. Omit cookies, caching and redirects. Use GET unless
  there is a POST body. Apply bearer auth when supplied. Upload tuples carry
  a local file handle, x-peek-source and x-peek-grant. Return `.Reply` with
  status (zero on network failure), timeout flag, body and wall time in ms.
  Honor `.Abort`. Expose `Secret` only at the I/O boundary. Never log storage,
  fragments, requests, responses, tickets or credentials.
- For `.Frame`, use the fixed origin and path, private ticket fragment,
  `SANDBOX`, `ALLOW` and no referrer. Bind messages to the current document,
  exact source window and origin in both directions. Supply real activation
  and time. Bound JSON before conversion. Hold any File separately by handle.
- Implement timers (`.After` → `.Timer`), wall time (`.Clock` → `.Now`), secure
  randomness (16 bytes → 32 lowercase hex digits), history, lifecycle, focus,
  key capture, fullscreen, keyboard lock, clipboard, QR, camera, downloads
  and Android `.App` calls. Android owns trusted update sources, signature
  verification, permissions and the installer.

## Differences from TypeScript

- A saved record with an unusable authority, id or key, or a duplicate id
  or host, keeps its original JSON and position. Only its name, reason and
  forget action reach the UI. It never enters discovery or routing.
- Pairing checks discovery against exchange identity. A known mismatch
  blocks authenticated actions until a matching probe or new pairing.
  Failures use local wording to avoid displaying private response data.
  Version mismatch offers retry. QR links stay private to the renderer.
  Plugin writes serialize per machine to keep the reviewed stage unambiguous.
- The direct Plugins section opens the machine’s page separately. Embedding
  a second frame inside Settings still needs an independent document lifetime.

## Tests and limits

The core suites cover the decisions in app-navigation, launcher, settings,
statlog, machine-operations, toolbar and views. Related TypeScript cases
share tests. Delayed replies and timers are explicit messages. The JS cases
for cycles, aliases, holes, prototypes, non-JSON values and genuine File
instances belong before conversion to a JSON tree or upload handle. The
platform must reject them there. Browser scheduling, storage exceptions,
AbortSignal, actual windows and downloads also require platform tests.

## What is missing

Early browser boot and the desktop embedded as a plugin, a second settings
frame, and end-to-end platform integration. The scratch proofs exercise static
web fixtures and headless UI layout. They do not verify every state, gesture,
device, release signature, host exchange, storage migration on a real device,
first-frame latency or resource use.
