# Peek Android registry

[Peek for Android](https://peek.peculiarnewbie.com/android/) is served by the `peek-android-preview` Worker and its private R2 bucket of the same name. It handles `peek.peculiarnewbie.com/android/*` and the Android site association at `/.well-known/assetlinks.json`. The PWA, discovery, pairing and Rust host updates keep their existing routes and deployment procedures. The registry never receives machine details or pairing data.

| URL | Purpose |
| --- | --- |
| [`/android/`](https://peek.peculiarnewbie.com/android/) | Peek Hosted, download link and checksums |
| [`/android/apk`](https://peek.peculiarnewbie.com/android/apk) | Temporary redirect to the current hosted APK |
| `/android/hosted.json` and `/android/peek-hosted-N.apk` | Signed hosted release and immutable APK |
| `PUT /android/publish-hosted` | Authenticated hosted release upload |
| `/android/app` | Peek, the native app: download link and checksum |
| `/android/app.json`, `/android/peek-app-N.apk` and `/android/peek-app-M-N.patch` | Signed Peek release, immutable APK and patches from earlier ones |
| `/android/solid` | Redirect to `/android/app`, its address when it was first published |
| `PUT /android/app/<file>` | Authenticated Peek upload, one file at a time |
| `/android/native` | Earlier Android client with LAN support |
| `/android/native.json` and `/android/peek-android-N.apk` | Native signed manifest and immutable APK |
| `PUT /android/publish-native` | Authenticated native release upload |
| `/android/preview` | Original USB preview download page |
| [`/android/release.json`](https://peek.peculiarnewbie.com/android/release.json) | Signed UTF-8 manifest for Peek Preview only |
| `/android/peek-N.apk` and `/android/viewer-N.html` | Immutable versioned downloads |
| `PUT /android/publish` | Authenticated release upload |

## Publish

For **Peek Hosted**, follow the [hosted client guide](../../android/hosted/README.md).
The Worker accepts `dev.peek.hosted/hosted/1` only on the hosted channel. The
manifest key and signing certificate are shared with the earlier Android client.
The package, storage, scope, version sequence and immutable APK paths are separate.
The primary page and redirect switch together after the first successful upload.
The Android association lists only the hosted app and the release certificate.

For **Peek** (`dev.peek.app`), the native app, follow [its guide](../../android/solid/README.md#publish-a-release).
The APK and patches are uploaded first, each with its SHA-256, and are not
offered to anyone until `app.json` names them. The Worker then checks the
signature, scope, certificate, sizes and digests, and that the version goes up.
It has the same signing certificate and manifest key as Peek Hosted.

For the **earlier Android client**, use [the native release command](../../android/README.md#publish-a-native-release).
The native channel accepts an APK signed for `dev.peek.mobile`. Its separate
P-256 manifest key is pinned in `NATIVE_KEY`. The publishing tool verifies
the signing certificate and the Worker checks the signed metadata and
artifact digest before updating `native.json`. Only the native download and
landing page follow that pointer. Never upload a native APK to the Preview channel.

For **Peek Preview**, use [the preview release command](../../experiments/plain-android/README.md). A routine viewer or APK update requires no Worker deployment. The client and Worker verify the same P-256 signature over the exact manifest body. The Worker also checks the publishing token, scope, lengths, SHA-256 digests and monotonically increasing versions. It validates both files, writes immutable objects and conditionally replaces the pointer using the previous ETag. Retrying identical files is safe. If a release needs reverting, publish the last good code with a higher version.

The signed manifest and current download link bypass caching. Old downloads stay available. Viewer HTML is sent as a sandboxed binary attachment to prevent it from executing on the web client’s origin.

## Operator setup

Keep a secure backup of `~/.config/peek-android/` outside the checkout.
It contains the native signing keystore `android.p12`, its `password` file and
the separate native manifest signing key `manifest.pem`. The public signing
certificate digest is pinned in both the release script and the Worker.
Both publishers use the same Worker upload credential.

The preview publisher uses a private directory at `~/.config/peek-android-preview/` with three files. Back them up securely together. Keep the directory accessible only to the owner. Do not copy these files into the repository, the R2 bucket or a web build.

- `manifest.pem` signs hosted manifests. Its public half is pinned in the Worker configuration and APK.
- `android.jks` holds the existing Preview app’s signing certificate and private key for in-place Android updates. This test certificate is specific to the preview.
- `worker.json` holds the `PUBLISH_TOKEN` secret, a random 64-character lowercase hex string. Rotating it requires a Worker redeployment with the updated secret.

For a fresh checkout, restore those files and install dependencies in `client/`. The first hosted build restores the signed current release from the public URLs, verifies it and stages it locally. The registry checks use an isolated Miniflare R2 store and ephemeral keys.

```sh
cd client
bun install --frozen-lockfile
cd android-registry
bun run check
bun run test
```

To change the registry Worker itself, sign in to the Cloudflare account that owns the route and run `bun run deploy` from this directory. It uses the existing bucket, route and secret file. Check the public release page, the APK redirect, and both downloaded hashes after any routing change.
