#!/usr/bin/env python3
"""Build, check and sign a Peek release. Only --publish sends it, without building again.

First raise VERSION and NUMBER in build.py. The result is in android/solid/.one/releases:
peek-app-N.apk, a patch from each of the last releases, and app.json, the signed feed.
Keep that folder: patches are made from the APKs in it. The published one is fetched if it is missing.
"""
import argparse
import base64
from hashlib import sha256
import json
import re
import subprocess
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from zipfile import ZipFile

from build import KEY, NUMBER, OUT, PACKAGE, TEST_FEED, VERSION, build, link_fork, public_key, require
from patch import create
from release_keys import CERTIFICATE, KEYS, REGISTRY, put

SCOPE = PACKAGE + "/app/1"
RELEASES = OUT / "releases"
MANIFEST = RELEASES / "app.json"
APK = RELEASES / f"peek-app-{NUMBER}.apk"
TOOLS = link_fork(check_pin=False) / ".one/sdk/build-tools/37.0.0"
PATCHES = 3


def output(*args):
    return subprocess.check_output(args, text=True)


def identity(apk):
    """(version code, version name) of an APK signed as Peek's."""
    certs = output(TOOLS / "apksigner", "verify", "--print-certs", apk)
    require(set(re.findall(r"certificate SHA-256 digest: ([a-f0-9]+)", certs)) == {CERTIFICATE}, f"Not signed as Peek: {apk}")
    found = re.search(rf"package: name='{re.escape(PACKAGE)}' versionCode='(\d+)' versionName='([\d.]+)'",
                      output(TOOLS / "aapt2", "dump", "badging", apk))
    require(found, f"Not Peek: {apk}")
    return int(found[1]), found[2]


def check_release():
    require(identity(APK) == (NUMBER, VERSION), "The APK has another version")
    badging = output(TOOLS / "aapt2", "dump", "badging", APK)
    manifest = output(TOOLS / "aapt2", "dump", "xmltree", APK, "--file", "AndroidManifest.xml")
    require("application-debuggable" not in badging and "networkSecurityConfig" not in manifest
            and re.search("usesCleartextTraffic.*=false", manifest), "Unexpected network security, or debuggable")
    with ZipFile(APK) as z:
        require(z.testzip() is None, "Damaged APK")
        dex = b"".join(z.read(n) for n in z.namelist() if n.endswith(".dex"))
        program = z.read("lib/arm64-v8a/libbun.so")
    for wrong in (b"peek.test", b"127.0.0.1:1932", TEST_FEED.encode()):
        require(wrong not in dex and wrong not in program, f"A test build: contains {wrong.decode()}")
    require(KEY.encode() in dex and REGISTRY.encode() in dex, "Unexpected update key or feed")


def fetch(name, timeout):
    """Cloudflare refuses Python's own user agent."""
    with urlopen(Request(REGISTRY + name, headers={"User-Agent": "peek-release"}), timeout=timeout) as r:
        return r.read()


def published():
    """The release people have now, so that there is always a patch from it."""
    try:
        envelope = json.loads(fetch("app.json", 20))
    except HTTPError as error:
        if error.code == 404:
            return print("Nothing is published yet, so there is nothing to patch from")
        raise
    apk = json.loads(envelope["body"])["apk"]
    file = RELEASES / f"peek-app-{int(apk['version'])}.apk"
    if not file.exists():
        data = fetch(file.name, 300)
        require(sha256(data).hexdigest() == apk["sha256"], "The published APK does not match its manifest")
        file.write_bytes(data)
    require(sha256(file.read_bytes()).hexdigest() == apk["sha256"], f"{file} is not the published one")
    require(int(apk["version"]) < NUMBER, "Raise VERSION and NUMBER in build.py")


def patches():
    made = []
    older = sorted((int(m[1]), f) for f in RELEASES.glob("*.apk") if (m := re.fullmatch(r"peek-app-(\d+)\.apk", f.name)))
    for number, file in [o for o in older if o[0] < NUMBER][-PATCHES:]:
        require(identity(file)[0] == number, f"{file} has another version")
        data = create(file, APK)
        if len(data) > APK.stat().st_size * 0.9:
            (RELEASES / f"peek-app-{number}-{NUMBER}.patch").unlink(missing_ok=True)
            print(f"No patch from {number}: it would be {len(data):,} bytes")
            continue
        (RELEASES / f"peek-app-{number}-{NUMBER}.patch").write_bytes(data)
        print(f"Patch from {number}: {len(data):,} bytes")
        made.append({"from": number, "fromSha256": sha256(file.read_bytes()).hexdigest(),
                     "size": len(data), "sha256": sha256(data).hexdigest()})
    return made


def body(made):
    data = APK.read_bytes()
    return json.dumps(dict(scope=SCOPE, name=VERSION, certificate=CERTIFICATE, patches=made,
                           apk=dict(version=NUMBER, size=len(data), sha256=sha256(data).hexdigest())),
                      separators=(",", ":"), sort_keys=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--publish", action="store_true", help="Upload the release made before")
    parser.add_argument("--reuse-aot", action="store_true", help="Skip Bun AOT compilation and reuse libbun.so")
    args = parser.parse_args()
    RELEASES.mkdir(parents=True, exist_ok=True)
    if args.publish:
        check_release()
        signed = json.loads(MANIFEST.read_text())["body"]
        made = json.loads(signed)["patches"]
        require(body(made) == signed, "The APK and the manifest differ")
        files = [APK]
        for p in made:
            file = RELEASES / f"peek-app-{p['from']}-{NUMBER}.patch"
            require(sha256(file.read_bytes()).hexdigest() == p["sha256"], f"{file} and the manifest differ")
            files.append(file)
        for file in [*files, MANIFEST]:
            put("app/" + file.name, file)
        return print(f"Published {REGISTRY}app")
    require(public_key(KEYS / "manifest.pem") == KEY, "Incorrect release key")
    published()
    build(reuse_aot=args.reuse_aot, destination=APK, signing=[
        "--ks", KEYS / "android.p12", "--ks-key-alias", "peek", "--ks-pass", f"file:{KEYS / 'password'}"])
    check_release()
    text = body(patches())
    signature = subprocess.check_output(["openssl", "dgst", "-sha256", "-sign", KEYS / "manifest.pem"], input=text.encode())
    MANIFEST.write_text(json.dumps(dict(body=text, signature=base64.b64encode(signature).decode())))
    print(f"{APK} ({APK.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
