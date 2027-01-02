#!/usr/bin/env python3
"""Build "Peek Blood" (dev.peek.blood), a locally signed APK, in .out/. Installs nothing.

    build.py [--check | --reuse]    # --reuse: only Java, manifest and resources changed

BLOOD_SRC: a checkout of anomalyco/blood at the version in package.blood, for its Android host
(C and Java), which packages can't reach. Cloned into .out/ and given
pipeline-cache.patch when not set.
"""
import importlib.util
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

APP = Path(__file__).resolve().parent
OUT = APP / ".out"
# The first SDK that has an NDK and these build tools.
SDK = next(p for p in (Path(os.environ.get("ANDROID_HOME", "/nowhere")), Path.home() / "Android/Sdk",
                       Path.home() / ".cache/shedflare-money-android/sdk")
           if (p / "ndk").is_dir() and (p / "build-tools/37.0.0").is_dir())
NDK = max((SDK / "ndk").iterdir())
TOOLS = SDK / "build-tools/37.0.0"
PEEK = APP.parents[1] / "android/solid"
JAR = SDK / "platforms/android-37.0/android.jar"
VERSION = re.search(r'toolchain: "([\d.]+)"', (APP / "package.blood").read_text())[1]
BLOOD = Path.home() / ".blood/bin/blood"


def run(*command, **more):
    subprocess.run([str(c) for c in command], check=True, **more)


def source() -> Path:
    if os.environ.get("BLOOD_SRC"):
        return Path(os.environ["BLOOD_SRC"])
    src = OUT / f"blood-{VERSION}"
    if not src.exists():
        run("git", "clone", "-q", "--depth", "1", "--branch", f"v{VERSION}",
            "https://github.com/anomalyco/blood", src)
        run("git", "apply", APP / "pipeline-cache.patch", cwd=src)
    return src


def fresh(path: Path) -> Path:
    shutil.rmtree(path, ignore_errors=True)
    path.mkdir(parents=True)
    return path


OUT.mkdir(exist_ok=True)
ui = source() / "pkg/ui"

# A package can only compile C inside itself, so the host is copied beside ours.
# It stays between builds, with Blood's store in it.
package = OUT / "package"
package.mkdir(exist_ok=True)
for name in ("package.blood", "main.blood", "welcome.blood", "machines.blood", "bridge.c"):
    shutil.copy2(APP / name, package)
shutil.copytree(ui / "android/host", package / "android/host", dirs_exist_ok=True)
shutil.copy2(ui / "android/AndroidApp.h", package / "android")
for name in ("ui_host_abi.h", "ui_host_abi_gen.h", "ui_clips.h", "ui_icons.h", "ui_ime.h"):
    shutil.copy2(ui / name, package)
(package / "mac").mkdir(exist_ok=True)
shutil.copy2(ui / "mac/ui_types.h", package / "mac")

env = {**os.environ, "ANDROID_NDK_HOME": str(NDK)}
if (APP / "package.lock").exists():
    shutil.copy2(APP / "package.lock", package)
else:
    run(BLOOD, "pkg", "lock", cwd=package, env=env)
    shutil.copy2(package / "package.lock", APP)
if "--check" in sys.argv:
    run(BLOOD, "check", ".", cwd=package, env=env)
    sys.exit()

library = OUT / "libpeek.so"
if not ("--reuse" in sys.argv and library.exists()):
    run("nice", BLOOD, "build", "peek_android", "--emit", "cdylib", "--target", "android-arm64",
        "--lto=thin", "-o", library, cwd=package, env=env)
    run(NDK / "toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip", "--strip-unneeded", library)

# Peek's own stream and desktop view, as they are, for host.ts only: TEST_HOST.
sys.path.insert(0, str(PEEK))
spec = importlib.util.spec_from_file_location("peek_build", PEEK / "build.py")
peek = importlib.util.module_from_spec(spec)
spec.loader.exec_module(peek)
java = fresh(OUT / "java")
made = fresh(OUT / "made")
shared = [PEEK / "android" / f"{name}.java" for name in (
    "ClipImages", "JpegTemplates", "PaletteDecoder", "Pixels", "Routes", "StreamTransport", "VideoRegionDecoder")]
jars = [peek.fetch_jar(name, digest) for name, digest in peek.LIBS.items() if "zxing" not in name]
# The app gets this one from One. OkHttp needs it.
jars.append(peek.fetch_jar("org/jetbrains/kotlin/kotlin-stdlib/1.9.10/kotlin-stdlib-1.9.10",
                           "55e989c512b80907799f854309f3bc7782c5b3d13932442d0379d5c472711504"))
run("javac", "-nowarn", "-Xlint:-options", "--release", "17", "-classpath", os.pathsep.join(map(str, [JAR, *jars])), "-d", java,
    *(ui / "android/java").rglob("*.java"), *(APP / "android/src").glob("*.java"), *shared,
    peek.generate_wire(made), peek.generate_frame(made), peek.generate_build_config(made, True))
run("jar", "--create", "--file", OUT / "classes.jar", "-C", java, ".")
run("java", "-Xmx1500m", "-cp", TOOLS / "lib/d8.jar", "com.android.tools.r8.R8", "--release", "--min-api", "33",
    "--lib", JAR, "--output", java, "--pg-conf", APP / "android/keep.pro", OUT / "classes.jar", *jars,
    stderr=subprocess.DEVNULL)

run(TOOLS / "aapt2", "compile", "--dir", APP / "android/res", "-o", OUT / "res.zip")
raw = OUT / "raw.apk"
run(TOOLS / "aapt2", "link", "-I", JAR, "--manifest", APP / "android/AndroidManifest.xml",
    "-o", raw, OUT / "res.zip")
with ZipFile(raw, "a") as out:
    out.write(java / "classes.dex", "classes.dex", ZIP_DEFLATED)
    # Stored, so that Android maps it straight from the APK.
    out.write(library, "lib/arm64-v8a/libpeek.so", ZIP_STORED)
key = OUT / "local.jks"
if not key.exists():
    run("keytool", "-genkeypair", "-keystore", key, "-storepass", "android", "-alias", "local",
        "-keyalg", "RSA", "-validity", "10000", "-dname", "CN=local")
final = OUT / "peek-blood.apk"
aligned = OUT / "aligned.apk"
run(TOOLS / "zipalign", "-f", "-P", "16", "4", raw, aligned)
run(TOOLS / "apksigner", "sign", "--ks", key, "--ks-pass", "pass:android", "--out", final, aligned)
print(final, final.stat().st_size)
