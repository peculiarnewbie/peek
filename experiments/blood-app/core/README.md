# peek_core

Shared client decisions and screens for Blood 0.0.28. No capabilities, FFI or
platform dependencies. Run `blood check`, `blood lint` and `blood test .` here.

## Hosting

Create one `State.new(mode, touch, origin, user_agent)` with `.Hosted`, `.Direct`
or `.Android`. Feed `.Start` to `update(mut state, move msg)`. Execute its
effects in order without waiting for I/O. Queue replies back into the same
loop. Return the original request, session or document id on every callback.
For `.Load`, return `.Loaded` with raw `peek-*` key/value strings and the
pathname, search and hash including any leading `?` and `#`. Apply `.Save` and
`.Remove` literally. Machine records keep unknown fields. Settings validate
and prune their layers separately.

Implement `Kit<V>` on a local adapter and call `draw(state, Adapter {}, mut v)`.
Blood requires the adapter because both the trait and the view type belong to
other packages. Implement `part` for nested semantic groups, then `note`,
`action`, `editor`, `setting`, `item`, `keyboard_row`, `chart` and `embed`.
Render strings as text. Dispatch enabled buttons' messages and use
`changed(input, move text)` for editors. Keep resource handles keyed by id.

## What stream and the platforms fill in

- Map `.Connect`, `.Disconnect` and `.Stream` to stream sessions. Stream owns
  protocol, reconnect, decoding, input, key labels, gestures and tile storage.
  Return `.Desktop` events including `.FirstFrame`, `.Stats` samples and
  `.TileStatus`. Call `record_frame` directly for the current session without
  scheduling a redraw. Use trusted telemetry fields only. Supply export context
  with a bare origin, UTC timestamp, local filename stamp and display figures.
- Handle `.Http` at HTTPS on the specified authority, or the page origin for an
  empty direct host. Omit cookies, caching and redirects. Use GET unless there
  is a POST body (JSON or raw upload). Apply bearer auth when supplied. Upload
  tuples carry a local file handle, x-peek-source and x-peek-grant. Return
  `.Reply` with status (zero on network failure), timeout flag, body and wall
  time in ms. Honor `.Abort`. Expose `Secret` only at the I/O boundary.
  Never log storage, fragments, requests, responses, tickets or credentials.
- For `.Frame`, use the fixed origin and path, private ticket fragment,
  `SANDBOX`, `ALLOW` and no referrer. Bind messages to the current document,
  exact source window and origin in both directions. Pass real activation and
  time to `.Frame(.Message)`. Bound JSON before conversion, reject cycles,
  aliases, holes and non-JSON values, and hold any File separately by handle.
- Implement timers (`.After` → `.Timer`), wall clock (`.Clock` → `.Now`),
  cryptographic randomness (16 bytes → 32 lowercase hex digits), history,
  lifecycle, focus, key capture, fullscreen, keyboard lock, clipboard, QR,
  camera, downloads and Android `.App` calls. Native Android owns trusted
  update sources, signature verification, permissions and the installer.

## Differences from TypeScript

Both hosted clients validate DNS authorities and reject malformed or duplicate
machine records before use. Pairing checks discovery and exchange identities.
A known mismatch blocks authenticated actions until a matching probe or new
pairing. Failures use local wording to avoid displaying private response data.
Version mismatch offers retry instead of a link containing a key. Plugin
writes serialize per machine to keep the reviewed stage unambiguous.

## What is missing

- Full parity in plugin diagnostics, retry timing, card timestamps, fleet
  progress and failure summaries, and host-specific pairing help.
- Inline keyboard rule editing and reordering, detailed welcome/help content,
  stats dragging and chart interaction. Capture returns a complete rule.
- Early browser boot and running the desktop as an embedded plugin. Real
  platform and stream integrations, including file and signed update handling.
- Complete fixture parity with the TypeScript suites, real host, browser and
  device tests, storage interchange on those platforms, and first-frame and
  resource measurements. The two scratch UI tests only exercise selected
  screens through HTML rendering and a headless UI window.
