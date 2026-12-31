"""Prepare a loopback-only Peek Blood update using the shipping feed writer.

Use two *test builds*, e.g. .out/one.apk and .out/two.apk. Nothing is installed.
"""
from pathlib import Path
import os
import re
import sys

sys.dont_write_bytecode = True
here = Path(__file__).resolve().parent.parent
os.chdir(here)
source = here.parents[2] / "android/solid/tests/feed.py"
out = here / ".out"
config = (out / "made/BuildConfig.java").read_text()
assert 'FEED = "http://127.0.0.1:19321/android/"' in config
assert (out / "test-feed.pem").is_file()
certificate = re.search(r'CERTIFICATE = "([a-f0-9]{64})"',config)[1]
sdk = next(p for p in (Path(os.environ.get("ANDROID_HOME","/nowhere")),Path.home()/"Android/Sdk",
                       Path.home()/".cache/shedflare-money-android/sdk") if (p/"build-tools/37.0.0").is_dir())
body = source.read_text()
# The original writer requires the One checkout and signs for dev.peek.app.test.
# Substitute only the local test identity, SDK and output directory.
body = body[:body.index("APP = ")] + f"""
OUT = Path({str(out)!r})
TOOLS = Path({str(sdk/'build-tools/37.0.0')!r})
CERTIFICATE = {certificate!r}
def test_key(): return OUT / "test-feed.pem"
""" + body[body.index("def version("):]
body = body.replace(r"dev\.peek\.app\.test", r"dev\.peek\.blood").replace("dev.peek.app/app/1","dev.peek.blood/app/1")
sys.argv.append("--no-patch")
exec(compile(body,str(source),"exec"))
