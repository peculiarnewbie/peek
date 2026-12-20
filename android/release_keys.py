"""Signing identities and the authenticated upload shared by the Android channels."""
import json
from pathlib import Path
import re
import subprocess

REGISTRY = 'https://peek.peculiarnewbie.com/android/'
KEYS = Path.home() / '.config/peek-android'
CREDENTIALS = Path.home() / '.config/peek-android-preview/worker.json'
CERTIFICATE = 'fc89805e98dfdbfc77db09616a3868b48aee646cc3488f3cf052cd16b7c6dfa8'


def upload(endpoint, manifest, apk):
    token = json.loads(CREDENTIALS.read_text())['PUBLISH_TOKEN']
    if not re.fullmatch('[0-9a-f]{64}', token):
        raise ValueError('Invalid publishing credential')
    subprocess.run(['curl', '--disable', '--silent', '--show-error', '--fail-with-body', '--proto', '=https',
                    '--max-time', '120', '--config', '-', '--request', 'PUT', REGISTRY + endpoint,
                    '--form', f'manifest=<{manifest}', '--form', f'apk=@{apk}'],
                   input=f'header = "Authorization: Bearer {token}"\n'.encode(), check=True)
    print(f'\nPublished {REGISTRY}')
