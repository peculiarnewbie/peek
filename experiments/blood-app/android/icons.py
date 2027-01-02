"""Compile the client's own stroke icons into a small PNG sprite at build time."""
from base64 import b64encode
from pathlib import Path
import re
import subprocess


def generate(package: Path, source: Path):
    symbols = re.findall(r'<symbol id="i-([a-z]+)" [^>]*>(.*?)</symbol>', source.read_text())
    if len(symbols) != 33:
        raise ValueError("Check the mapping against peek_core.Icon")
    body = ''.join(f'<g transform="translate(0,{24*i})">{svg}</g>' for i, (_, svg) in enumerate(symbols))
    sprite = f"""<svg xmlns="http://www.w3.org/2000/svg" width="48" height="{48*len(symbols)}"
      viewBox="0 0 24 {24*len(symbols)}" stroke="#c3c2b7" stroke-width="1.75" stroke-linecap="round"
      stroke-linejoin="round" fill="none">{body}</svg>"""
    png = subprocess.check_output(["rsvg-convert"], input=sprite.encode())
    mapping = ", ".join(f".{name.capitalize()} => {i}" for i,(name,_) in enumerate(symbols))
    (package / "icons.blood").write_text(f"""namespace peek_phone
const SPRITE: str = "{b64encode(png).decode()}"
priv fn slot(icon:peek_core.Icon) -> u64 {{
    match icon {{ {mapping}, .None => 33 }}
}}
""")
