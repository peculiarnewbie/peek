"""Verify the output of the Tier 0 site build against the original page sources."""
from pathlib import Path
import re

root = Path(__file__).resolve().parents[1]
site = root / ".out/hosted"
client = root.parents[1] / "client"
for name in ["docs", "changelog"]:
    doc = (site / name / "index.html").read_text()
    assert (client / f"site/pages/{name}.html").read_text() in doc
    assert f'<link rel="canonical" href="https://peek.peculiarnewbie.com/{name}/">' in doc
    assert '<meta property="og:description"' in doc and '<meta name="twitter:card"' in doc
    assert "<script" not in doc and ".wasm" not in doc
    css = re.search(r'<link rel="stylesheet" href="/([^"]+\.css)">',doc)[1]
    assert (site/css).read_bytes() == (client/f"site/pages/{name}.css").read_bytes()
for name in ["llms.txt","robots.txt","sitemap.xml","og.png"]:
    assert (site/name).read_bytes() == (client/"hosted"/name).read_bytes()
print("Both static pages, styles, metadata and public files match")
