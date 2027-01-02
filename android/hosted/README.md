# Peek Hosted for Android

[Download the signed APK](https://peek.peculiarnewbie.com/android/) for Android
13 or newer. Connect Tailscale on the phone. Open or share a Peek pairing link,
scan a QR code, or enter the full Tailscale name and pairing code. Camera access
is optional. Long-press **Peek Hosted** to open Favorite, Shortcut A or Shortcut B.
Configure them in the shared client.

The Android package is `dev.peek.hosted`. Chrome, the [earlier app](../README.md)
and Peek Preview have their own storage. Pair once per app. Updating this APK
in place preserves WebView storage. Forget a machine in the app and revoke
its token on the machine to remove access. Like the hosted website, this client
requires Tailscale HTTPS. It cannot use a LAN HTTP address.

## How the build works

The release tool runs the hosted Vite build in a temporary copy of the same
client sources, verifies every packaged asset by SHA-256, and signs the APK.
The UI, router, settings, session code, codecs, input handlers, plugin frames
and canvas all come from that build. There is no separately maintained Android
copy of the UI. An installed version receives new web code with a new APK.
Deploying the website alone does not change an existing installation.

System WebView serves local files at the public site's HTTPS origin. Missing
local files fail closed. The app carries the hosted header policy, disables
service workers and uses Android's normal HTTPS trust. It grants only video
capture to its own origin after Android camera permission. No JavaScript
interface is exposed. One-time file links are intercepted before Chromium
uses them and saved to Downloads only after confirmation.

Update checks run after launch on the home page or via **Check for updates**
on the launcher icon. The app verifies the manifest signature, scope, size,
digest, package, signer and increasing version before calling Android's
installer. Android asks for approval. You can also install the signed APK
from the download page over the current version. The web UI's machine update
control continues to manage the remote hosts.

## Build and release

Use JDK 17, Python 3, Node, Bun, OpenSSL and Android SDK platform 37.0 with
Build Tools 37.0.0. Set `ANDROID_HOME` accordingly. Install dependencies in
`client` with `bun install --frozen-lockfile`. See the
[registry guide](../../client/android-registry/README.md) for signing keys.
Increase `NUMBER` and set `VERSION` in [release.py](release.py) before each
release. Run from the repository root.

```sh
(cd client && bun run check)
(cd client/android-registry && bun run check && bun run test)
python3 android/hosted/release.py
node android/hosted/check-release.mjs
android/hosted/test-feed.sh
adb install -r android/.local/peek-hosted-2.apk
# After device checks, upload the staged APK without rebuilding it.
python3 android/hosted/release.py --publish
```

Use the APK number printed by the build. Staging runs link and asset routing
tests. The registry check uploads the signed bytes to local R2 and exercises
the redirect. The feed test loads the staged APK in a disposable Android VM
on the ADB device and tests the updater against good and tampered responses.
Publication repeats the signing identity, package, version, trust,
asset and manifest checks. A local USB test build is available with
`--fixture` after building [Peek Control](../../experiments/solid-one/README.md).
It installs as `dev.peek.hosted.test` with a development key. Start the fixture
with `PEEK_TEST_WEB=https://peek.peculiarnewbie.com`. Only this variant trusts
the temporary certificate for `peek.localhost:19322`.

## POCO checks

[Six recorded trials](measurements.csv) on a POCO 2409FPCC4G, Android 16 and
System WebView 159 used release build 2, portrait orientation and real launcher
touches. Each trial opened the single saved machine over Tailscale Serve on
a dedicated port, with ADB forwarding removed. The isolated view-only Rust
host captured a changing 1920 × 1080 headless Wayland desktop. Clipboard was
disabled. The devices shared a local network. These runs measure neither
internet latency nor remote input.

```sh
python3 experiments/solid-one/measure.py hosted --action machine --target 268 884 --delay 1.67 --rounds 3
```

Check the card coordinates before replaying. The [measurement method](../../experiments/solid-one/README.md)
uses kernel touch timestamps and the visible content of two successive
composited frames. In milliseconds, `content_ms` starts at the launcher tap
and ends at the visible card. `tap_ms` is the actual delay before the scripted
second tap. `response_ms` starts at that tap and ends at the visible desktop.
Cold runs force-stop the app. Return runs retain its process. A 500 ms limit
from machine tap to desktop was met in all six samples. Cold launcher tap to
card exceeded 500 ms every time.

The [unpaired trials](welcome.csv) used the same build after removing the
test machine. The cold median was 1,057 ms and the return median was 493 ms
to the visible welcome. The settled welcome was within one channel value of
the PWA across 2,326,320 pixels, excluding the Android bars. This does not
measure typing readiness, QR recognition, or the timing of any other screen.

Android verified the public site association. A real pairing link with no
package specified opened a live desktop. Sharing a link to the app worked too.
The camera opened after a one-time permission grant. Rotation, resume, Back,
the plugins frame, signed in-place upgrade via ADB and live update discovery
were checked. In a separate Android VM the production updater accepted the
signed files and rejected a damaged manifest and a damaged APK.

The full in-app upgrade also passed on the POCO. Android blocked an in-place
downgrade, so the empty test installation was removed and signed build 1 was
installed via ADB. Both builds carried the version name 0.2.0. Build 1 found
build 2 on the public feed, requested install permission, verified the APK
and opened Android's confirmation dialog. After confirmation, Android listed
`dev.peek.hosted` as both initiator and installer, with the original install
time unchanged. The installed APK matched the public download byte for byte
and a second update check reported the app was current. This run used an
unpaired installation. The earlier ADB upgrade verified pairing retention.
