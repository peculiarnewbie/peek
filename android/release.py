#!/usr/bin/env python3
"""Stage a release APK or publish the exact bytes previously staged."""
import argparse
import base64
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import xml.etree.ElementTree as ET
from zipfile import ZipFile

from build import APP, OUT, TOOLS, build
from release_keys import CERTIFICATE, KEYS, upload

PACKAGE = 'dev.peek.mobile'
VERSION = '0.1.0'
NUMBER = 1
APK = OUT / f'peek-android-{NUMBER}.apk'
MANIFEST = OUT / 'native.json'


def stage(work):
    xml = ET.parse(APP / 'AndroidManifest.xml')
    ns = 'http://schemas.android.com/apk/res/android'
    ET.register_namespace('android', ns)
    root = xml.getroot()
    root.find('application/activity').set(f'{{{ns}}}name', root.get('package') + '.MainActivity')
    root.set('package', PACKAGE)
    root.set(f'{{{ns}}}versionCode', str(NUMBER))
    root.set(f'{{{ns}}}versionName', VERSION)
    root.find('application').set(f'{{{ns}}}label', 'Peek')
    xml.write(work / 'AndroidManifest.xml', encoding='utf-8')
    build(work, manifest=work / 'AndroidManifest.xml', output=APK,
          signing=['--ks', KEYS / 'android.p12', '--ks-key-alias', 'peek',
                   '--ks-pass', 'file:' + str(KEYS / 'password')])


def verify_apk():
    cert = subprocess.check_output([TOOLS / 'apksigner', 'verify', '--print-certs', APK], text=True)
    if set(re.findall(r'certificate SHA-256 digest: ([a-f0-9]+)', cert)) != {CERTIFICATE}:
        raise ValueError('Unexpected APK signing identity')
    info = subprocess.check_output([TOOLS / 'aapt2', 'dump', 'badging', APK], text=True)
    if (f"package: name='{PACKAGE}' versionCode='{NUMBER}' versionName='{VERSION}'" not in info
            or "launchable-activity: name='dev.peek.android.MainActivity'" not in info
            or 'application-debuggable' in info):
        raise ValueError('Unexpected package, version or launcher')
    with ZipFile(APK) as archive:
        if any(n.endswith(('.html', '.js')) or n.endswith('.dex') and b'Landroid/webkit/WebView;' in archive.read(n)
               for n in archive.namelist()):
            raise ValueError('Unexpected browser viewer in release APK')
    data = APK.read_bytes()
    return dict(scope=PACKAGE + '/native/1', name=VERSION, certificate=CERTIFICATE,
                apk=dict(version=NUMBER, size=len(data), sha256=sha256(data).hexdigest()))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--publish', action='store_true', help='Upload the already staged, verified APK')
    args = parser.parse_args()
    OUT.mkdir(exist_ok=True)
    with TemporaryDirectory() as tmp:
        work = Path(tmp)
        if not args.publish:
            stage(work)
        body = json.dumps(verify_apk(), separators=(',', ':'), sort_keys=True)
        if args.publish:
            if json.loads(MANIFEST.read_text())['body'] != body:
                raise ValueError('The staged APK and manifest differ')
            upload('publish-native', MANIFEST, APK)
        else:
            signature = subprocess.check_output(['openssl', 'dgst', '-sha256', '-sign', KEYS / 'manifest.pem'],
                                                input=body.encode())
            MANIFEST.write_text(json.dumps(dict(body=body, signature=base64.b64encode(signature).decode())))
            print(body)
