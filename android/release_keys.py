"""Signing identities and the authenticated upload shared by the Android channels."""
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess

REGISTRY = 'https://peek.peculiarnewbie.com/android/'
KEYS = Path.home() / '.config/peek-android'
CREDENTIALS = Path.home() / '.config/peek-android-preview/worker.json'
CERTIFICATE = 'fc89805e98dfdbfc77db09616a3868b48aee646cc3488f3cf052cd16b7c6dfa8'


def authorization():
    token = json.loads(CREDENTIALS.read_text())['PUBLISH_TOKEN']
    if not re.fullmatch('[0-9a-f]{64}', token):
        raise ValueError('Invalid publishing credential')
    return f'header = "Authorization: Bearer {token}"\n'.encode()  # For --config -, so not in the process list.


def put(path, file):
    """Send one file as it is. The registry stores it only if the checksum holds."""
    checksum = sha256(file.read_bytes()).hexdigest()
    subprocess.run(['curl', '--disable', '--silent', '--show-error', '--fail-with-body', '--proto', '=https',
                    '--max-time', '1200', '--config', '-', '--header', f'X-Sha256: {checksum}',
                    '--upload-file', file, REGISTRY + path], input=authorization(), check=True)
    print(f'  {path}')


def upload(endpoint, manifest, apk):
    subprocess.run(['curl', '--disable', '--silent', '--show-error', '--fail-with-body', '--proto', '=https',
                    '--max-time', '120', '--config', '-', '--request', 'PUT', REGISTRY + endpoint,
                    '--form', f'manifest=<{manifest}', '--form', f'apk=@{apk}'],
                   input=authorization(), check=True)
    print(f'\nPublished {REGISTRY}')
