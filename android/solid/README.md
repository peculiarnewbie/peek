# Peek for Android

Runs Peek's actual SolidJS client ([`client/src/`](../../client/src/)) natively on Android via [One 3.19](https://github.com/onejs/one/releases/tag/v3.19.0), Bun AOT, and the [`solid-one`](https://github.com/peculiarnewbie/solid-one) renderer — with zero React in the bundle and no WebView on startup.

## Architecture

- **Shared Solid UI**: [`bundle.ts`](bundle.ts) compiles Peek's unmodified client TSX/TS modules with Solid 2's universal compiler (`solid-one/renderer`) and reuses `styles.css` + `MachinePicker.css` directly through One 3.19's CSS bundler.
- **Behind-UI desktop canvas**: [`Pixels.java`](android/Pixels.java) and [`StreamTransport.java`](android/StreamTransport.java) decode WebP/JPEG tiles off the UI thread and render the retained desktop behind Peach's root view, clipped to `#stage`. The touch cursor, toolbar, keyboard dock (text bar + full PC keyboard), settings, stats, and overlays all draw natively on top.
- **Native integrations**:
  - Deep links (`/pair`, `/screen/...`, `/plugins`), `ACTION_SEND` share intents, and launcher shortcuts (`Favorite`, `Shortcut A`, `Shortcut B`) via [`Routes.java`](android/Routes.java) and [`PeekActivity.java`](android/PeekActivity.java).
  - Native QR pairing scanner via [`QrOverlay.java`](android/QrOverlay.java) (Camera2 and ZXing, on the phone itself, and only once opened).
  - On-demand Android `WebView` overlay for provider plugin pages (`Files`, `Processes`, `Plugins`, etc.) via [`PluginWebView.java`](android/PluginWebView.java) with bidirectional `postMessage`, theme sync, a message bridge that only the machine's own origin gets, and single-use file download interception — zero WebView loaded at startup. A page can act on another machine (Drop): Peek asks over the page, and a file goes from the page to `cache/pages` meanwhile, up to 64 MB.
  - Native `AlertDialog` confirmations (`askConfirm`), clipboard sync (text, and images up to 8 MB through [`ClipImages.java`](android/ClipImages.java)), haptic feedback (`Vibrator`), and Android Back integration.
- **App updates**: [`Updates.java`](android/Updates.java) and [`AppUpdates.tsx`](src/AppUpdates.tsx), described under [Updates](#updates).
- **One's core, repaired**: `CORE_REPAIR` in [`build.py`](build.py) changes a few instructions of `libpeach.so`, which crashed when an accessibility service read the page after a turn of the phone. It stops the build if One's core is a different one; look then whether it still needs this.
- **Startup font prefetch**: includes `solid-one-startup`'s `Preload` content provider to list Android system fonts on a background thread before `libpeach.so` loads.
- **Fonts read earlier**: One's core parses all of Android's fonts on a thread, about 100 ms, but only from the first layout, which waits for it. `CORE_REPAIR` also makes it begin as the library loads. On a 2409FPCC4G the machine list came a median 44 ms sooner (in 10 of 10 pairs of cold launches). Loading the core itself earlier, on a thread started by a content provider, made it 15 ms slower, and compiling all the Java (`speed`) did not help.

## Prerequisites

- Linux x86-64 with Bun, JDK 17, Python 3, `llvm-strip`, and a local [`solid-one`](https://github.com/peculiarnewbie/solid-one) checkout (default `~/git/web/solid-one`, override with `SOLID_ONE`) prepared with `bun run setup --android` and `bun run apk`.
- Android SDK `platforms;android-37.0` and `build-tools;37.0.0` (uses `$SOLID_ONE/.one/sdk` or `SOLID_ONE_SDK`).

## Headless tests

```sh
cd android/solid
bun bundle.ts --test-host
fork/.one/bun/bun tests/build.mjs
(cd fork && .one/bun/bun "$OLDPWD/.one/test/app.js")

# Patches, and the app's own checks of a release, on the JVM. Add two test APKs to try a real pair.
python3 tests/updates.py [OLD.apk NEW.apk]
```

## Build APK

```sh
# Production-config local APK (HTTPS *.ts.net only, cleartext disabled):
python3 android/solid/build.py

# "Peek Test", an app of its own (dev.peek.app.test) for tests/host.ts over adb reverse:
python3 android/solid/build.py --test-host [--number N]

# Fast JS/Java repack when only Android Java/resources changed:
python3 android/solid/build.py --reuse-aot
```

Outputs are written to `android/solid/.one/` (`peek-app-local.apk` or `peek-app-test.apk`) and signed with a local development key. Android won't update a local build to a release, or the other way round: uninstall it first, which also forgets its machines.

## Updates

The app looks for a release a few seconds after the machine list is on screen, and when you come back to it. It never does so while a desktop is open. **App updates**, at the bottom of the machine list or by holding the launcher icon, has the rest.

- **What it trusts.** `app.json` holds a body and a signature over it. The app has the public key built in, checks the scope, certificate, version, size and SHA-256, and builds the download URLs itself. The APK must also have the right package, version and signing certificate before Android is asked to install it.
- **Patches.** A release has patches from the last three. The app rebuilds the new APK from its own and checks its SHA-256, and downloads the whole APK if that fails. `build.py` compresses the libraries in small pieces, so that what didn't change in Bun's runtime comes out as the same bytes, also when Bun leaves out other parts of it than last time. 0.4.2 (build 6) is the first made this way, so the step to it from 0.4.1 is a whole download.
- **Installing.** The app asks for a silent update first. If the system refuses, Android asks, and the app goes straight to that question from then on. HyperOS always refuses, then scans the new app and shows its own Open button. It also doesn't start updated apps, so Peek neither reopens by itself nor offers a notification there.

To try an update on a phone:

```sh
python3 android/solid/build.py --test-host --number 100   # copy the APK, then change something
python3 android/solid/build.py --test-host --number 101
python3 android/solid/tests/feed.py OLD.apk NEW.apk [--no-patch]
adb reverse tcp:19321 tcp:19321
(cd android/solid && bun tests/host.ts [--slow])          # with OLD.apk installed; CLIP=image.png copies an image
```

## Publish a release

1. Raise `VERSION` and `NUMBER` in [`build.py`](build.py).
2. `python3 android/solid/release.py` builds with Peek's Android release key, checks the APK, makes the patches and signs `app.json`, all in `.one/releases/`. Nothing is sent. Keep that folder, since patches are made from the APKs in it.
3. Install that APK on a phone and try it.
4. `python3 android/solid/release.py --publish` uploads exactly those files.

The keys and the upload credential are described in the [registry guide](../../client/android-registry/README.md#operator-setup).
