"""Build the static x64 Opus audio encoder library with the same clang as Blood. No installs."""
import concurrent.futures
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import urllib.request

DEST = Path(__file__).resolve().parents[1] / 'vendor'


def fetch(url, digest, *members):
    archive = Path(url.split('/')[-1])
    print('Fetching', url, flush=True)
    urllib.request.urlretrieve(url, archive)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
        raise ValueError(f'Bad SHA-256 for {url}')
    subprocess.run(['tar.exe', '-xf', archive, *members], check=True)


def parse_mk(path, *names):
    want = set(names)
    sources, active = [], False
    for raw in path.read_text(encoding='utf-8').splitlines():
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        if '=' in line and not active:
            var, rest = line.split('=', 1)
            active = var.strip() in want
            line = rest.strip()
        if not active:
            continue
        cont = line.endswith('\\')
        for tok in line.rstrip('\\').split():
            if tok.endswith('.c'):
                sources.append(tok)
        if not cont:
            active = False
    return sources


def build(name, root, sources, headers, extra_flags=()):
    print('Building', name, flush=True)
    out = DEST / 'include' / name
    out.mkdir(parents=True, exist_ok=True)
    for header in (root / headers).glob('*.h'):
        shutil.copy(header, out)
    objects = Path(name).absolute()
    objects.mkdir()

    def compile_one(source):
        obj = objects / (str(source.relative_to(root)).replace('\\', '_') + '.obj')
        cmd = ['clang', '-O3', '-c', '-I.', '-ffunction-sections',
               '-fdata-sections', '-D_CRT_SECURE_NO_WARNINGS', *extra_flags]
        for suffix, flag in [('_avx2', '-mavx2'), ('_sse4', '-msse4.1'), ('_ssse3', '-mssse3')]:
            if suffix in source.stem:
                cmd.append(flag)
        subprocess.run([*cmd, source.relative_to(root), '-o', obj], cwd=root, check=True)

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(compile_one, sources))
    lib = DEST / 'lib' / f'peek_{name}.lib'
    lib.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(['llvm-lib', f'/out:{lib}', *objects.glob('*.obj')], check=True)


def prepare():
    opus = Path('opus-1.5.2')
    fetch('https://downloads.xiph.org/releases/opus/opus-1.5.2.tar.gz',
          '65c1d2f78b9f2fb20082c38cbe47c951ad5839345876e46941612ee87f9a7ce1')
    opus_files = (
        parse_mk(opus / 'opus_sources.mk', 'OPUS_SOURCES', 'OPUS_SOURCES_FLOAT')
        + parse_mk(opus / 'celt_sources.mk', 'CELT_SOURCES')
        + parse_mk(opus / 'silk_sources.mk', 'SILK_SOURCES', 'SILK_SOURCES_FLOAT')
    )
    opus_flags = [
        '-DOPUS_BUILD', '-DUSE_ALLOCA', '-DFLOATING_POINT',
        '-Iinclude', '-Icelt', '-Isilk', '-Isilk/float',
    ]
    build('opus', opus, [opus / f for f in opus_files], 'include', extra_flags=opus_flags)

    text = f'opus-1.5.2/COPYING\n{(opus / "COPYING").read_text(encoding="utf-8")}'
    (DEST / 'CODECS.txt').write_text(text, encoding='utf-8')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        previous = Path.cwd()
        try:
            os.chdir(tmp)
            prepare()
        finally:
            os.chdir(previous)
