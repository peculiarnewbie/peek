#!/usr/bin/env python3
"""Build and locally sign the Android client. Does not publish or install anything."""
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZipFile

APP = Path(__file__).resolve().parent
OUT = APP / '.local'
SDK = Path(os.environ.get('ANDROID_HOME') or os.environ.get('ANDROID_SDK_ROOT') or Path.home() / 'Android/Sdk')
TOOLS = SDK / 'build-tools' / os.environ.get('BUILD_TOOLS', '37.0.0')
PLATFORM = SDK / 'platforms' / os.environ.get('ANDROID_PLATFORM', 'android-37.0') / 'android.jar'
LIBS = {
    'com/squareup/okhttp3/okhttp/4.12.0/okhttp-4.12.0': 'b1050081b14bb7a3a7e55a4d3ef01b5dcfabc453b4573a4fc019767191d5f4e0',
    'com/squareup/okio/okio-jvm/3.6.0/okio-jvm-3.6.0': '67543f0736fc422ae927ed0e504b98bc5e269fda0d3500579337cb713da28412',
    'org/jetbrains/kotlin/kotlin-stdlib/1.9.10/kotlin-stdlib-1.9.10': '55e989c512b80907799f854309f3bc7782c5b3d13932442d0379d5c472711504',
}


def library(path, digest):
    jar = OUT / (Path(path).name + '.jar')
    if not jar.exists():
        with urlopen('https://repo.maven.apache.org/maven2/' + path + '.jar', timeout=40) as response:
            jar.write_bytes(response.read())
    if sha256(jar.read_bytes()).hexdigest() != digest:
        raise RuntimeError(f'Checksum mismatch for {jar.name}')
    return jar


def protocol(work):
    data = json.loads(subprocess.check_output([
        'bun', '-e', 'import * as wire from "./screen-protocol.ts"; console.log(JSON.stringify(wire))',
    ], cwd=APP.parent / 'client/src'))
    presets = data.pop('STREAM_PRESETS')
    if data['PROTOCOL'] != 4:
        raise RuntimeError('Review the native decoder before accepting a new wire format')
    path = work / 'Wire.java'
    lines = ['package dev.peek.android;', 'final class Wire {']
    for name, val in data.items():
        lines.append(f'    static final int {name} = {val};')
    for name, key, kind in [('NAMES', None, 'String'), ('QUALITY', 'quality', 'String'),
                            ('FPS', 'fps', 'int'), ('SOFT', 'soft', 'boolean'), ('SCALE', 'scale', 'int')]:
        vals = [p['values'][key] if key else p['name'] for p in presets]
        values = ', '.join(json.dumps(0 if v == 'auto' else v) for v in vals)
        lines.append(f'    static final {kind}[] {name} = {{ {values} }};')
    path.write_text('\n'.join(lines) + '\n}\n')
    return path


def run(*args):
    subprocess.run(args, check=True)


def build(work, *, manifest=APP / 'AndroidManifest.xml', signing=None, output=OUT / 'peek.apk'):
    libs = [library(path, digest) for path, digest in LIBS.items()]
    res = work / 'res'
    shutil.copytree(APP / 'res', res)
    (res / 'drawable-nodpi').mkdir()
    shutil.copyfile(APP.parent / 'client/public/icon-192.png', res / 'drawable-nodpi/peek.png')
    assemble(work, manifest=manifest, signing=signing, output=output,
             sources=[protocol(work), *sorted((APP / 'src').glob('*.java'))], libs=libs)


def assemble(work, *, manifest, signing, output, sources, libs=(), assets=None):
    """Package and verify with the SDK tools. No shared source or resources between clients."""
    res = work / 'res'
    keystore = OUT / 'android.jks'
    if signing is None and not keystore.exists():
        run('keytool', '-genkeypair', '-keystore', keystore, '-storepass', 'android', '-keypass', 'android',
            '-alias', 'peek', '-keyalg', 'RSA', '-validity', '3650', '-dname', 'CN=Local Peek Android')
    base = work / 'base.apk'
    run(TOOLS / 'aapt2', 'compile', '--dir', res, '-o', work / 'res.zip')
    run(TOOLS / 'aapt2', 'link', '--manifest', manifest, '-I', PLATFORM,
        '-o', base, *(['-A', assets] if assets else []), work / 'res.zip')
    classes = work / 'classes'
    classes.mkdir()
    run('javac', '--release', '17', '-proc:none', '-cp', os.pathsep.join(map(str, [PLATFORM, *libs])),
        '-d', classes, *sources)
    run(TOOLS / 'd8', '--release', '--min-api', '33', '--lib', PLATFORM, '--output', work,
        *classes.rglob('*.class'), *libs)
    with ZipFile(base, 'a') as archive:
        for dex in work.glob('classes*.dex'):
            archive.write(dex, dex.name)
    run(TOOLS / 'zipalign', '-f', '4', base, work / 'aligned.apk')
    apk = work / 'peek.apk'
    if signing is None:
        signing = ['--ks', keystore, '--ks-pass', 'pass:android']
    run(TOOLS / 'apksigner', 'sign', '--v4-signing-enabled', 'false', *signing,
        '--out', apk, work / 'aligned.apk')
    run(TOOLS / 'apksigner', 'verify', apk)
    shutil.copyfile(apk, output)
    print(output)


if __name__ == '__main__':
    OUT.mkdir(exist_ok=True)
    with TemporaryDirectory() as tmp:
        build(Path(tmp))
