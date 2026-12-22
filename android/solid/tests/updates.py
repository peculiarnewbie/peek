#!/usr/bin/env python3
"""Check patch.py, and the app's own checks of a release and a patch, on the JVM.

updates.py [OLD.apk NEW.apk] also uses a real pair of builds.
"""
from pathlib import Path
import random
import sys
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

APP = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(APP))
from build import add, fetch_jar, run
from patch import create

# Android has org.json built in; its android.jar only has stubs.
JSON = ("org/json/json/20240303/json-20240303", "3cf6cd6892e32e2b4c1c39e0f52f5248a2f5b37646fdfbb79a66b46b618414ed")


def pair(work):
    """Two small archives: one file the same, one with a changed end, one new."""
    noise = random.Random(1)
    runtime, program = noise.randbytes(700_000), [noise.randbytes(90_000), noise.randbytes(120_000)]
    made = []
    for i in range(2):
        library = work / "lib"
        library.write_bytes(bytes([i]) * 0x3000 + runtime + program[i])
        same = work / "same"
        same.write_bytes(runtime[:50_000])
        path = work / f"{i}.apk"
        with ZipFile(path, "w", ZIP_DEFLATED) as z:
            if i:
                add(z, same, "new")
            add(z, same, "same")
            add(z, library, "lib", (0x3000, 0x3000 + len(runtime)))
        with ZipFile(path) as z:
            assert z.testzip() is None and z.read("lib") == library.read_bytes()
        made.append(path)
    return made


def main():
    with TemporaryDirectory() as tmp:
        work = Path(tmp)
        jar = fetch_jar(*JSON)
        run("javac", "--release", "17", "-d", work, "-cp", jar, APP / "android/Release.java", APP / "android/Delta.java",
            APP / "tests/UpdatesTest.java")
        pairs = [pair(work)] + ([sys.argv[1:3]] if len(sys.argv) == 3 else [])
        for old, new in pairs:
            patch = work / "patch"
            patch.write_bytes(create(old, new))
            size = Path(new).stat().st_size
            print(f"{size:,} byte APK, {patch.stat().st_size:,} byte patch")
            if len(pairs) == 1:
                assert patch.stat().st_size < 190_000, "Unchanged stretches were not reused"
            run("java", "-ea", "-cp", f"{work}:{jar}", "dev.peek.app.UpdatesTest", old, new, patch)


main()
