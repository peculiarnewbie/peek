#!/usr/bin/env python3
"""Build the hosted client offline APK. Only --publish sends an already staged release."""
import argparse
import base64
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import xml.etree.ElementTree as ET
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from build import APP, OUT, TOOLS, assemble, run
from release_keys import CERTIFICATE, KEYS, REGISTRY, upload

PACKAGE = 'dev.peek.hosted'
SCOPE = PACKAGE + '/hosted/1'
VERSION = '0.2.0'
NUMBER = 2
APK = OUT / f'peek-hosted-{NUMBER}.apk'
MANIFEST = OUT / 'hosted.json'
HASHES = OUT / 'hosted.sha256.json'
KEY = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAERVvAD5yAcXemjTxlhMexlWpbFe7rjicKBfFaVAV8OEbJ1KlsZwQ3/aRD1tZ1DmVJZDDGFKcmcNneaIblke7abg=='
NS = '{http://schemas.android.com/apk/res/android}'


def hosted(work):
    client = APP.parent / 'client'
    dest = work / 'client'
    dest.mkdir()
    for directory in ('src', 'site', 'public', 'hosted'):
        shutil.copytree(client / directory, dest / directory)
    for name in ('package.json', 'tsconfig.json', 'cloudflare.config.ts', 'vite.config.ts'):
        shutil.copyfile(client / name, dest / name)
    (dest / 'node_modules').symlink_to(client / 'node_modules')
    subprocess.run(['node_modules/.bin/vite', 'build', '--mode', 'hosted'], cwd=dest,
                   env={**os.environ, 'PEEK_CHANNEL': 'stable'}, check=True)
    assets = dest / '.cloudflare/output/v0/workers/default/assets'
    for file in ['index.html', 'pair/index.html', 'plugins/index.html', 'docs/index.html',
                 'changelog/index.html', 'manifest.webmanifest', '_headers']:
        if not (assets / file).is_file():
            raise RuntimeError(f'Missing hosted route {file}')
    # The entire app is local and versioned together. There is no browser cache to populate.
    (assets / 'sw.js').unlink()
    shutil.rmtree(assets / ".vite", ignore_errors=True)  # server-side chunk manifest
    return assets


def headers(assets, fixture):
    first = (assets / '_headers').read_text().split('/assets/*', 1)[0]
    values = dict(line.strip().split(': ', 1) for line in first.splitlines() if line.startswith('  '))
    csp = values['Content-Security-Policy']
    if "worker-src 'self'" not in csp or 'https://*.ts.net:*' not in csp or 'wss://*.ts.net:*' not in csp:
        raise RuntimeError('Review the new hosted policy before releasing')
    csp = csp.replace("worker-src 'self'", "worker-src 'none'")
    if fixture:
        csp = csp.replace('*.ts.net:*', 'peek.localhost:19322')
    values['Content-Security-Policy'] = csp
    values['Cache-Control'] = 'no-store'
    return ',\n        '.join(json.dumps(k) + ', ' + json.dumps(v) for k, v in values.items())


def stage(work, fixture=False, *, number=NUMBER, version=VERSION, feed=REGISTRY, key=KEY):
    assets = hosted(work)
    package = PACKAGE + '.test' if fixture else PACKAGE
    res = work / 'res'
    shutil.copytree(HERE / 'res', res)
    (res / 'drawable-nodpi').mkdir()
    shutil.copyfile(assets / 'icon-192.png', res / 'drawable-nodpi/peek.png')
    xml = ET.parse(HERE / 'AndroidManifest.xml')
    ET.register_namespace('android', NS[1:-1])
    root = xml.getroot()
    root.set('package', package)
    root.set(NS + 'versionCode', str(number))
    root.set(NS + 'versionName', version)
    test = 'false'
    output = APK
    signing = ['--ks', KEYS / 'android.p12', '--ks-key-alias', 'peek', '--ks-pass', 'file:' + str(KEYS / 'password')]
    if fixture:
        output = OUT / 'hosted-test.apk'
        signing = None
        app = root.find('application')
        app.set(NS + 'label', 'Peek Test')
        app.set(NS + 'networkSecurityConfig', '@xml/test_hosts')
        activity = app.find('activity')
        for f in activity.findall('intent-filter'):
            if NS + 'autoVerify' in f.attrib:
                activity.remove(f)
        shortcuts = res / 'xml/shortcuts.xml'
        shortcuts.write_text(shortcuts.read_text().replace('targetPackage="dev.peek.hosted"', f'targetPackage="{package}"'))
        (res / 'raw').mkdir()
        shutil.copyfile(APP.parent / 'experiments/solid-one/.one/control/host.crt', res / 'raw/host.crt')
        (res / 'xml/test_hosts.xml').write_text('''<network-security-config><domain-config>
            <domain>peek.localhost</domain><trust-anchors><certificates src="@raw/host"/></trust-anchors>
            </domain-config></network-security-config>''')
        test = '"peek.localhost".equals(uri.getHost()) && uri.getPort() == 19322'
    elif (number, version, feed, key) != (NUMBER, VERSION, REGISTRY, KEY):
        raise RuntimeError('Release parameters cannot be overridden')
    xml.write(work / 'AndroidManifest.xml', encoding='utf-8')
    config = work / 'Build.java'
    config.write_text(f'''package dev.peek.hosted;
final class Build {{
    static final String FEED = "{feed}", KEY = "{key}", CERT = "{CERTIFICATE}", SCOPE = "{SCOPE}";
    static boolean testHost(java.net.URI uri) {{ return {test}; }}
    static final java.util.Map<String, String> HEADERS = java.util.Map.of(
        {headers(assets, fixture)});
}}
''')
    run('javac', '--release', '17', '-d', work, config, HERE / 'src/Routes.java', HERE / 'RoutesTest.java')
    run('java', '-ea', '-cp', work, 'dev.peek.hosted.RoutesTest')
    assemble(work, manifest=work / 'AndroidManifest.xml', signing=signing, output=output,
             sources=[config, *sorted((HERE / 'src').glob('*.java'))], assets=assets)
    hashes = {'assets/' + p.relative_to(assets).as_posix(): sha256(p.read_bytes()).hexdigest()
              for p in assets.rglob('*') if p.is_file()}
    with ZipFile(output) as archive:
        verify_assets(archive, hashes)
    if not fixture:
        HASHES.write_text(json.dumps(hashes, sort_keys=True, indent=2))


def verify_assets(archive, hashes):
    found = {name: sha256(archive.read(name)).hexdigest() for name in archive.namelist() if name.startswith('assets/')}
    if found != hashes or 'assets/sw.js' in found or 'assets/index.html' not in found:
        raise ValueError(f'Hosted asset graph is incomplete or changed {set(found.items()) ^ set(hashes.items())}')
    print(f'Verified {len(found)} packaged hosted files against the Vite build')


def verify_apk():
    cert = subprocess.check_output([TOOLS / 'apksigner', 'verify', '--print-certs', APK], text=True)
    if set(re.findall(r'certificate SHA-256 digest: ([a-f0-9]+)', cert)) != {CERTIFICATE}:
        raise ValueError('Unexpected APK signing identity')
    info = subprocess.check_output([TOOLS / 'aapt2', 'dump', 'badging', APK], text=True)
    xml = subprocess.check_output([TOOLS / 'aapt2', 'dump', 'xmltree', APK, '--file', 'AndroidManifest.xml'], text=True)
    if (f"package: name='{PACKAGE}' versionCode='{NUMBER}' versionName='{VERSION}'" not in info
            or f"launchable-activity: name='{PACKAGE}.MainActivity'" not in info
            or 'application-debuggable' in info or 'networkSecurityConfig' in xml
            or not re.search('usesCleartextTraffic.*=false', xml)):
        raise ValueError('Unexpected package, version, launcher or network security')
    with ZipFile(APK) as archive:
        verify_assets(archive, json.loads(HASHES.read_text()))
        for name in archive.namelist():
            if name.endswith(('.crt', '.key', '.pem', '.p12', '.jks')) or 'test_hosts' in name:
                raise ValueError('Unexpected key or trust anchor')
            if name.endswith('.dex'):
                dex = archive.read(name)
                if any(x in dex for x in [b'peek.localhost', b'19322', b'addJavascriptInterface', b'onReceivedSslError']):
                    raise ValueError('Unexpected development or WebView API in production')
                if KEY.encode() not in dex or REGISTRY.encode() not in dex:
                    raise ValueError('Unrecognized update key or feed')
    data = APK.read_bytes()
    return dict(scope=SCOPE, name=VERSION, certificate=CERTIFICATE,
                apk=dict(version=NUMBER, size=len(data), sha256=sha256(data).hexdigest()))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--fixture', action='store_true', help='Isolated USB test client, development signature')
    mode.add_argument('--publish', action='store_true', help='Upload the staged, verified release, without rebuilding')
    args = parser.parse_args()
    OUT.mkdir(exist_ok=True)
    if not args.publish:
        with TemporaryDirectory() as tmp:
            stage(Path(tmp), fixture=args.fixture)
        if args.fixture:
            sys.exit(0)
    body = json.dumps(verify_apk(), separators=(',', ':'), sort_keys=True)
    if args.publish:
        if json.loads(MANIFEST.read_text())['body'] != body:
            raise ValueError('The staged APK and manifest differ')
        upload('publish-hosted', MANIFEST, APK)
    else:
        public = subprocess.check_output(['openssl', 'pkey', '-in', KEYS / 'manifest.pem', '-pubout', '-outform', 'DER'])
        if base64.b64encode(public).decode() != KEY:
            raise ValueError('Incorrect release key')
        signature = subprocess.check_output(['openssl', 'dgst', '-sha256', '-sign', KEYS / 'manifest.pem'], input=body.encode())
        MANIFEST.write_text(json.dumps(dict(body=body, signature=base64.b64encode(signature).decode())))
        print(body)
