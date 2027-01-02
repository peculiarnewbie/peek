#!/usr/bin/env python3
"""Build ../.out/site and ../.out/hosted. --compare adds combined and inline preview variants."""
import base64
import os
import re
import json
import hashlib
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
OUT = ROOT / ".out"
SITE = OUT / "site"
WEB = Path(os.environ.get("BLOOD_WEB", ROOT / ".src/blood-web"))
REV = "902671ab369fa9dabde4d755c5154a99b82f4a38"
BLOOD = shutil.which("blood") or Path.home() / ".blood/bin/blood"
os.environ["BLOOD_JOBS"] = "1"
NICE = ["nice"] if shutil.which("nice") else [] # not on Windows

def run(*cmd, cwd=HERE):
    subprocess.run([*NICE, *cmd], cwd=cwd, check=True)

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
(work / "workspace.blood").write_text('Workspace { toolchain: "0.0.30", members: ["core","stream","web"] }')
shutil.copy2(ROOT / "package.lock", work)
for name in ["core", "stream", "web"]:
    (work / name).mkdir(exist_ok=True)
for part in ["stream","core"]:
    for old in (work / part).glob("*.blood"):
        old.unlink()
    for path in (ROOT / part).glob("*.blood"):
        shutil.copy2(path, work / part)
# Each copy of the UI has exactly one mode for its lifetime. Fold just
# the two State flag reads in the temporary workspace so LTO can remove
# unreachable screens, reducers and their tables. The shared source and
# native tests continue to handle all three modes.
def specialize(direct):
    for src in (ROOT / "core").glob("*.blood"):
        if "test" in src.name or src.name == "package.blood": continue
        text = re.sub(r"\bs\.android\b", "false", src.read_text())
        text = re.sub(r"\bs\.direct\b", "true" if direct else "false", text)
        (work / "core" / src.name).write_text(text)

def wasm(name, files):
    if "--only" in sys.argv and name not in sys.argv and not (name == "hosted" and "app" in sys.argv): return
    if "app" in files: specialize(name != "hosted")
    if name == "list":
        specialize(False)
        shutil.copy2(HERE / "list_core.in", work / "core/list_core.blood")
    dest = work / "web"
    for old in dest.glob("*.blood"):
        old.unlink()
    package = (HERE / "package.blood").read_text().replace("ffi: Ffi {", 'ffi: Ffi { common: Link { ld_flags: ["--allow-undefined"] }')
    (dest / "package.blood").write_text(package)
    for file in files:
        shutil.copy2(HERE / (file + (".in" if file == "list" else ".blood")), dest / (file+".blood"))
    cmd = [BLOOD, "build", "peek_web", "--target", "wasm32-unknown-unknown", "--emit", "cdylib",
           "--opt", "z", "--lto", "full"]
    target = (OUT if name in ("hosted","list") else SITE) / (name + ".wasm")
    run(*cmd, "-o", target, cwd=dest)
    (work / "core/list_core.blood").unlink(missing_ok=True)
    if "--profile" in sys.argv and name in ["app", "hosted", "desktop"]:
        named = OUT / (name+".named.wasm")
        run(*cmd, "--symbols", "-o", named, cwd=dest)
        run(sys.executable, HERE / "size.py", named, target)

live = ["desktop", "paint", "profile", "input", "commands"]
wasm("desktop", live)
ui = ["app","kit","qr"]
wasm("app", ui)
wasm("hosted", ui)
wasm("list", ["kit","list"])
if "--compare" in sys.argv:
    wasm("combined", live + ui)
wasm("tiles", ["tiles"])
CLIENT = ROOT.parent.parent / "client"
HOSTED = OUT / "hosted"
HOSTED.mkdir(exist_ok=True)
welcome = OUT / "welcome.html"
if not welcome.exists() or "--only" not in sys.argv or "welcome" in sys.argv:
    dest = work / "web"
    for old in dest.glob("*.blood"):
        old.unlink()
    specialize(False)
    package = (HERE / "package.blood").read_text().replace("    caps: []", '    entry: "peek_web.main"\n    caps: [.Stdio]')
    (dest / "package.blood").write_text(package)
    shutil.copy2(HERE / "kit.blood",dest)
    shutil.copy2(HERE / "render.in",dest / "render.blood")
    html = subprocess.check_output([*NICE,BLOOD,"run"],cwd=dest)
    assert b'Add a machine' in html
    welcome.write_bytes(html)
for file in (CLIENT / "public").iterdir():
    if file.is_file(): shutil.copy2(file,SITE)
# Compile just the v4 DOM kernel. Peek's only host extension is the binary
# broadcast channel. No motion, net, HMR or generic device bindings.
runtime = (WEB / "js/blood-core.js").read_text().replace("const BW_DEV = true","const BW_DEV = false")
runtime = runtime.replace("./blood-host.js","./bus.js")
runtime = runtime.replace('import("./blood-motion.js")',"Promise.reject()").replace('import("./blood-net.js")',"Promise.reject()")
(OUT / "runtime.js").write_text(runtime)
for name in ["app","bus"]:
    shutil.copy2(HERE / (name+".js"),OUT)
for name in ["app","desktop","tiles","audio"]:
    run("bun", "build", (OUT if name == "app" else HERE) / (name+".js"), "--minify", "--target=browser",
        "--external", "./app.js", "--external", "./desktop.js",
        "--external", "./blood-motion.js", "--external", "./blood-net.js", "--outfile", SITE / (name+".js"))
source = (CLIENT / "src/components/Icons.tsx").read_text()
sprite = '<svg width="0" height="0" style="position:absolute" aria-hidden="true">'+source[source.index('<symbol'):source.index('</svg>')]+'</svg>'
css = (CLIENT / "src/styles.css").read_text() + (CLIENT / "src/components/MachinePicker.css").read_text() + (HERE / "extras.css").read_text()
html = (HERE / "index.html").read_text().replace("<!--sprite-->",sprite).replace("</style>",css+"</style>")
(SITE/"qr.js").unlink(missing_ok=True)
for old in SITE.glob("blood-*.min.js"): old.unlink()
(SITE / "index.html").write_text(html.replace("<!--welcome-->",""))
(SITE / "plugin.html").write_text(html.replace("<!--welcome-->","").replace('data-mode="direct"','data-mode="plugin"').replace('<link rel="manifest" href="manifest.webmanifest">',''))
if "--compare" in sys.argv:
    (SITE / "combined.html").write_text(html.replace("<!--welcome-->","").replace("desktop.wasm", "combined.wasm"))
    wasm("early", ["profile", "early"])
    js = subprocess.check_output([*NICE, "bun", "build", "early.js", "--minify"], cwd=HERE).decode()
    inline = js.replace("BOOT_BYTES", base64.b64encode((SITE / "early.wasm").read_bytes()).decode())
    assert "</script" not in inline and len(inline) > 10000
    (SITE / "preview.html").write_text(html.replace("<!--welcome-->","").replace('<script type="module"' , '<script>' + inline + '</script><script type="module"'))
else:
    # A normal build after a benchmark must not serve stale variants.
    for file in ["combined.html", "combined.wasm", "preview.html", "early.wasm"]:
        (SITE / file).unlink(missing_ok=True)

# Keep the native static builder out of the wasm workspace. Use the
# same pinned checkout as the DOM runtime and the shipping source files.
manual = OUT / "manual"
manual.mkdir(exist_ok=True)
docs = manual / "site"
(docs / "input").mkdir(parents=True,exist_ok=True)
(manual / "workspace.blood").write_text('Workspace { toolchain: "0.0.30", members: ["web","web/build","web/runtime","site"] }')
for part in ["web","web/build","web/runtime","web/diff","web/internal"]:
    target = manual / part
    target.mkdir(exist_ok=True)
    for src in (WEB / "pkg" / part).glob("*.blood"):
        shutil.copy2(src,target)
(docs / "package.blood").write_text('''Package {
    name: "peek_site"
    src: "."
    entry: "peek_site.main"
    caps: [.Fs,.Stdio]
    test_caps: []
    deps: [Dep { name: "web.build", caps: [.Fs,.Stdio] }]
}''')
shutil.copy2(HERE/"site.in",docs/"site.blood")
for src in [*(CLIENT/"site/pages").glob("*"),*(CLIENT/"hosted").glob("*")]:
    if src.is_file() and src.name != "og.svg": shutil.copy2(src,docs/"input")
if "--only" not in sys.argv or "docs" in sys.argv or not (docs/"home-head").exists():
    run(BLOOD,"pkg","lock",cwd=manual)
    run(BLOOD,"run",cwd=docs)

# The hosted URL always points at the root, including under /screen/...
# Resolve leaves first so names cover the full dependency graph.
for path in (HOSTED / "assets").glob("*"):
    path.unlink()
(HOSTED / "assets").mkdir(exist_ok=True)
shutil.copytree(docs/"output",HOSTED,dirs_exist_ok=True)
for icon in (CLIENT / "public").glob("icon*"):
    shutil.copy2(icon,HOSTED)
manifest = json.loads((SITE / "manifest.webmanifest").read_text())
manifest["shortcuts"] = [dict(name=name,url="/?"+query,icons=manifest["shortcuts"][0]["icons"])
    for name,query in [("Favorite","favorite"),("Shortcut A","shortcut=a"),("Shortcut B","shortcut=b")]]
(HOSTED / "manifest.webmanifest").write_text(json.dumps(manifest))
names = {}
for file in ["tiles.wasm","tiles.js","audio.js","desktop.wasm","desktop.js","list.wasm","app.wasm","app.js"]:
    source = {"app.wasm":OUT/"hosted.wasm", "list.wasm":OUT/"list.wasm"}.get(file,SITE/file)
    body = source.read_bytes()
    if file.endswith(".js"):
        for before,after in names.items():
            body = body.replace(('"'+before+'"').encode(),('"'+after+'"').encode())
    stem,ext = file.split(".")
    name = stem+"-"+hashlib.sha256(body).hexdigest()[:8]+"."+ext
    names[file] = name
    (HOSTED/"assets"/name).write_bytes(body)
home = html.replace('data-mode="direct"','data-mode="hosted" class="home"')
home = home.replace("<title>peek</title>",(docs/"home-head").read_text())
home = home.replace('<link rel="preload" data-desktop href="desktop.wasm" as="fetch" crossorigin>', '')
home = home.replace('src="desktop.js"','src="/assets/'+names["app.js"]+'"').replace("<!--welcome-->",welcome.read_text())
home = home.replace('href="manifest.webmanifest"', 'href="/manifest.webmanifest"').replace('href="icon.svg"','href="/icon.svg"')
(HOSTED / "index.html").write_text(home)
for path in ["pair","plugins"]:
    (HOSTED/path).mkdir(exist_ok=True)
    (HOSTED/path/"index.html").write_text(home)
(HOSTED/"_redirects").write_text("/screen/* /index.html 200\n")
shell = {"/":"sha256-"+base64.b64encode(hashlib.sha256(home.encode()).digest()).decode()}
# Both assets are already needed on the first visit, before installation
# controls this tab. Keep the offline list usable after that single visit.
for part in ["app.js","app.wasm"]:
    path = "assets/"+names[part]
    shell["/"+path] = "sha256-"+base64.b64encode(hashlib.sha256((HOSTED/path).read_bytes()).digest()).decode()
scripts = ["/assets/"+name for name in names.values()]
worker = (CLIENT / "site/sw.js").read_text().replace("'%SHELL%'",json.dumps(shell)).replace("'%SCRIPTS%'",json.dumps(scripts))
worker = worker.replace("request.destination === 'style'", "request.destination === 'style' || request.destination === ''")
worker = worker.replace("(js|css)", "(js|css|wasm)").replace("javascript(?:;", "(?:javascript|wasm)(?:;")
(HOSTED / "sw.js").write_text(worker)

# The plugin host serves this directory at /p/<name>/. Its resources are
# relative to that path and it has no service worker or app manifest.
plugin = OUT / "plugin"
plugin.mkdir(exist_ok=True)
shutil.copy2(SITE / "plugin.html", plugin / "index.html")
for name in ["app.js","app.wasm","desktop.js","desktop.wasm","audio.js","icon.svg"]:
    shutil.copy2(SITE / name,plugin)
# Match the hosted site's Tailscale origins and immutable asset policy.
# All production scripts are external, including the entry point.
(HOSTED / "_headers").write_text("""/*
  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://*.ts.net:* wss://*.ts.net:*; frame-src https://*.ts.net:*; manifest-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  Permissions-Policy: camera=(self), microphone=(), geolocation=()
/assets/*
  Cache-Control: public, max-age=31536000, immutable
/
  Cache-Control: no-cache
/index.html
  Cache-Control: no-cache
/sw.js
  Cache-Control: no-cache
/manifest.webmanifest
  Cache-Control: no-cache
/docs/*
  Cache-Control: no-cache
/changelog/*
  Cache-Control: no-cache
""")
