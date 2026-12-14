# Snapshots

See a small preview of a machine's desktop on its card in the hosted
Machines list. Capture starts **off**. Install this folder on a machine
with Node.js and an accessible graphical session.

~~~sh
peek plugin check examples/provider/snapshots
peek plugin add --link examples/provider/snapshots
~~~

Open **Settings → Manage plugins → Snapshots** and turn on **Capture
snapshots**. Once enabled, **any paired viewer**, including a view-only
client, can request an image without opening the desktop. It may show
private information. Switch capture off to stop new images. An image a
viewer already received can remain visible until their card refreshes.

- The default interval is 30 seconds, configurable from 1 to 60 seconds.
  Peek asks for a card while Machines is open and the card's provider is
  selected. There is no background capture loop. Requests in the same
  interval share a response, including failures.
- **Pause when nobody is viewing the desktop** limits new captures to
  times when someone is watching the desktop through Peek. This is based
  on screen viewers, not mouse or keyboard activity. Pausing also clears
  the provider's cached image.
- The provider keeps at most one thumbnail in memory for one interval.
  It creates no screenshot files or history. The hosted client omits
  thumbnail items from its saved cards and provider records. This cannot
  prevent someone with access from saving a copy.
- The card uses a JPEG up to 320 × 200, capped at 48 KiB after base64
  encoding. Older clients can still show the status text.

## Capture requirements

| Session | Required tools |
| --- | --- |
| Wayland | `grim` on a compatible compositor and ImageMagick's `convert` |
| X11 | ImageMagick's `import` |
| Windows | Windows PowerShell with access to the interactive user's primary display |

Headless sessions, restricted compositors and Windows services without
access to the desktop can report capture as unavailable. No fallback
opens a remote desktop stream. Test with synthetic images only by running
`node --test examples/provider/snapshots/test/*.mjs`.
