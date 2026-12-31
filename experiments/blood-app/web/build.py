#!/usr/bin/env python3
"""Build a machine page in ../.out/site. --compare adds combined and inline preview variants."""
import base64
import os
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
OUT = ROOT / ".out"
SITE = OUT / "site"
WEB = Path(os.environ.get("BLOOD_WEB", ROOT / ".src/blood-web"))
REV = "6c5bf35a295272aa863b7b6f11ff21ebdbd56eaa"
BLOOD = shutil.which("blood") or Path.home() / ".blood/bin/blood"
os.environ["BLOOD_JOBS"] = "1"

def run(*cmd, cwd=HERE):
    subprocess.run(["nice", *cmd], cwd=cwd, check=True)

if not WEB.exists():
    run("git", "clone", "https://github.com/anomalyco/blood-web.git", WEB)
    run("git", "checkout", REV, cwd=WEB)
if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=WEB).decode().strip() != REV:
    sys.exit("BLOOD_WEB must be at " + REV)
SITE.mkdir(exist_ok=True, parents=True)
# The wasm linker accepts --allow-undefined for JS imports. Native blood
# test passes common flags to clang, so add it only in the wasm workspace.
work = OUT / "wasm"
work.mkdir(exist_ok=True)
(work / "workspace.blood").write_text('Workspace { toolchain: "0.0.28", members: ["stream","web"] }')
shutil.copy2(ROOT / "package.lock", work)
for name in ["stream", "web"]:
    (work / name).mkdir(exist_ok=True)
for old in (work / "stream").glob("*.blood"):
    old.unlink()
for path in (ROOT / "stream").glob("*.blood"):
    shutil.copy2(path, work / "stream")
def wasm(name, files):
    dest = work / "web"
    for old in dest.glob("*.blood"):
        old.unlink()
    package = (HERE / "package.blood").read_text().replace("ffi: Ffi {", 'ffi: Ffi { common: Link { ld_flags: ["--allow-undefined"] }')
    (dest / "package.blood").write_text(package)
    for file in files:
        shutil.copy2(HERE / (file + ".blood"), dest)
    run(BLOOD, "build", "peek_web", "--target", "wasm32-unknown-unknown", "--emit", "cdylib",
        "--opt", "z", "--lto", "full", "-o", SITE / (name + ".wasm"), cwd=dest)

live = ["desktop", "paint", "profile", "input"]
wasm("desktop", live)
wasm("toolbar", ["toolbar"])
if "--compare" in sys.argv:
    wasm("combined", live + ["toolbar"])
wasm("tiles", ["tiles"])
for name in ["core", "host", "motion", "net"]:
    shutil.copy2(WEB / f"js/blood-{name}.min.js", SITE)
for name in ["desktop", "tiles"]:
    run("bun", "build", name + ".js", "--minify", "--target=browser", "--external", "./blood-core.min.js",
        "--outfile", SITE / (name + ".js"))
html = (HERE / "index.html").read_text()
(SITE / "index.html").write_text(html)
if "--compare" in sys.argv:
    (SITE / "combined.html").write_text(html.replace("desktop.wasm", "combined.wasm"))
    wasm("early", ["profile", "early"])
    js = subprocess.check_output(["nice", "bun", "build", "early.js", "--minify"], cwd=HERE).decode()
    inline = js.replace("BOOT_BYTES", base64.b64encode((SITE / "early.wasm").read_bytes()).decode())
    assert "</script" not in inline and len(inline) > 10000
    (SITE / "preview.html").write_text(html.replace('<script type="module"', '<script>' + inline + '</script><script type="module"'))
else:
    # A normal build after a benchmark must not serve stale variants.
    for file in ["combined.html", "combined.wasm", "preview.html", "early.wasm"]:
        (SITE / file).unlink(missing_ok=True)
