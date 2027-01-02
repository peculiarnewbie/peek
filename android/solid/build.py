#!/usr/bin/env python3
"""Build and locally sign Peek for Android (One 3.19 + Solid universal + Bun AOT).

Self-contained: relies only on a pinned solid-one checkout (SOLID_ONE, default ~/git/web/solid-one)
and the Android SDK/build tools. Produces android/solid/.one/peek-app-local.apk, or
peek-app-test.apk with --test-host: an app of its own, "Peek Test", that updates from
http://127.0.0.1:19321. Both are signed with throwaway keys. release.py makes the real one.
Does not publish or install anything.
"""
import argparse
import base64
import fcntl
import hashlib
import json
import mmap
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from urllib.request import urlopen
from xml.etree import ElementTree
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo
import zlib

APP = Path(__file__).resolve().parent
ROOT = APP.parents[1]
sys.path.insert(0, str(ROOT / "android"))
from release_keys import CERTIFICATE, REGISTRY

# Raise both for every release.
VERSION = "0.4.3"
NUMBER = 7
PACKAGE = "dev.peek.app"
# The public half of ~/.config/peek-android/manifest.pem, as in android/hosted/release.py.
KEY = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAERVvAD5yAcXemjTxlhMexlWpbFe7rjicKBfFaVAV8OEbJ1KlsZwQ3/aRD1tZ1DmVJZDDGFKcmcNneaIblke7abg=="
TEST_FEED = "http://127.0.0.1:19321/android/"
OUT = APP / ".one"
FORK_LINK = APP / "fork"
FORK_COMMIT = "e5fa9e8a2b76375ff59a07da6491cd867871e991"
STRIP_REL = "toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip"
ORIGIN = "peek.peculiarnewbie.com"

LIBS = {
    "com/squareup/okhttp3/okhttp/4.12.0/okhttp-4.12.0": "b1050081b14bb7a3a7e55a4d3ef01b5dcfabc453b4573a4fc019767191d5f4e0",
    "com/squareup/okio/okio-jvm/3.6.0/okio-jvm-3.6.0": "67543f0736fc422ae927ed0e504b98bc5e269fda0d3500579337cb713da28412",
    # Reads QR codes. It needs no Play Services, network or manifest entries, which ML Kit does.
    "com/google/zxing/core/3.5.3/core-3.5.3": "8d8064c1636fdaef7189dd9055c7d59950a8940a12f2293956446ec3c109fd82",
}

# Gives the pages of apps (PluginWebView.java) their bridge before their first script runs.
WEBKIT = ("https://dl.google.com/dl/android/maven2/androidx/webkit/webkit/1.14.0/webkit-1.14.0.aar",
          "265604786ea1c9679e3f860f7f13072375c141f46db9092ed8ef5ecd599a516d")

# Drop unused One runtime AARs (CameraX, ML Kit, Play Services, Media3, Compose, Fresco, etc.).
DROPPED_ARCHIVES = (
    "barcode-scanning-",
    "play-services-",
    "vision-",
    "firebase-",
    "transport-",
    "camera-",
    "exifinterface-",
    "featurecombinationquery-",
    "viewfinder-",
    "media3-",
    "activity-compose-",
    "animation-core",
    "animation.",
    "foundation-layout",
    "foundation.",
    "graphics-shapes",
    "lifecycle-runtime-compose-",
    "material-ripple",
    "material3.",
    "native-sources-release",
    "runtime-annotation",
    "runtime-retain",
    "runtime-saveable",
    "runtime.",
    "savedstate-compose",
    "ui-geometry",
    "ui-graphics",
    "ui-text",
    "ui-unit",
    "ui-util",
    "ui.",
    "bolts-tasks-",
    "drawee-",
    "fbcore-",
    "fresco-",
    "imagepipeline-",
    "memory-type-",
    "middleware-",
    "nativeimagefilters-",
    "nativeimagetranscoder-",
    "nativeloader-",
    "soloader-",
    "ui-common-",
    "ui-core-",
    "urimod-",
    "vito-source-",
    "appcompat-resources-",
    "autofill-",
    "biometric-",
    "cardview-",
    "constraintlayout-",
    "constraintlayout-core-",
    "coordinatorlayout-",
    "credentials-",
    "cursoradapter-",
    "customview-poolingcontainer-",
    "dagger-",
    "drawerlayout-",
    "dynamicanimation-",
    "emoji2-",
    "guava-",
    "kotlinx-serialization-",
    "material-1.13.0",
    "profileinstaller-",
    "startup-runtime-",
    "transition-",
    "vectordrawable-",
    "vectordrawable-animated-",
    "viewpager2-",
    "one-android-host-effects",
    "billing-",
    "review-",
    "core-common-2.0.4",
)

CLASSES_ONLY_ARCHIVES = (
    "appcompat-1.7.0",
    "recyclerview-1.3.1",
    "swiperefreshlayout-1.1.0",
)

# What the dropped archives leave behind. Anything else missing would only show as a crash on a phone, so it
# stops the build.
MISSING = (
    "androidx.appcompat.",  # One's Material dialogs and switches; PeachDOMSelect.java here has none.
    "androidx.credentials.",  # Passkeys
    "androidx.emoji2.",
    "androidx.media3.",  # Video
    "androidx.swiperefreshlayout.R$",
    "androidx.transition.",  # Native stacks
    "androidx.viewpager2.",
    "androidx.window.extensions.",  # On the phones that have them
    "com.google.android.gms.",
    "com.google.android.material.",  # Native sheets, tabs, swipe rows
    "com.google.mlkit.",
    "dev.onejs.onenative.",
    "dev.peach.core.OneKotlinSourceHostView",
    "dev.peach.core.PeachCompose",
    "dev.peach.core.PeachNavigationBar",
)
# The parts of One that lean on those, and why Peek is safe from it. A new one stops the build as well.
LEANING = {
    "PeachActivity": "Material colours, for system colours in CSS and the parts below",
    "PeachBottomSheet": "native sheets",
    "PeachMaterialDialog": "native dialogs",
    "PeachMount": "TooltipCompat, which is Android's own tooltip since 8.0",
    "PeachPager": "native pagers",
    "PeachPasskeys": "passkeys",
    "PeachPredictiveBack": "native stacks",
    "PeachSwipeRow": "native lists",
    "PeachSwitch": "native switches",
    "PeachTabs": "native tabs",
    "PeachVideoPlayer": "video",
}
# Parts of One replaced by a class of the same name in android/.
REPLACED = ("dev/peach/core/PeachDOMSelect",)

# Repair of One 3.19.0's core. A line of text keeps a list of what is in it, and that list can be out of
# date: when it leads back to what the text is in, reading the page for an accessibility service never
# ends, and the app crashes (open Settings, turn the phone, close them). With this, that reading follows
# an entry only if it really is somewhere in the text. The room comes from a part of the same function
# that is for Apple's systems only, whose branch goes away.
CORE_ADDRESS = 0x4000  # what the code's addresses are ahead of its place in the file
CORE_REPAIR = {
    0x825680: ("54000141", "d503201f"),  # b.ne (not Android) -> nop
    0x82576C: ("b84046a2", "17ffffcf"),  # the loop over the entries -> 0x8256a8
    0x8256A8: ("""52806408 721b013f 52803309 9b282ac8 5280020a 5280340b 5280030c 2f00e400
                  2f00e401 9a890149 9a8b018a f94016b9 fc696902 fc6a6903 910023e8 2a1703e0""", """
        b84046a2  ldr w2, [x21], #4        // the entry
        f9400668  ldr x8, [x19, #8]
        f9400108  ldr x8, [x8]
        f944bd08  ldr x8, [x8, #0x978]
        f940d908  ldr x8, [x8, #0x1b0]     // every element, 40 bytes each, its parent first
        2a0203e9  mov w9, w2
        5280050a  mov w10, #40
        5280200b  mov w11, #256
        9b2a2129  smaddl x9, w9, w10, x8
        b9400129  ldr w9, [x9]
        6b17013f  cmp w9, w23
        540004e0  b.eq 0x825770            // in this text: read it
        37f80069  tbnz w9, #31, 0x8256e4
        7100056b  subs w11, w11, #1
        54ffff41  b.ne 0x8256c8
        14000020  b 0x825764               // the next entry"""),
}

# A faster start of the same core. It reads all of Android's fonts on a thread of its own, some 100 ms, but only
# begins when the page is about to be laid out, which then waits for it. With this, the last of the core's own
# initializers begins it, as the library is loaded. androidFonts() starts it once and waits for what it finds, so
# it is called on a thread too: here it would wait for one that waits for the library to be loaded. The room is
# the start of deliverPasskey: Peek asks for no passkeys, and their library is left out.
CORE_REPAIR |= {
    0xA9ABCC: ("d65f03c0", "17eca266"),  # ret -> b 0x5c3564
    0x5C3564: ("""a9bd7bfd a90157f6 a9024ff4 910003fd f9400009 d00088a8 aa0203f6 f9420508 aa0103e2 aa0303f4
                  f9406129 aa0003f5 aa0803e1 d63f0120 72001c1f 54000300 d00088a8""", """
        f81e0ffe  str x30, [sp, #-32]!
        910043e0  add x0, sp, #16
        aa1f03e1  mov x1, xzr
        10000102  adr x2, 0x5c3590
        aa1f03e3  mov x3, xzr
        944234be  bl pthread_create
        35000060  cbnz w0, 0x5c3588        // no thread: it begins when it always did
        f9400be0  ldr x0, [sp, #16]
        9442381b  bl pthread_detach
        f84207fe  ldr x30, [sp], #32
        d65f03c0  ret
        f81e0ffe  str x30, [sp, #-32]!     // 0x5c3590, the thread
        910043e8  add x8, sp, #16          // where its share in the result goes, which is never given back
        9409c197  bl 0x833bf4              // peach_core_impl::androidFonts()
        aa1f03e0  mov x0, xzr
        f84207fe  ldr x30, [sp], #32
        d65f03c0  ret"""),
}

PROGUARD_RULES = """\
-ignorewarnings
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,Exceptions
-keep class dev.peach.core.** { *; }
-keepclasseswithmembernames,includedescriptorclasses class * { native <methods>; }
"""


def require(cond, msg):
    if not cond:
        raise RuntimeError(msg)


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def sha256_file(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def link_fork(check_pin=True) -> Path:
    if not FORK_LINK.exists():
        FORK_LINK.unlink(missing_ok=True)
        FORK_LINK.symlink_to(Path(os.getenv("SOLID_ONE", Path.home() / "git/web/solid-one")))
    fork = FORK_LINK.resolve()
    require(
        (fork / ".one/android/startup/runtime.json").is_file(),
        f"Run `bun run setup --android` and `bun run apk` once in {fork}",
    )
    if check_pin:
        head = subprocess.check_output(["git", "-C", fork, "rev-parse", "HEAD"], text=True).strip()
        require(head == FORK_COMMIT, f"Expected solid-one at {FORK_COMMIT}, found {head}")
    return fork


def fetch_webkit() -> Path:
    url, digest = WEBKIT
    aar = OUT / "libs" / url.rsplit("/", 1)[1]
    aar.parent.mkdir(parents=True, exist_ok=True)
    if not aar.exists():
        with urlopen(url, timeout=40) as r:
            aar.write_bytes(r.read())
    require(sha256_file(aar) == digest, f"Checksum mismatch for {aar.name}")
    return aar


def without_replaced(jar: Path, out: Path) -> Path:
    found = 0
    with ZipFile(jar) as old, ZipFile(out, "w") as new:
        for name in old.namelist():
            if re.sub(r"(\$[\w$]*)?\.class$", "", name) in REPLACED:
                found += 1
            else:
                new.writestr(name, old.read(name))
    require(found >= len(REPLACED), f"{REPLACED} not found in {jar.name}")
    return out


def repair_core(library: Path):
    code = bytearray(library.read_bytes())
    words = lambda text: b"".join(int(w, 16).to_bytes(4, "little") for w in re.findall(r"\b[0-9a-f]{8}\b", text))
    for address, (old, new) in CORE_REPAIR.items():
        at, old, new = address - CORE_ADDRESS, words(old), words(new)
        require(len(old) == len(new) and code[at : at + len(old)] == old, f"One's core is not the one repair_core knows ({address:#x})")
        code[at : at + len(new)] = new
    library.write_bytes(code)


def check_leaning(host: Path):
    uses = subprocess.check_output(["jdeps", "-verbose:class", "--multi-release", "17", host], text=True)
    found = {
        name.split("$")[0].removeprefix("dev.peach.core.")
        for name, used in re.findall(r"^\s+(\S+)\s+-> (\S+)", uses, re.M)
        if used.startswith(MISSING) and used.split("$")[0] != name.split("$")[0]
    }
    unknown = sorted(found - LEANING.keys())
    require(not unknown, f"Parts of One need what this app leaves out: {unknown}")


def check_missing(log: str):
    missing = sorted(set(re.findall(r"Missing class ([\w.$]+)", log)))
    unknown = [name for name in missing if not name.startswith(MISSING)]
    require(not unknown, f"Used by the app, but not in it: {unknown}")


def fetch_jar(rel_path: str, digest: str) -> Path:
    cache = OUT / "libs"
    cache.mkdir(parents=True, exist_ok=True)
    jar = cache / (Path(rel_path).name + ".jar")
    if not jar.exists():
        alt = ROOT / "android/.local" / jar.name
        if alt.exists() and sha256_file(alt) == digest:
            shutil.copyfile(alt, jar)
        else:
            with urlopen("https://repo.maven.apache.org/maven2/" + rel_path + ".jar", timeout=40) as r:
                jar.write_bytes(r.read())
    require(sha256_file(jar) == digest, f"Checksum mismatch for {jar.name}")
    return jar


def generate_wire(work: Path) -> Path:
    data = json.loads(
        subprocess.check_output(
            ["bun", "-e", 'import * as wire from "./screen-protocol.ts"; console.log(JSON.stringify(wire))'],
            cwd=ROOT / "client/src",
        )
    )
    data.pop("STREAM_PRESETS", None)
    require(data["PROTOCOL"] == 4, "Review StreamTransport/Frame before accepting a new wire protocol")
    path = work / "Wire.java"
    lines = ["package dev.peek.app;", "final class Wire {"]
    for name, val in data.items():
        lines.append(f"    static final int {name} = {val};")
    lines.append("}")
    path.write_text("\n".join(lines) + "\n")
    return path


def generate_frame(work: Path) -> Path:
    src = (ROOT / "android/src/Frame.java").read_text()
    require(src.startswith("package dev.peek.android;"), "Unexpected Frame.java package header")
    out = work / "Frame.java"
    out.write_text(src.replace("package dev.peek.android;", "package dev.peek.app;", 1))
    return out


def test_key() -> Path:
    """Signs the feed that only test builds believe."""
    key = OUT / "test-feed.pem"
    if not key.exists():
        run("openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key)
    return key


def public_key(key: Path) -> str:
    der = subprocess.check_output(["openssl", "pkey", "-in", key, "-pubout", "-outform", "DER"])
    return base64.b64encode(der).decode()


def generate_build_config(work: Path, test_host: bool) -> Path:
    out = work / "BuildConfig.java"
    out.write_text(
        f"package dev.peek.app;\npublic final class BuildConfig {{\n"
        f"    public static final boolean TEST_HOST = {'true' if test_host else 'false'};\n"
        f'    static final String FEED = "{TEST_FEED if test_host else REGISTRY}";\n'
        f'    static final String KEY = "{public_key(test_key()) if test_host else KEY}";\n'
        f'    static final String CERTIFICATE = "{CERTIFICATE}";\n}}\n'
    )
    return out


def stop_before_packaging(tmp: Path):
    java = tmp / "bin/java"
    java.parent.mkdir()
    java.write_text(
        f"""#!/bin/sh
case " $* " in *" com.android.manifmerger.Merger "*) : > "{tmp}/packaging"; exit 1 ;; esac
exec "{Path(shutil.which("java")).resolve()}" "$@"
"""
    )
    java.chmod(0o755)


def aot_env(fork: Path, tmp: Path, sdk: Path) -> dict:
    strip = shutil.which("llvm-strip")
    require(strip, "Install llvm-strip")
    link = tmp / "ndk" / STRIP_REL
    link.parent.mkdir(parents=True)
    link.symlink_to(Path(strip).resolve())
    stop_before_packaging(tmp)
    return {
        "PATH": f"{tmp}/bin:{os.environ['PATH']}",
        "HOME": str(fork / ".one/home"),
        "TMPDIR": str(tmp),
        "JAVA_HOME": str(Path(shutil.which("javac")).resolve().parents[1]),
        "NODE_ENV": "production",
        "ANDROID_HOME": str(sdk),
        "ANDROID_SDK_ROOT": str(sdk),
        "ANDROID_NDK_ROOT": str(tmp / "ndk"),
        "NO_COLOR": "1",
    }


def compile_aot(fork: Path, sdk: Path, outdir: Path):
    outdir.mkdir(parents=True, exist_ok=True)
    android = outdir / "android"
    library = android / "libbun.so"
    with (outdir / ".aot.lock").open("a") as lock, tempfile.TemporaryDirectory() as tmp:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if android.exists():
            shutil.rmtree(android)
        print("Compiling Peek for ARM64 (Bun AOT)...", flush=True)
        try:
            result = subprocess.run(
                [
                    "nice", "-n", "10",
                    fork / ".one/bun/bun",
                    fork / ".one/compiler/package/bin/one-android.js",
                    "android", "--project", APP,
                    "--runtime", fork / ".one/android/package",
                    "--out", outdir, "--unsigned",
                ],
                cwd=APP, env=aot_env(fork, Path(tmp), sdk),
                text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            )
            require(
                result.returncode and Path(tmp, "packaging").is_file(),
                f"Unexpected One build result ({result.returncode}):\n{result.stdout[-4000:]}",
            )
            # Verify module graph has Peek's app and ZERO React.
            ids = [m["id"] for m in json.loads((android / "aot/aot-sources.json").read_text())["modules"]]
            require(any(i.endswith("/generated/app.js") for i in ids), "Missing generated/app.js in AOT graph")
            react = [i for i in ids if re.search(r"/node_modules/react(-dom|-reconciler)?/", i)]
            require(not react, f"React leaked into graph: {react}")
            cov = json.loads((android / "aot-coverage.json").read_text())["calls"]
            print(f"{len(ids)} modules, no React, AOT calls: {cov}")

            report = (android / "aot-report.log").read_text()
            m = re.search(r"build id\s+([0-9a-f]{32})\b", report)
            require(m and "Could not resolve" not in report, "Incomplete Bun AOT compilation")
            build_id = bytes.fromhex(m[1])
            for lib in (library, android / "native/lib/arm64-v8a/libbun.so"):
                with lib.open("rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
                    require(data[:6] == b"\x7fELF\x02\x01" and data[16:20] == b"\x03\x00\xb7\x00", f"Expected ARM64 ELF: {lib}")
                    require(b"Bun\x00" + build_id in data[:8192], f"Mismatched Bun build ID: {lib}")
                    require(data.find(ORIGIN.encode()) >= 0, f"Missing origin in {lib}")
            print(f"Verified Bun build {m[1]}")
        except BaseException:
            library.unlink(missing_ok=True)
            raise


def runtime_files(fork: Path):
    directory = fork / ".one/android/startup"
    rt = json.loads((directory / "runtime.json").read_text())

    def resolve(ref):
        meta = rt["files"][ref["file"]]
        path = directory / meta["name"]
        require(sha256_file(path) == meta["sha256"], f"One runtime checksum mismatch: {path}")
        return path

    host = resolve(rt["hosts"]["plain"])
    stubs = [resolve(s["unlinked"]) for s in rt["services"].values()]
    return host, [resolve(rt["classes"]), *stubs, *map(resolve, rt["archives"])]


def select_archives(archives):
    selected = []
    for path in archives:
        name = re.sub(r"^\d+-", "", path.name)
        if name.startswith(DROPPED_ARCHIVES):
            continue
        selected.append((path, name.startswith(CLASSES_ONLY_ARCHIVES)))
    return selected


def add(z: ZipFile, path: Path, name: str):
    """Compress a file in pieces that don't depend on each other, so that an unchanged stretch keeps its
    bytes and patch.py can reuse them. Bun leaves out the 64 KB blocks of its runtime that a program has
    no use for, which moves all that follows; so the blocks themselves say where a piece starts."""
    info = ZipInfo(name)
    info.compress_type = ZIP_DEFLATED
    info.compress_level = 9
    info.external_attr = 0o644 << 16
    with path.open("rb") as source, z.open(info, "w") as out:
        first = True
        while block := source.read(1 << 16):
            if not first and zlib.crc32(block) % 4 == 0:
                end = out._compressor.flush(zlib.Z_FULL_FLUSH)
                out._compress_size += len(end)
                out._fileobj.write(end)
                out._compressor = zlib.compressobj(9, zlib.DEFLATED, -15)
            out.write(block)
            first = False


def build_host_apk(fork: Path, sdk: Path, work: Path, prefetch: bool, test_host: bool, version, destination: Path):
    tools = sdk / "build-tools/37.0.0"
    android_jar = sdk / "platforms/android-37.0/android.jar"
    host_so, archives = runtime_files(fork)

    libs = {"libpeach.so": work / "libpeach.so"}
    run("llvm-strip", "--strip-all", "-o", libs["libpeach.so"], host_so)
    repair_core(libs["libpeach.so"])

    rules = [work / "host.pro"]
    rules[0].write_text(PROGUARD_RULES)

    res = work / "res"
    shutil.copytree(APP / "android/res", res)
    (res / "drawable-nodpi").mkdir(exist_ok=True)
    shutil.copyfile(ROOT / "client/public/icon-192.png", res / "drawable-nodpi/peek.png")
    package = PACKAGE + (".test" if test_host else "")
    shortcuts = res / "xml/shortcuts.xml"
    shortcuts.write_text(shortcuts.read_text().replace(f'targetPackage="{PACKAGE}"', f'targetPackage="{package}"'))

    overlays, assets, packages, jars = [], [], {"dev.peach.core", "dev.peek.app"}, []

    def compile_res(d: Path):
        o = d.parent / (d.parent.name + "-res.zip")
        run(tools / "aapt2", "compile", "--dir", d, "-o", o)
        overlays.extend(["-R", o])

    for path, classes_only in [*select_archives(archives), (fetch_webkit(), False)]:
        if path.suffix == ".jar":
            if re.fullmatch(r"\d+-host\.jar", path.name):
                path = without_replaced(path, work / path.name)
                check_leaning(path)
            jars.append(path)
            continue
        if not prefetch and "solid-one-startup" in path.name:
            continue
        d = work / path.stem
        with ZipFile(path) as aar:
            if not classes_only and "R.txt" in aar.namelist() and aar.read("R.txt").strip():
                pkg = ElementTree.fromstring(aar.read("AndroidManifest.xml")).attrib.get("package")
                if pkg:
                    packages.add(pkg)
            for n in aar.namelist():
                if n == "classes.jar" or (n.startswith("libs/") and n.endswith(".jar")):
                    jars.append(Path(aar.extract(n, d)))
                elif classes_only:
                    continue
                elif n == "proguard.txt":
                    rules.append(Path(aar.extract(n, d)))
                elif n.startswith(("res/", "assets/")):
                    aar.extract(n, d)
                elif n.startswith("jni/arm64-v8a/") and n.endswith(".so"):
                    lib = Path(aar.extract(n, d))
                    libs[lib.name] = lib
        if (d / "res").is_dir():
            compile_res(d / "res")
        if (d / "assets").is_dir():
            assets.extend(["-A", d / "assets"])

    compile_res(res)
    rules.append(work / "aapt.pro")

    manifest_text = (APP / "android/AndroidManifest.xml").read_text()
    manifest_text = manifest_text.replace("__CLEARTEXT__", "true" if test_host else "false")
    manifest_text = manifest_text.replace("__LABEL__", "Peek Test" if test_host else "Peek")
    manifest_text = manifest_text.replace("__PACKAGE__", package)
    if not prefetch:
        manifest_text = manifest_text[: manifest_text.index("<provider")] + manifest_text[manifest_text.index("</application>") :]
    manifest = work / "AndroidManifest.xml"
    manifest.write_text(manifest_text)

    run(
        tools / "aapt2", "link", "--manifest", manifest, "-I", android_jar,
        "--java", work / "symbols",
        "--extra-packages", ":".join(sorted(packages)),
        "--version-name", version[0], "--version-code", str(version[1]), "--rename-manifest-package", package,
        "--proguard", rules[-1], "-c", "en",
        "-o", work / "app.apk", *assets, "--auto-add-overlay", *overlays,
    )

    jars += [fetch_jar(k, v) for k, v in LIBS.items()]
    sources = [
        *(work / "symbols").rglob("R.java"),
        *sorted((APP / "android").glob("*.java")),
        generate_wire(work),
        generate_frame(work),
        generate_build_config(work, test_host),
    ]
    classes = work / "classes"
    classes.mkdir()
    run(
        "javac", "--release", "17", "-proc:none", "-Xlint:-options",
        "-d", classes, "-cp", os.pathsep.join(map(str, [android_jar, *jars])),
        *sources,
    )
    run("jar", "--create", "--file", work / "classes.jar", "-C", classes, ".")
    shrunk = subprocess.run([
        "java", "-XX:ActiveProcessorCount=4", "-Xmx2000m",
        "-cp", tools / "lib/d8.jar", "com.android.tools.r8.R8",
        "--release", "--lib", android_jar, "--min-api", "33", "--output", work,
        *[arg for r in rules for arg in ("--pg-conf", r)],
        work / "classes.jar", *jars,
    ], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    require(shrunk.returncode == 0, shrunk.stderr[-4000:])
    check_missing(shrunk.stderr)
    with ZipFile(work / "app.apk", "a") as z:
        for dex in sorted(work.glob("classes*.dex")):
            add(z, dex, dex.name)
        for name, f in sorted(libs.items()):
            add(z, f, "lib/arm64-v8a/" + name)
    os.replace(work / "app.apk", destination)


def package_apk(fork: Path, sdk: Path, prefetch: bool, test_host: bool, library: Path, destination: Path,
                version=(VERSION, NUMBER), signing=None):
    tools = sdk / "build-tools/37.0.0"
    h = hashlib.sha256(f"{prefetch}:{test_host}:{version}".encode())
    for f in sorted([Path(__file__), *(APP / "android").rglob("*"), ROOT / "android/src/Frame.java", ROOT / "client/src/screen-protocol.ts"]):
        if f.is_file():
            h.update(f.read_bytes())
    cached_host = OUT / f"host-{h.hexdigest()[:16]}.apk"

    with tempfile.TemporaryDirectory(dir=OUT) as tmp_str:
        work = Path(tmp_str)
        if not cached_host.exists():
            print("Building cached native host APK...", flush=True)
            for old in OUT.glob("host-*.apk"):
                old.unlink()
            build_host_apk(fork, sdk, work, prefetch, test_host, version, cached_host)
        shutil.copyfile(cached_host, work / "full.apk")
        run("llvm-strip", "--strip-all", "-o", work / "libbun.so", library)
        with ZipFile(work / "full.apk", "a") as z:
            add(z, work / "libbun.so", "lib/arm64-v8a/libbun.so")

        if signing is None:
            key = OUT / "local.jks"
            if not key.exists():
                run(
                    "keytool", "-genkeypair", "-keystore", key,
                    "-storepass", "android", "-keypass", "android",
                    "-alias", "peek-app", "-keyalg", "RSA", "-validity", "3650",
                    "-dname", "CN=Peek Local",
                )
            signing = ["--ks", key, "--ks-pass", "pass:android"]
        run(tools / "zipalign", "-f", "4", work / "full.apk", work / "aligned.apk")
        run(
            tools / "apksigner", "sign", "--v4-signing-enabled", "false",
            "--v1-signing-enabled", "false", *signing,
            "--out", destination, work / "aligned.apk",
        )
    print(f"Built {destination} ({destination.stat().st_size:,} bytes)")


def build(*, test_host=False, prefetch=True, reuse_aot=False, any_fork=False, version=(VERSION, NUMBER),
          signing=None, destination: Path):
    OUT.mkdir(parents=True, exist_ok=True)
    fork = link_fork(check_pin=not any_fork)
    sdk = Path(os.getenv("SOLID_ONE_SDK", fork / ".one/sdk"))
    # The two kinds hold different programs. Never package one as the other.
    outdir = OUT / ("build-test" if test_host else "build")
    if not reuse_aot:
        run("bun", "bundle.ts", *(["--test-host"] if test_host else []), cwd=APP)
        compile_aot(fork, sdk, outdir)
    package_apk(fork, sdk, prefetch, test_host, outdir / "android/libbun.so", destination, version, signing)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--test-host", action="store_true", help="Build Peek Test for tests/host.ts")
    parser.add_argument("--number", type=int, default=NUMBER, help="Version code of a test build")
    parser.add_argument("--no-prefetch", action="store_true", help="Omit solid-one-startup font prefetch")
    parser.add_argument("--reuse-aot", action="store_true", help="Skip Bun AOT compilation and reuse libbun.so")
    parser.add_argument("--any-fork", action="store_true", help="Skip pinned solid-one commit check")
    args = parser.parse_args()
    if args.number != NUMBER and not args.test_host:
        parser.error("--number is for --test-host")
    build(
        test_host=args.test_host, prefetch=not args.no_prefetch, reuse_aot=args.reuse_aot, any_fork=args.any_fork,
        version=(VERSION if args.number == NUMBER else f"0.0.{args.number}", args.number),
        destination=OUT / ("peek-app-test.apk" if args.test_host else "peek-app-local.apk"),
    )


if __name__ == "__main__":
    main()
