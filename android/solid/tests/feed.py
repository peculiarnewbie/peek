#!/usr/bin/env python3
"""Offer one Peek Test APK as an update to another: feed.py INSTALLED.apk NEW.apk [--no-patch]

Signs .one/test-feed for tests/host.ts with the key that only test builds believe.
"""
import base64
from hashlib import sha256
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys

APP = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(APP))
from build import CERTIFICATE, OUT, link_fork, test_key
from patch import create

TOOLS = link_fork(check_pin=False) / ".one/sdk/build-tools/37.0.0"


def version(apk):
    text = subprocess.check_output([TOOLS / "aapt2", "dump", "badging", apk], text=True)
    found = re.search(r"name='dev\.peek\.app\.test' versionCode='(\d+)' versionName='([\d.]+)'", text)
    if not found:
        raise SystemExit(f"Not a test build: {apk}")
    return int(found[1]), found[2]


old, new = Path(sys.argv[1]), Path(sys.argv[2])
(installed, _), (number, name) = version(old), version(new)
feed = OUT / "test-feed"
shutil.rmtree(feed, ignore_errors=True)
feed.mkdir()
shutil.copyfile(new, feed / f"peek-app-{number}.apk")
patches = []
if "--no-patch" not in sys.argv:
    data = create(old, new)
    (feed / f"peek-app-{installed}-{number}.patch").write_bytes(data)
    patches.append({"from": installed, "fromSha256": sha256(old.read_bytes()).hexdigest(),
                    "size": len(data), "sha256": sha256(data).hexdigest()})
    print(f"Patch from {installed}: {len(data):,} bytes")
body = json.dumps(dict(scope="dev.peek.app/app/1", name=name, certificate=CERTIFICATE, patches=patches,
                       apk=dict(version=number, size=new.stat().st_size, sha256=sha256(new.read_bytes()).hexdigest())))
signature = subprocess.check_output(["openssl", "dgst", "-sha256", "-sign", test_key()], input=body.encode())
(feed / "app.json").write_text(json.dumps(dict(body=body, signature=base64.b64encode(signature).decode())))
print(f"Offering {name} ({number}), {new.stat().st_size:,} bytes")
