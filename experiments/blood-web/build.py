#!/usr/bin/env python3
"""Build the screens for the browser, in .out/site/ (welcome.html, desktop.html).

    build.py [--stock] [--android-check]

--stock: ui.web as it comes, without web-text.patch, in .out/site-stock/.
--android-check: only check that welcome.blood also compiles with ui.android (android.blood).
BLOOD_SRC: a checkout of anomalyco/blood at the version in package.blood, for ui.web's JavaScript, which
packages can't reach. Cloned into .out/ when not set.
"""
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

APP = Path(__file__).resolve().parent
OUT = APP / ".out"
VERSION = re.search(r'toolchain: "([\d.]+)"', (APP / "package.blood").read_text())[1]
BLOOD = Path.home() / ".blood/bin/blood"


def run(*command, **more):
    subprocess.run([str(c) for c in command], check=True, **more)


def source() -> Path:
    if os.environ.get("BLOOD_SRC"):
        return Path(os.environ["BLOOD_SRC"])
    src = OUT / f"blood-{VERSION}"
    if not src.exists():
        run("git", "clone", "-q", "--depth", "1", "--branch", f"v{VERSION}", "https://github.com/anomalyco/blood", src)
    return src


def stage(name: str, files: dict[str, str]) -> Path:
    """Files that did not change keep their time, and Blood's store stays between builds."""
    package = OUT / name
    package.mkdir(parents=True, exist_ok=True)
    for old in package.glob("*.blood"):
        if old.name not in files:
            old.unlink()
    for file, text in files.items():
        if not (package / file).exists() or (package / file).read_text() != text:
            (package / file).write_text(text)
    return package


read = lambda name: (APP / name).read_text()
if "--android-check" in sys.argv:
    package = stage("android", {"package.blood": read("android-package.blood"), "welcome.blood": read("welcome.blood"),
                                "android.blood": read("android.blood")})
    run(BLOOD, "pkg", "lock", cwd=package)
    run("nice", BLOOD, "check", ".", cwd=package)
    sys.exit()

stock = "--stock" in sys.argv
web = source() / "pkg/ui/web"
files = {f: read(f) for f in ("package.blood", "welcome.blood", "web.blood", "desktop.blood", "frame.blood")}
site = OUT / ("site-stock" if stock else "site")
shutil.rmtree(site, ignore_errors=True)
site.mkdir(parents=True)
for name in ("abi", "trap", "host", "window", "render", "editor"):
    shutil.copy2(web / f"js/{name}.js", site)
if not stock:
    shutil.copy2(web / "surface.blood", site)
    run("git", "init", "-q", ".", cwd=site)  # or git apply takes the paths from Peek's root
    run("git", "apply", APP / "web-text.patch", cwd=site)
    shutil.rmtree(site / ".git")
    # The patched Surface can't stand in for ui.web's in a package, so it becomes a file of this one.
    files["surface.blood"] = (site / "surface.blood").read_text().replace("namespace ui.web", "namespace peek_ui")
    files["frame.blood"] = files["frame.blood"].replace("ui.web.", "peek_ui.")
    files["text.blood"] = read("text.blood")
    (site / "surface.blood").unlink()
shutil.copy2(source() / "pkg/ui/linux/shaders.wgsl.inc", site / "ui.wgsl")
# One minified file, as a production page would have it. host.js alone is five more requests, in two steps.
run("bun", "build", "--minify", "--target=browser", f"--outfile={site / 'app.js'}", site / "host.js", stdout=subprocess.DEVNULL)
for name in ("abi", "trap", "host", "window", "render", "editor"):
    (site / f"{name}.js").unlink()
for page in (APP / "pages").glob("*.html"):
    shutil.copy2(page, site)

package = stage("package-stock" if stock else "package", files)
if (APP / "package.lock").exists():
    shutil.copy2(APP / "package.lock", package)
else:
    run(BLOOD, "pkg", "lock", cwd=package)
    shutil.copy2(package / "package.lock", APP)
run("nice", BLOOD, "build", "peek_ui", "--emit", "cdylib", "--target", "wasm32-unknown-unknown", "--opt", "z", "--lto", "full",
    "-o", site / "surface.wasm", cwd=package)
print(site, (site / "surface.wasm").stat().st_size)
