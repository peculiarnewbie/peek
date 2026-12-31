#!/usr/bin/env python3
"""Check and test both sides, and build the web one into .out/site/.

BLOOD_WEB: a checkout of anomalyco/blood-web at the commit in web/package.blood, for its JavaScript.
"""
import os
from pathlib import Path
import shutil
import subprocess

APP = Path(__file__).resolve().parent
OUT = APP / ".out"
BLOOD = Path.home() / ".blood/bin/blood"
run = lambda *command, **more: subprocess.run([str(c) for c in command], check=True, **more)

for side in ("web", "android"):
    package = OUT / side
    package.mkdir(parents=True, exist_ok=True)
    for file in (*APP.glob("*.blood"), *(APP / side).glob("*.blood")):
        shutil.copy2(file, package)
    if not (package / "package.lock").exists():
        run(BLOOD, "pkg", "lock", cwd=package)
    run(BLOOD, "check", ".", cwd=package)
    run(BLOOD, "test", ".", cwd=package)
site = OUT / "site"
site.mkdir(exist_ok=True)
run("nice", BLOOD, "build", "peek_shared.bw_call", "-o", site / "machines.wasm", "--emit", "cdylib",
    "--target", "wasm32-unknown-unknown", "--opt", "z", "--lto", "full", cwd=OUT / "web")
for name in ("boot-prod", "host", "net", "motion"):
    shutil.copy2(Path(os.environ["BLOOD_WEB"]) / f"js/blood-{name}.min.js", site)
shutil.copy2(APP / "web/index.html", site)
shutil.copy2(APP.parents[1] / "client/src/styles.css", site)
