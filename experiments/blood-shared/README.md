# One list of machines, for the web and Android, in Blood

A spike: how separate are Blood's two ways to draw? [`blood-web`](https://github.com/anomalyco/blood-web) makes HTML,
`pkg/ui` draws by itself (as in [`blood-android`](../blood-android/)). **The drawing is separate, the app around it need not be.**

| | Lines of code | Used by |
| --- | ---: | --- |
| `core.blood`: state, messages, what they change, what they ask of the platform | 71 (and 10 of tests) | both |
| `screen.blood`: which parts the screen has, their order, words and messages | 23 | both |
| `web/web.blood`: the parts as HTML, with the classes of `client/src/styles.css` | 72 | web |
| `web/app.blood`: storage, requests and the address bar | 68 | web |
| `android/android.blood`: the parts drawn, icons and styles included | 137 | Android |
| `android/app.blood` | 9, without what `blood-android` has in `main.blood` and Java | Android |

```
BLOOD_WEB=<checkout of blood-web> python3 build.py    # checks and tests both, builds .out/site/
bun web/try.ts                                        # runs it in headless Chromium, .out/list.png
```

- `ui.View` and `web.View` have no type in common, and of some 200 and 170 functions on views, commands and
  subscriptions 13 share a name. What they do share is the shape: state, messages, `on`, `draw`. So the screen is written over a trait of
  Peek's own (`Kit`: page, header, tabs, action, cards, card, note), which each side implements for its `View`.
- Every new kind of part is written twice. A screen made of parts that exist is written once.
- A card is one part, not a tree of rows and texts: a link with a grid on the web, a button under a row on Android.
  Finer parts would share more lines and fit each side worse.
- In the browser it is real HTML: links, find in page, Back. Sent before it runs: 77 KB (Brotli; the wasm is 53), and
  9 KB of CSS. The whole Solid client is 82 KB with everything in it.
- Tested: the web side in headless Chromium, Android's with `pkg/ui`'s headless scene. Not run on a phone, and
  not with the desktop: `client/src/connection.ts` would have to be started from the page.
