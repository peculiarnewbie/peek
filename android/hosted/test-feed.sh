#!/bin/bash
# Run the updater from the signed release APK against staged bytes, before publication.
set -euo pipefail
cd "$(dirname "$0")"
sdk=${ANDROID_HOME:-$HOME/Android/Sdk}
platform="$sdk/platforms/${ANDROID_PLATFORM:-android-37.0}/android.jar"
tools="$sdk/build-tools/${BUILD_TOOLS:-37.0.0}"
apk="peek-hosted-$(python3 -c 'import json; print(json.loads(json.load(open("../.local/hosted.json"))["body"])["apk"]["version"])').apk"
work=$(mktemp -d)
remote=/data/local/tmp/peek-feed-${work##*/}
trap 'adb shell rm -rf "$remote"; rm -rf "$work"' EXIT
# Only compile the test against this stub. Android loads the actual Release from the APK.
cat > "$work/Release.java" <<'STUB'
package dev.peek.hosted;
class Release {
    static native Release check() throws Exception;
    native byte[] download() throws Exception;
}
STUB
javac --release 17 -proc:none -cp "$platform" -d "$work" "$work/Release.java" FeedTest.java < /dev/null \
  2>"$work/javac.log" || { cat "$work/javac.log"; exit 1; }
"$tools/d8" --release --min-api 33 --lib "$platform" --output "$work" "$work"/dev/peek/hosted/FeedTest*.class
adb shell mkdir "$remote"
adb push "$work/classes.dex" "../.local/$apk" ../.local/hosted.json "$remote/" >/dev/null
adb shell "cd $remote && chmod 444 *.dex *.apk && CLASSPATH=$remote/classes.dex:$remote/$apk app_process / dev.peek.hosted.FeedTest $remote/hosted.json $remote/$apk"
