#!/usr/bin/env python3
"""Check patch.py, and what the app does with a release, a patch, a frame and a QR code, on the JVM.

updates.py [OLD.apk NEW.apk] also uses a real pair of builds.
"""
from pathlib import Path
import random
import sys
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

APP = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(APP))
from build import LIBS, add, fetch_jar, generate_frame, generate_wire, run
from patch import create

# Android has org.json built in; its android.jar only has stubs.
JSON = ("org/json/json/20240303/json-20240303", "3cf6cd6892e32e2b4c1c39e0f52f5248a2f5b37646fdfbb79a66b46b618414ed")


def pair(work):
    """Two small archives: one file the same, one new, and a library with another start and end, whose runtime
    also lost a block, as when Bun has no use for it any more."""
    noise = random.Random(1)
    runtime, program = noise.randbytes(64 << 16), [noise.randbytes(90_000), noise.randbytes(120_000)]
    made = []
    for i in range(2):
        library = work / "lib"
        library.write_bytes(bytes([i]) * 0x10000 + runtime[:20 << 16] + runtime[(20 + i) << 16:] + program[i])
        same = work / "same"
        same.write_bytes(runtime[:50_000])
        path = work / f"{i}.apk"
        with ZipFile(path, "w", ZIP_DEFLATED) as z:
            if i:
                add(z, same, "new")
            add(z, same, "same")
            add(z, library, "lib")
        with ZipFile(path) as z:
            assert z.testzip() is None and z.read("lib") == library.read_bytes()
        made.append(path)
    return made


def main():
    with TemporaryDirectory() as tmp:
        work = Path(tmp)
        zxing = fetch_jar(*next(lib for lib in LIBS.items() if "zxing" in lib[0]))
        run("javac", "--release", "17", "-d", work, "-cp", zxing, generate_wire(work), generate_frame(work),
            APP / "android/JpegTemplates.java", APP / "android/PaletteDecoder.java",
            APP / "android/QrDecoder.java", APP / "android/FileName.java", APP / "tests/DecodeTest.java")
        run("java", "-ea", "-cp", f"{work}:{zxing}", "dev.peek.app.DecodeTest")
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
                assert patch.stat().st_size < size / 4, "Unchanged stretches were not reused"
            run("java", "-ea", "-cp", f"{work}:{jar}", "dev.peek.app.UpdatesTest", old, new, patch)


main()
