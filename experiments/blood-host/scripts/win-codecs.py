"""Build the static x64 VP8 and Opus encoder libraries with the same clang as Blood. No installs."""
import concurrent.futures
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import urllib.request

DEST = Path(__file__).resolve().parents[1] / 'vendor'
BASH = Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'Git/bin/bash.exe'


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
        if source.suffix == '.asm':
            cmd = [Path('nasm-2.16.03/nasm.exe').absolute(), '-f', 'win64']
        else:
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
    vpx = Path('libvpx-1.16.0')
    fetch('https://codeload.github.com/webmproject/libvpx/tar.gz/refs/tags/v1.16.0',
          '7a479a3c66b9f5d5542a4c6a1b7d3768a983b1e5c14c60a9396edc9b649e015c')
    fetch('https://www.nasm.us/pub/nasm/releasebuilds/2.16.03/win64/nasm-2.16.03-win64.zip',
          '3ee4782247bcb874378d02f7eab4e294a84d3d15f3f6ee2de2f47a46aa7226e6',
          'nasm-2.16.03/nasm.exe')
    fetch('https://repo.msys2.org/msys/x86_64/make-4.4.1-3-x86_64.pkg.tar.zst',
          'af0bdba17f06fe037f0194069adaa31a8fe45f1a11381501896aea1fae37bd5d',
          'usr/bin/make.exe')
    # Generate upstream's source list and runtime CPU dispatch headers only.
    subprocess.run([BASH, '-ec', """
        ./configure --target=x86_64-win64-vs17 --as=nasm --enable-realtime-only \
            --disable-vp9 --disable-vp8-decoder --disable-postproc --disable-libyuv \
            --disable-webm-io --disable-docs --disable-tools --disable-examples --disable-unit-tests
        ../usr/bin/make.exe target=libs libvpx_srcs.txt vp8_rtcd.h vpx_scale_rtcd.h \
            vpx_dsp_rtcd.h vpx_version.h vpx_config.asm
    """], cwd=vpx, check=True)
    files = (vpx / 'libvpx_srcs.txt').read_text().splitlines()
    build('vpx', vpx, [vpx / f for f in files if f.endswith(('.c', '.asm'))
                       and not f.endswith('x86_abi_support.asm')], 'vpx')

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

    notices = [vpx / 'LICENSE', vpx / 'PATENTS', opus / 'COPYING']
    text = '\n'.join(f'{f}\n{f.read_text(encoding="utf-8")}' for f in notices)
    asm = vpx / 'third_party/x86inc/x86inc.asm'
    text += f'\n{asm}\n' + asm.read_text(encoding='utf-8').split('\n\n', 1)[0] + '\n'
    (DEST / 'CODECS.txt').write_text(text, encoding='utf-8')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        previous = Path.cwd()
        try:
            os.chdir(tmp)
            prepare()
        finally:
            os.chdir(previous)
