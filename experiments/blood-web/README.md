# Peek in the browser, in Blood

An experiment: could Peek's browser client be drawn by [Blood](https://github.com/anomalyco/blood) 0.0.28's
`pkg/ui`, through `ui.web`, sharing its screens with [the Android one](../blood-android/)? It has the welcome
screen, and a toolbar over a stand-in for the desktop. **Not as `ui.web` is now.** It works well enough as a
toolbar over the desktop, but pages of text need things it does not have.

```
python3 build.py                     # .out/site/; needs Bun. BLOOD_SRC: a checkout of Blood 0.0.28, or it clones one
python3 build.py --stock             # .out/site-stock/: ui.web without web-text.patch
python3 build.py --android-check     # welcome.blood also compiles with ui.android
bun serve.ts .out/site 5300          # /welcome.html, /desktop.html
bun measure.ts <hosted site> --what load,throttled   # or memory, overlay, screencast, firefox [--gpu]
bun checks.ts <hosted site> [firefox]                # results: checks.txt
```

`<hosted site>` is the current client: `client/.cloudflare/output/v0/workers/default/assets` after
`npx vite build --mode hosted` in `client/`.

## The text needed a patch

As it comes, `ui.web` lays text out as if every character were 7/13 em wide, and paints each paragraph as one line, cut
off at its box. [`web-text.patch`](web-text.patch) and [`text.blood`](text.blood) (75 lines) pass the browser's own
character widths in and break lines with them. Everything below is with the patch. It knows no kerning, and has one
width for everything past ASCII.

## Welcome screen, against the current client

Headless Chromium 158 and Firefox 160 without a GPU, 1000x1100, on the development laptop, 31 December 2026.
Production builds from a local server, Brotli, nothing cached, taking turns. Medians, and the range
([each](loads.jsonl)). The current page is HTML made when the site is built, so it is drawn without its JavaScript.

| | Solid | Blood |
| --- | ---: | ---: |
| Chromium, page drawn, ms, 12 loads | 68 (64-72) | 145 (142-146) |
| The same, first seen in a screencast, ms, 10 loads | 65 (56-74) | 172 (164-210) |
| Chromium, 1.6 Mbit/s, 150 ms, CPU 4 times slower, ms, 12 loads | 486 (476-516) | 1818 (1808-1833) |
| Firefox, Canvas 2D, ms, 10 loads | 150 (100-284) | 179 (118-229) |
| Firefox, WebGPU, ms, 10 loads | 150 (102-151) | 283 (268-544) |
| Sent before it is drawn, KB | 13 | 223 (WebGPU: 232) |
| Memory of the page's process (PSS), MB, 5 loads | 43 | 61 |

- *Drawn* is First Contentful Paint for Solid, and the end of the frame with the first text for Blood, which paints
  everything at once. Both count from the start of navigation. (Firefox calls Blood's still empty canvas contentful.)
- Of Blood's 223 KB, 199 is the wasm, built with `--opt z --lto full` (254 without), and 24 its JavaScript.
- The Solid page sends 83 KB more once someone uses the form. The whole client in one file, as a machine serves it
  with connection and decoders, is 82 KB. Blood's 223 KB would come on top of those decoders.
- Blood's start is mostly its first layout (about 20 ms), painting, and 14 ms measuring characters for the patch.

## Shared with Android

`welcome.blood`, 163 lines of code, is the same file for both. Beside it are 30 lines for the web (`web.blood`) and 27 for
Android (`android.blood`): the state, the two text fields and the system bars. `ui.android.Editor` has no web twin; the web
uses `View.field`. The exports around it (`frame.blood`) are Blood's own preview tool's.

## The desktop underneath

It works, in both browsers. `ui.web`'s canvases are transparent, so a canvas Blood knows nothing about shows through
and Peek's connection and decoders could stay. Blood takes every pointer on its surface, until three lines of CSS
(`pages/desktop.html`) leave it only its own buttons. Clicks, the wheel and keys then reach the desktop, and clicks the toolbar.

Blood did nothing at all per desktop frame (0 steps). The browser has more to put together, though. CPU of all its
processes per 1920x1080 frame at 60 per second, compositing in software:

| Nothing above | HTML toolbar | Blood, as tall as its toolbar | Blood, over the whole page |
| ---: | ---: | ---: | ---: |
| 9.2 ms | 9.7 ms | 10.7 ms | 28.0 ms |

So its surface should be no larger than what it draws. With a GPU the difference should be smaller; not measured.
After a click on the toolbar, keys go to its button until the desktop is focused again. Peek's own handler
(`input.ts`) listens before Blood does, so should not notice; not tried.

## What a web client can't lose

Tested ([results](checks.txt)), and fine: typing, composing (IME, simulated), undo, paste, Tab, 150% zoom, a canvas at 3
pixels per dp, Firefox, no WebGPU (it falls back to Canvas 2D).

Tested, and missing:

- **Reading the page.** Only buttons and fields exist in HTML. A screen reader, find in page and search engines get
  none of the text, and it can't be selected.
- **Links.** There is no such role: no middle click, new tab, address on hover or copying one.
- **Touch scrolling.** Dragging a finger does nothing; only the wheel and Page Up and Down scroll.
- **Controls out of view** are not in the page, so Tab can't reach them.
- **The on-screen keyboard.** When the page gets shorter, the focused field stays out of view.
- **CSP.** The site's blocks it: `script-src` needs `'wasm-unsafe-eval'`.
- Translucent colours come out lighter with WebGPU than with Canvas 2D or CSS.

Read in `ui.web`'s source:

- Fields always have `autocomplete="off"` and no way to ask for a keyboard type, one-time code or capitals.
- Their text is 13 px, and iOS zooms in on fields under 16 px.
- `host.js` finds its elements by fixed ids, so there is one surface per page, and keeps the wasm instance to itself: an app has no
  way to call in or out (`desktop.html` wraps `WebAssembly.instantiate`).
- No WebGL. No canvas over 3 pixels per dp.

Not known: Safari, real phones and their keyboards, a real IME or screen reader, WebGPU in Chromium (no adapter
here), and anything with a real GPU.
