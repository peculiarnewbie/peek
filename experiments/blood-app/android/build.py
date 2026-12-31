#!/usr/bin/env python3
"""Build "Peek Blood" (dev.peek.blood), a locally signed APK, in .out/. Installs nothing.

    build.py [--test-host [--instrument]] [--check | --reuse]    # --reuse: only Java, manifest and resources changed

BLOOD_SRC: a checkout of anomalyco/blood at the version in workspace.blood, for its Android host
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

sys.dont_write_bytecode = True
APP = Path(__file__).resolve().parent
OUT = APP / ".out"
# The first SDK that has an NDK and these build tools.
SDK = next(p for p in (Path(os.environ.get("ANDROID_HOME", "/nowhere")), Path.home() / "Android/Sdk",
                       Path.home() / ".cache/shedflare-money-android/sdk")
           if (p / "ndk").is_dir() and (p / "build-tools/37.0.0").is_dir())
NDK = max((SDK / "ndk").iterdir())
TOOLS = SDK / "build-tools/37.0.0"
PEEK = APP.parents[2] / "android/solid"
JAR = SDK / "platforms/android-37.0/android.jar"
VERSION = re.search(r'toolchain: "([\d.]+)"', (APP / "../workspace.blood").read_text())[1]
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
        run("git", "apply", APP / "../../blood-android/pipeline-cache.patch", cwd=src)
    return src


def fresh(path: Path) -> Path:
    shutil.rmtree(path, ignore_errors=True)
    path.mkdir(parents=True)
    return path


OUT.mkdir(exist_ok=True)
ui = source() / "pkg/ui"

# Only the Android target needs ui.android or native host sources.
stage = OUT / "workspace"
stage.mkdir(exist_ok=True)
(stage / "workspace.blood").write_text('Workspace { toolchain: "' + VERSION + '", members: ["stream", "android", "phone"] }')
for name in ("stream", "android"):
    src = APP.parent / name
    dst = fresh(stage / name)
    for f in src.glob("*.blood"):
        shutil.copy2(f, dst)
    if name == "android":
        shutil.copytree(src / "src", dst / "src")
package = fresh(stage / "phone")
for f in (APP / "app").iterdir():
    if f.suffix in (".blood", ".c"):
        shutil.copy2(f, package)
shutil.copytree(ui / "android/host", package / "android/host", dirs_exist_ok=True)
shutil.copy2(ui / "android/AndroidApp.h", package / "android")
for name in ("ui_host_abi.h", "ui_host_abi_gen.h", "ui_clips.h", "ui_icons.h", "ui_ime.h"):
    shutil.copy2(ui / name, package)
(package / "mac").mkdir(exist_ok=True)
shutil.copy2(ui / "mac/ui_types.h", package / "mac")

env = {**os.environ, "ANDROID_NDK_HOME": str(NDK)}
env["BLOOD_JOBS"] = "1"
shutil.copy2(APP / "../../blood-android/package.lock", stage)
if "--check" in sys.argv:
    for action in ("check", "lint", "test"):
        run("nice", BLOOD, action, cwd=stage, env=env)
    sys.exit()

library = OUT / "libpeek.so"
if not ("--reuse" in sys.argv and library.exists()):
    run("nice", BLOOD, "build", "peek_phone", "--emit", "cdylib", "--target", "android-arm64",
        "--lto=thin", "-o", library, cwd=stage, env=env)
    run(NDK / "toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip", "--strip-unneeded", library)

# Reuse the checksums of the shipping app, with an independent cache.
sys.path.insert(0, str(PEEK))
spec = importlib.util.spec_from_file_location("peek_build", PEEK / "build.py")
peek = importlib.util.module_from_spec(spec)
spec.loader.exec_module(peek)
java = fresh(OUT / "java")
made = fresh(OUT / "made")
peek.OUT = OUT
test = "--test-host" in sys.argv
(made / "Build.java").write_text("package dev.peek.blood; final class Build { static final boolean TEST = " +
                                str(test).lower() + "; }")
manifest = (APP / "app/AndroidManifest.xml").read_text()
res = shutil.copytree(APP / "app/res", made / "res")
if test:
    if "--instrument" in sys.argv:
        shutil.copy2(APP / "tests/InputTest.java", made)
        run(NDK / "toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android33-clang",
            "-std=c17", "-D_DEFAULT_SOURCE", "-shared", "-fPIC", "-O2", "-Wl,-z,max-page-size=16384",
            APP / "tests/codec_jni.c", APP / "app/codec.c", "-lmediandk", "-ldl", "-o", made / "libtrial.so")
        manifest = manifest.replace("</manifest>", '<instrumentation android:name=".InputTest" android:targetPackage="dev.peek.blood" /></manifest>')
    (res / "xml").mkdir()
    (res / "xml/network.xml").write_text("""<network-security-config>
        <base-config cleartextTrafficPermitted="false"/>
        <domain-config cleartextTrafficPermitted="true"><domain>127.0.0.1</domain></domain-config>
    </network-security-config>""")
    manifest = manifest.replace('android:usesCleartextTraffic="false"', 'android:networkSecurityConfig="@xml/network"')
(made / "AndroidManifest.xml").write_text(manifest)
# The shipping provider's only dependency on StreamTransport is its fetch helper.
clip = (PEEK / "android/ClipImages.java").read_text().replace("package dev.peek.app;", "package dev.peek.blood;")
(made / "ClipImages.java").write_text(clip[:clip.index("    public static void fetch(")] +
                                     clip[clip.index("    /** Reads an image"):])
jars = [peek.fetch_jar(name, digest) for name, digest in peek.LIBS.items() if "zxing" not in name]
# The app gets this one from One. OkHttp needs it.
jars.append(peek.fetch_jar("org/jetbrains/kotlin/kotlin-stdlib/1.9.10/kotlin-stdlib-1.9.10",
                           "55e989c512b80907799f854309f3bc7782c5b3d13932442d0379d5c472711504"))
run("javac", "-nowarn", "-Xlint:-options", "--release", "17", "-classpath", os.pathsep.join(map(str, [JAR, *jars])), "-d", java,
    *(ui / "android/java").rglob("*.java"), *(APP / "app/java").glob("*.java"), *made.glob("*.java"))
run("jar", "--create", "--file", OUT / "classes.jar", "-C", java, ".")
run("java", "-Xmx768m", "-XX:ActiveProcessorCount=2", "-cp", TOOLS / "lib/d8.jar", "com.android.tools.r8.R8", "--release", "--min-api", "33",
    "--lib", JAR, "--output", java, "--pg-conf", APP / "app/keep.pro", OUT / "classes.jar", *jars,
    stderr=subprocess.DEVNULL)

run(TOOLS / "aapt2", "compile", "--dir", res, "-o", OUT / "res.zip")
raw = OUT / "raw.apk"
run(TOOLS / "aapt2", "link", "-I", JAR, "--manifest", made / "AndroidManifest.xml",
    "-o", raw, OUT / "res.zip")
with ZipFile(raw, "a") as out:
    out.write(java / "classes.dex", "classes.dex", ZIP_DEFLATED)
    # Stored, so that Android maps it straight from the APK.
    out.write(library, "lib/arm64-v8a/libpeek.so", ZIP_STORED)
    if (made / "libtrial.so").exists():
        out.write(made / "libtrial.so", "lib/arm64-v8a/libtrial.so", ZIP_STORED)
key = Path(os.getenv("PEEK_BLOOD_KEY", OUT / "local.jks"))
if not key.exists():
    run("keytool", "-genkeypair", "-keystore", key, "-storepass", "android", "-alias", "local",
        "-keyalg", "RSA", "-validity", "10000", "-dname", "CN=local")
final = OUT / "peek-blood.apk"
aligned = OUT / "aligned.apk"
run(TOOLS / "zipalign", "-f", "-P", "16", "4", raw, aligned)
run(TOOLS / "apksigner", "sign", "--ks", key, "--ks-pass", "pass:android", "--out", final, aligned)
print(final, final.stat().st_size)
