# Providers

For a working starting point, see the [SDK guide](../sdk/). The SDKs are
optional. This document describes the underlying version 1 protocol.

For installable packages, compatibility, current verification, and remaining
release gates, see [plugin-release.md](plugin-release.md). Custom page and
binary socket support is described in [frames.md](frames.md).

A provider is a program on a machine that adds to what peek offers there,
beside the screen. peek's own are `vitals` (processor, memory, storage) and
`power` (sleep, and waking another machine). You can add your own.

A provider does two things:

- It answers requests from a paired browser, which peek passes on without
  reading them.
- It says what to show, and the client draws that from a few stock pieces.
  No code of a provider's runs in the browser.

`examples/provider/hello.mjs` is a whole provider in one file.

## Bringing in an app you already have

An app that runs on its own, with its own API and maybe a web page, can
come into peek without changing how it runs. Its plugin is a relay: peek
starts it, and it passes on what the browser asks to the app's API. It:

- **finds the app,** at an address the app writes down as it starts, or a
  plugin setting;
- **passes on only what its page needs.** The app's API may do far more than
  what anyone who can open the page should be able to do. On a view-only
  machine (`PEEK_VIEW_ONLY=1`) it passes on only what reads;
- **serves the app's own page,** written to its data folder for peek to
  serve. The page can't reach the app directly, so it sends its requests on
  its socket and the relay answers them. A small change to how the page
  makes requests is all it needs, and the app still serves it as before;
- **draws a card from the app's status,** with buttons for the few things
  worth doing from the list of machines.

[couch's plugin](https://github.com/peculiarnewbie/couch/tree/main/apps/peek-plugin)
does this for a TV remote, in under 300 lines of Rust. Its README goes
through each part.

The parts marked **provisional** have one user so far (`power`) and may
change when a second provider uses them.

## Adding one

```
peek provider add jobs -- node C:\jobs\provider.js
peek provider list
peek provider remove jobs
```

A running peek starts and stops providers to match, without a restart. A
name is up to 32 lowercase letters, digits and dashes.

- peek starts the command when it starts, and again whenever it exits
  (after a second, then ever more slowly while it keeps exiting).
- **The provider runs as the same user as peek.** Under the Windows
  service that is SYSTEM, in a session with no desktop.
- The list is `providers.json` in peek's config folder: a name, and the
  command with its arguments.
- On a host started with `--view-only` the provider's environment has
  `PEEK_VIEW_ONLY=1`.

## Talking to peek

peek speaks to a provider on its stdin and hears it on its stdout. Both
carry messages of this form, numbers little-endian:

| Bytes | |
|---|---|
| 4 | length of the payload |
| 1 | kind |
| 8 | channel |
| … | the payload |

A channel is one client's conversation with the provider: a request, or a
socket for as long as it is open. Answer on the channel you were asked on.

Write nothing else to stdout: a stray line there (a banner, a debugging
print) makes peek stop reading it, and it says so in its log. Anything on
stderr goes to the provider's recent log, on the Plugins page, and its first
lines to peek's log.

From peek:

| Kind | | Payload |
|---|---|---|
| 1 | A channel opens | `{}`, or the state you last gave for it (see kind 5) |
| 2 | It closes | none |
| 3 | A client's message | JSON |
| 4 | A client's binary message, from a page's own socket ([frames.md](frames.md)) | bytes. Never on a view-only host |
| 9 | A host-only machine-operation request | JSON. Ordinary client text cannot produce this kind |

To peek:

| Kind | | Payload |
|---|---|---|
| 3 | A message for the client | JSON |
| 4 | Binary for the client, on a page's own socket only (dropped on any other channel) | bytes |
| 5 | How to open this channel again as it is now | JSON. If your process is replaced while the channel is open, the next one gets this as the channel's opening |
| 6 | A line for peek's log | text |
| 7 | What the provider says of itself (channel 0) | a JSON object, see below |
| 8 | A file the client on this channel may download | `{"path": …, "name": …, "ref": …}`. The client gets `{"t": "file", "ref": …, "url": …, "name": …, "size": …}` on the channel, a link that works once, within a minute ([frames.md](frames.md)) |

Send kind 7 once, as you start:

```json
{ "places": ["card", "page", "toolbar"], "peers": false, "events": ["screen"] }
```

- `places`: where you have something to show.
- `peers` (**provisional**): you want to hear of the other machines.
- `events`: optional host lifecycle events to receive as JSON `TEXT` messages on channel `0`. With `"screen"` the provider gets the current state on subscription, then `{"t": "event", "screen": "active"}` when the first client starts viewing the screen and `{"t": "event", "screen": "idle"}` when none are viewing it.

It appears, with your name, in the machine's `/.well-known/peek`:

```json
{ "id": "…", "name": "DESK", "protocol": 4,
  "providers": [{ "name": "screen" }, { "name": "jobs", "places": ["card", "page", "toolbar"] }] }
```

### Private cross-machine operations

Include `remote` in the kind 7 ABOUT message to offer operations to another
copy of this provider. Keep the entire ABOUT within 4096 bytes. Hosts that
support operations remove `remote` from public discovery. Older versions may
publish unknown fields, so never put credentials or secrets here.

```json
{
  "remote": {
    "contract": "peek.jobs.v1",
    "operations": {
      "summary": { "label": "Read queue totals", "effect": "read" },
      "runNext": { "label": "Run the next job", "effect": "write" }
    }
  }
}
```

Operation names start with an ASCII letter and are at most 48 ASCII letters,
digits, underscores or dashes. A contract starts with an ASCII letter or digit
and accepts up to 96 ASCII letters, digits, dots, underscores or dashes.
Version the contract when arguments or results change. Declare 1–32 operations.
Labels must contain visible text, have no control characters and be at most
80 characters long. The JavaScript and Python
SDKs validate these fields before sending ABOUT. A Rust provider can validate
the same declaration before calling `Pipe::about`.

## How a client reaches you

Either way, peek has already checked the client: it is paired (or has the
machine's token), and it comes from a page peek trusts.

**A request**, for one answer:

```
POST /api/provider/jobs
{ "token": "…", "t": "view", "place": "card" }
```

Use `place: "toolbar"` for a one-shot toolbar read. The same endpoint is
used for a pinned button's ordinary `do` request.
You get the body without the token, on a channel of its own, and your first
message on that channel is the answer. You have ten seconds.

Cross-machine operations use `POST /api/operations/<provider>`. The request
must come from Peek's hosted Origin with a paired-browser bearer token. A
direct host token, the machine's own client and an arbitrary web page are
rejected. The hosted client first describes the source operation and checks
each candidate machine for the same provider, contract, operation and effect.
The browser keeps machine credentials and grants outside the frame.

The hosted client makes three kinds of request. The app uses the
[page SDK](frames.md#operations-across-machines).

1. `describe` returns the machine ID, view-only flag, current declaration ID
   (`installation`), contract, operation labels and effects. On the source,
   the client includes the frame ticket to prove that the page still belongs
   to this pairing and provider installation.
2. After approval, `grant` on the destination binds the paired browser,
   source ID, live receiver, contract, operation, effect and JSON arguments.
   The source ID describes the user's selection. The destination authenticates
   the paired browser, which mediates consent. There is no direct trust
   relationship between the two hosts.
3. `invoke` sends the destination its grant and the same source ID. The grant
   expires after 60 seconds and can only be spent once. Unpairing, restarting
   the receiver or replacing its declaration invalidates the grant. An
   operation already accepted may finish even if the page goes away.

A write operation can declare `"file": true`. Its grant must include
`"file": {"name": "report.pdf", "size": 1234}` beside `args`. The filename
is a plain display name of up to 255 UTF-8 bytes and the size is in bytes
(up to 64 MiB). The hosted client spends that grant only by posting the raw
bytes to `/api/operations/<provider>/file` with the same Origin and bearer
token, `Content-Type: application/octet-stream`, `X-Peek-Grant` and
`X-Peek-Source`. A normal JSON invocation cannot spend a file grant.

The receiver checks the exact length and rechecks the pairing and running
provider after upload. Its kind 9 frame includes a top-level `file` object
with `name`, `size` and a host-created temporary `path`. Consume that file
before replying. The temporary copy is deleted when the operation finishes.
Only the recorded arguments and a host-issued attachment reach the handler.
Never use a display name as a destination path. See [Drop](../examples/provider/drop/).

**On the client's socket**, for as long as the client wants:

```json
{ "t": "open", "p": "jobs" }
{ "t": "to", "p": "jobs", "m": { "t": "view", "place": "page" } }
{ "t": "close", "p": "jobs" }
```

You get `m`. Whatever you send on that channel reaches the client as
`{ "t": "from", "p": "jobs", "m": … }`, as often as you like. It has to be
JSON.

Your messages are your own business, apart from these, which peek and its
client understand:

| `t` | Meaning |
|---|---|
| `view` | The client asks what to show in a place |
| `do` | A button of yours was pressed |
| `peer` | The same, asked by your provider on another machine (**provisional**) |
| `error` | Your answer when you refuse: `{ "t": "error", "why": "…" }` |

A view-only host refuses `do` and `peer` itself, for every provider. It
still passes on `view` and custom text messages. Check `PEEK_VIEW_ONLY=1`
inside the provider before any custom operation that changes state. Omit
unavailable buttons from views and disable them in your own page.

For a cross-machine operation, Peek refuses a `write` when either the source
or destination is view-only. A read with no arguments can run after the
machine choice. Writes and reads with arguments require a confirmation in the
hosted client. Providers remain responsible for making read handlers read-only
and for checking `PEEK_VIEW_ONLY=1` before custom state changes.

Arguments accept up to 4 KiB of JSON. The entire reply must fit in 16 KiB.
The provider receives a dedicated kind 9 frame on a fresh one-shot channel:

```json
{ "t": "operation", "contract": "peek.jobs.v1", "name": "summary",
  "effect": "read", "args": null }
```

Reply with ordinary TEXT on that channel as `{ "t": "result", "value": … }`
or `{ "t": "error", "why": "…" }`. The channel is closed after the answer
and is never reopened after a provider restart. JavaScript and Python SDKs
dispatch declared handlers automatically. Rust providers opt into kind 9 with
`events_with_operations`; their existing `events` iterator keeps treating
ordinary text as text and ignores operation frames.

### Restarting with viewers connected

When a child exits, peek clears its announcement until the new process sends
kind 7. Each open channel gets its last kind 5 state back as kind 1. For a
standard Stats subscription (`{"t":"view","place":"page"}`) with no saved
state, peek asks for the view again. Save only what you need to resume a read.

A manual restart or settings change closes page sockets with code `1012`.
The page can reconnect with its existing ticket. Peek reopens active Stats
subscriptions for that installation and requests a fresh view. It never
replays actions or custom requests. A disconnected write may already have
taken effect, so check the current state before trying again.

## Views

A client asks `{ "t": "view", "place": "card" }` and you answer:

```json
{ "t": "view", "place": "card",
  "view": { "items": [
    { "kind": "text", "tone": "hint", "text": "3 jobs waiting" },
    { "kind": "button", "label": "Run next", "do": { "t": "run" } }
  ] },
  "again": 2 }
```

- `again` requests another read of this card in 1 to 60 seconds. The earliest
  pending deadline wins. Normal reachability probes still run about every
  ten seconds. The hosted client polls only cards in the visible Machines
  view. A changed record also refreshes the same provider on other reachable
  machines that ask for peers.

The places:

| Place | Where | How it is asked for |
|---|---|---|
| `card` | On the machine's card in the list of machines (the hosted client) | By request, every so often |
| `page` | On the machine's own page, in the stats panel | On the socket, while the panel is open. Send a newer view on the same channel whenever it changes |
| `toolbar` | An optional, user-pinned shortcut in the hosted toolbar | Settings → Shortcuts reads available actions. Opening the toolbar after the first frame reads pinned actions. No polling |

A view may have a `title` and an `aside` (shown as a heading, on the page),
and has `items`:

| `kind` | Fields | Drawn as |
|---|---|---|
| `text` | `text`; `tone`: `"hint"` or `"error"`; `busy`: true | A line. `busy` marks it as under way |
| `button` | `label`; `do`; `active`; `disabled`; `icon`; `confirm`; `note`; `style`: `"primary"` | A button, with `note` beside it. `confirm` is asked first |
| `open` | `label`; optional `route` | A link to this provider's page. The route is opaque and may be absent for the root |
| `tiles` | `tiles`: `[{ "label", "value" }]` | Large figures. In `"12 %"`, what follows the space is set smaller |
| `meters` | `meters`: `[{ "label", "fraction", "text" }]` | Bars, `fraction` from 0 to 1 |
| `thumbnail` | `jpeg`, `alt` | A live JPEG card image, at most 320 × 200 pixels and 48 KiB encoded |

Anything else is left out, so an older client shows what it knows.

Thumbnails are validated as JPEGs before drawing. They are held only in live
card state, never cached in browser storage or copied into machine records, and
are hidden when the source machine is unavailable. Providers should omit them
when capture is disabled or unavailable.

An `open` item accepts only a nonblank `label` (up to 80 characters) and
an optional `route` besides `kind`. Peek resolves the link against this
provider's own page on this machine. Omit the route for the root, or use
one public segment of 1–96 ASCII letters, digits, underscores or dashes.
Keep secrets out of it. Opening a route must never run an action.
See [page context and navigation](frames.md#page-sdk).

### Buttons

When a button is pressed you get its `do` back:

```json
{ "t": "do", "do": { "t": "run" } }
```

Answer with the view as it is now, or with an `error`, which the client
shows under the button's name.

On the hosted site a user can pin the first valid local button per provider
and machine in this browser. Keep its action predictable. The toolbar ignores
buttons with `first` or `about`. It displays `active` as a toggle state,
`disabled` as a reason string, and `note` in the tooltip. `confirm` prompts
before sending the action. Use a built-in `icon` name such as `play` or
`monitor`. Other supported names are `check`, `download`, `gear`, `grid`,
`list`, `pause`, `plus`, `puzzle` and `star`. Unknown icons are ignored.

The toolbar sends a normal `do` on a new channel, then reads the toolbar
view again after success. On view-only machines, the JS and Python SDKs
set `disabled: "View only"` and the host refuses `do`. Check
`PEEK_VIEW_ONLY=1` for your own custom commands.

The [Jobs example](../examples/provider/jobs/README.md) is a small provider
with a card link, two page routes and a toolbar shortcut.

## Other machines (provisional)

No machine knows of the others: only the browser is paired with them all.
A provider that needs the others, as `power` does to wake a sleeping one,
gets them through the browser. Say `"peers": true` of yourself, and then:

- **Records.** Put a `record` beside your card view: whatever the same
  provider on the other machines may know of this one. The browser keeps
  it, also for while this machine is away.
- **Peers.** Each `view` and `do` you are asked comes with the others:

  ```json
  { "t": "view", "place": "card", "peers": [
    { "id": "4c186f34…", "name": "LAPTOP", "up": false, "record": { … } }
  ] }
  ```

  `up` is whether that machine answers the browser now. `record` is what
  your provider there last said, or null. Rust providers can use
  [`peek_provider::peers::<Record>(&request)`](../sdk/README.md#rust-and-other-languages)
  to read this list. Treat the list as browser-supplied data. It can be
  stale and grants no permission to perform an action.
- **Items about another machine.** Give an item `"about": "<that machine's
  id>"` and it is shown on that machine's card, not yours. Its button still
  comes back to you. This is how a machine that is asleep has a Wake button.
- **Asking another machine first.** A button may carry
  `"first": { "peer": "<id>", "do": { … } }`. The client sends that to your
  provider on the other machine before it sends `do` to you:

  ```json
  { "t": "peer", "from": { "id": "…", "name": "DESK" }, "do": { … } }
  ```

  If that one answers with an `error`, yours is not sent. Decide for
  yourself what another machine may ask: `power` accepts a wake and nothing
  else.

Records and `first` travel between your own paired machines, through your
browser, and nowhere else.
