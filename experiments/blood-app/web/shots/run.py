"""Render the same synthetic records with the shipping and Blood kits."""
import os, re, shutil, subprocess
from pathlib import Path

here = Path(__file__).resolve().parent
root = here.parents[1]
client = root.parents[1]/"client"
deps = Path(os.environ.get("PEEK_BUILD_ROOT",client.parent))/"client/node_modules"
work = root/".out/shots"
web = work/"web"
shipping = work/"shipping"
for dest in (web,shipping,work/"screenshots"):
    dest.mkdir(exist_ok=True,parents=True)
for name in ("core","stream"):
    shutil.copytree(root/name,work/name,dirs_exist_ok=True,ignore=shutil.ignore_patterns(".*"))
shutil.copy2(root/"package.lock",work)
(work/"workspace.blood").write_text('Workspace { toolchain:"0.0.28", members:["core","stream","web"] }')
package = (here.parent/"package.blood").read_text().replace("    caps: []",'    entry: "peek_web.main"\n    caps: [.Stdio]')
(web/"package.blood").write_text(package)
shutil.copy2(here.parent/"kit.blood",web)
pages = "welcome machines plugins stream keyboard general toolbar machines-settings plugins-settings desktop live sleep blocked dock keys stats pair scanner provider picker approve".split()
fixture = (here.parent/"fixtures_tests.blood").read_text()
fixture = fixture[:fixture.index("priv fn configuration")] + fixture[fixture.index("pub fn html"):fixture.index('test "hosted screens')]
fixture += '''
pub fn main() -> u8 needs { std.sys.Stdio } {
    for page in [''' + ','.join('"'+name+'"' for name in pages) + '''] {
        let _ = try std.sys.Stdio.write_out("<!--START $page-->${html(page)}")
    }
    0
}
'''
(web/"fixture.blood").write_text(fixture)
os.environ["BLOOD_JOBS"]="1"
output=subprocess.check_output(["nice","blood","run"],cwd=web).decode()
for name in ("build.mjs","render.tsx","index.html"):
    shutil.copy2(here/name,shipping)
for name in ("src","boot-script.ts"):
    src=client/name
    if src.is_dir(): shutil.copytree(src,shipping/name,dirs_exist_ok=True)
    else: shutil.copy2(src,shipping)
if not (shipping/"node_modules").exists(): (shipping/"node_modules").symlink_to(deps.resolve(),target_is_directory=True)
subprocess.run(["nice","bun","build.mjs"],cwd=shipping,check=True)
template=(root/".out/site/index.html").read_text().split('<body')[0]
template=re.sub(r'<link [^>]*>', '',template)
source=(shipping/"src/components/Icons.tsx").read_text()
sprite='<svg width="0" height="0" style="position:absolute">'+source[source.index('<symbol'):source.index('</svg>')]+'</svg>'
for page,html in re.findall(r'<!--START ([\w-]+)-->(.*?)(?=<!--START|\Z)',output,re.S):
    (work/(page+'.html')).write_text(template+'<body><div id="root">'+sprite+html+'</div></body></html>')
subprocess.run(["nice","bun",here/"capture.ts",*pages],cwd=work,check=True)
for a in sorted((work/'screenshots').glob('shipping-*.png')):
    b=a.with_name(a.name.replace('shipping-','blood-'))
    pixels=subprocess.check_output(['nice','magick',a,b,'-compose','difference','-composite','-separate','-evaluate-sequence','max','-threshold','0','-format','%[fx:mean*w*h]','info:']).decode().strip()
    print(b.name,pixels,flush=True)
