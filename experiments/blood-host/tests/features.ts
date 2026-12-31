// End-to-end tests for:
//   1. IPv6 listener (--bind ::1) and Brotli static asset compression
//   2. Cross-machine browser-mediated operations (/api/operations/{name} + /file)
//   3. Plugin fetching (CLI add/update/remote-install + browser inspect/install)
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { here, rig, root, sleep, until } from './rig';

const bin = join(here, '../peek-blood');
const clientDir = join(root, 'client/dist');
const blood = [bin, '--client', clientDir];

let bad = 0;
const check = (what: string, ok: boolean, detail: unknown = '') => {
  if (!ok) { bad++; console.log(`  FAIL  ${what}  ${detail ? JSON.stringify(detail) : ''}`); }
  else console.log(`  ok    ${what}`);
};

const runCli = async (args: string[], env: Record<string, string>) => {
  const p = Bun.spawn([bin, ...args], { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};

// Tiny Python provider announcing a cross-machine remote contract (echo + file upload).
const REMOTE_PROVIDER = `#!/usr/bin/env python3
import hashlib, json, os, struct, sys

def send(kind, ch, payload):
    data = payload.encode('utf-8') if isinstance(payload, str) else payload
    sys.stdout.buffer.write(struct.pack('<IBQ', len(data), kind, ch) + data)
    sys.stdout.buffer.flush()

send(7, 0, json.dumps({
    "places": ["card"],
    "page": "page",
    "remote": {
        "contract": "peek.test/v1",
        "operations": {
            "echo": {"label":"Echo", "effect": "read"},
            "upload": {"label":"Upload", "effect": "write", "file": True}
        }
    }
}))

stdin = sys.stdin.buffer
while True:
    hdr = stdin.read(13)
    if len(hdr) < 13:
        break
    length, kind, ch = struct.unpack('<IBQ', hdr)
    body = stdin.read(length)
    if kind == 3:
        msg = json.loads(body.decode('utf-8'))
        if msg.get("t") == "operation":
            if msg.get("name") == "echo":
                send(3, ch, json.dumps({"t": "result", "value": {"got": msg.get("args"), "contract": msg.get("contract")}}))
            elif msg.get("name") == "upload":
                f = msg.get("file", {})
                with open(f["path"], "rb") as fp:
                    raw = fp.read()
                send(3, ch, json.dumps({"t": "result", "value": {
                    "name": f["name"], "size": f["size"], "read_len": len(raw),
                    "sha256": hashlib.sha256(raw).hexdigest(), "path": f["path"]
                }}))
`;

console.log('1) IPv6 (--bind ::1) + Brotli static compression');
{
  const dir = mkdtempSync(join(tmpdir(), 'peek-feat-v6-'));
  const proc = Bun.spawn([bin, '--view-only', '--no-clipboard', '--bind', '::1', '--port', '9373', '--client', clientDir], {
    env: { ...process.env, PEEK_CONFIG_DIR: dir, WAYLAND_DISPLAY: '/nonexistent' },
    stdout: 'ignore', stderr: 'ignore',
  });
  try {
    await until('ipv6 ready', async () => (await fetch('http://[::1]:9373/.well-known/peek')).ok);
    const brRes = Bun.spawnSync(['curl', '-g', '-s', '-D', '-', '-o', join(dir, 'index.br'), '-H', 'Accept-Encoding: gzip, br', 'http://[::1]:9373/']).stdout.toString();
    const gzRes = Bun.spawnSync(['curl', '-g', '-s', '-D', '-', '-o', join(dir, 'index.gz'), '-H', 'Accept-Encoding: gzip', 'http://[::1]:9373/']).stdout.toString();
    const brBuf = readFileSync(join(dir, 'index.br'));
    const gzBuf = readFileSync(join(dir, 'index.gz'));
    const plain = brotliDecompressSync(brBuf).toString('utf8');
    check('IPv6 listener serves Content-Encoding: br when accepted', brRes.includes('Content-Encoding: br') && brBuf.length < gzBuf.length, { br: brBuf.length, gz: gzBuf.length });
    check('IPv6 listener falls back to gzip without br', gzRes.includes('Content-Encoding: gzip'));
    check('Brotli payload decompresses cleanly to index.html', plain.toLowerCase().startsWith('<!doctype'));
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('2) Cross-machine operations (/api/operations/{name} and /file)');
{
  const srcDir = mkdtempSync(join(tmpdir(), 'peek-feat-op-'));
  const pluginDir = join(srcDir, 'optest');
  mkdirSync(join(pluginDir, 'page'), { recursive: true });
  writeFileSync(join(pluginDir, 'page/index.html'), '<h1>optest</h1>');
  writeFileSync(join(pluginDir, 'run.py'), REMOTE_PROVIDER);
  chmodSync(join(pluginDir, 'run.py'), 0o755);
  writeFileSync(join(pluginDir, 'peek-plugin.json'), JSON.stringify({
    name: 'optest', version: '1.0.0', description: 'op test', run: ['./run.py'],
  }));

  const WEB = 'https://hosted.example';
  const r = await rig(9374, [...blood, '--no-clipboard', '--web', WEB]);
  try {
    // Link optest plugin and reload running host.
    const cfgDir = r.env.PEEK_CONFIG_DIR;
    const linkRes = await runCli(['--port', String(r.port), 'plugin', 'link', pluginDir], { PEEK_CONFIG_DIR: cfgDir });
    check('plugin link succeeds', linkRes.code === 0, linkRes);
    await until('optest announced', async () => {
      const well: any = await (await fetch(`${r.base}/.well-known/peek`)).json();
      return well.providers?.some((p: any) => p.name === 'optest' && p.frame);
    });

    // Pair a browser so we have a paired-browser token.
    const localSecret = readFileSync(join(cfgDir, 'local-secret'), 'utf8').trim();
    const offer: any = await (await fetch(`${r.base}/api/pair-code`, {
      method: 'POST', headers: { Authorization: `Bearer ${localSecret}` },
    })).json();
    const paired: any = await (await fetch(`${r.base}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: WEB },
      body: JSON.stringify({ code: offer.code, label: 'Test Browser' }),
    })).json();
    const pairedToken = paired.token;
    check('browser paired for operations', typeof pairedToken === 'string' && pairedToken.length > 20, paired);

    // /api/frame/optest reports remote: true.
    const frameRes: any = await (await fetch(`${r.base}/api/frame/optest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairedToken}`, Origin: WEB, 'Content-Type': 'application/json' },
      body: '{}',
    })).json();
    check('/api/frame/optest reports remote: true', frameRes.remote === true && typeof frameRes.ticket === 'string', frameRes);

    // Host token & bad origin must be rejected on /api/operations/optest.
    const badOrigin = await fetch(`${r.base}/api/operations/optest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairedToken}`, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: 'describe' }),
    });
    const hostTok = await fetch(`${r.base}/api/operations/optest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${r.token}`, Origin: WEB, 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: 'describe' }),
    });
    check('operations reject non-hosted origin and host token', badOrigin.status === 403 && hostTok.status === 403, { badOrigin: badOrigin.status, hostTok: hostTok.status });

    // Describe with valid ticket.
    const desc: any = await (await fetch(`${r.base}/api/operations/optest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairedToken}`, Origin: WEB, 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: 'describe', ticket: frameRes.ticket }),
    })).json();
    check('describe returns contract and operations', desc.t === 'operations' && desc.contract === 'peek.test/v1' && desc.operations?.upload?.file === true && desc.operations?.echo?.label === 'Echo', desc);

    // Grant + Invoke read operation.
    const g1: any = await (await fetch(`${r.base}/api/operations/optest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairedToken}`, Origin: WEB, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        t: 'grant', source: 'other-machine-1', installation: desc.installation,
        contract: desc.contract, operation: 'echo', effect: 'read', args: { msg: 'hello' },
      }),
    })).json();
    check('grant issued for echo', g1.t === 'grant' && typeof g1.grant === 'string', g1);

    const inv1: any = await (await fetch(`${r.base}/api/operations/optest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairedToken}`, Origin: WEB, 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: 'invoke', grant: g1.grant, source: 'other-machine-1' }),
    })).json();
    check('invoke returns provider result', inv1.t === 'result' && inv1.value?.got?.msg === 'hello', inv1);

    // Replay of spent grant fails with 403.
    const replay = await fetch(`${r.base}/api/operations/optest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairedToken}`, Origin: WEB, 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: 'invoke', grant: g1.grant, source: 'other-machine-1' }),
    });
    check('spent grant cannot be replayed', replay.status === 403, replay.status);

    // Grant + Upload streamed multi-MB file operation (/api/operations/optest/file).
    const payload = 'hello world\n'.repeat(200_000); // ~2.4 MB streamed to disk
    const g2: any = await (await fetch(`${r.base}/api/operations/optest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairedToken}`, Origin: WEB, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        t: 'grant', source: 'other-machine-1', installation: desc.installation,
        contract: desc.contract, operation: 'upload', effect: 'write', args: { dir: '/tmp' },
        file: { name: 'note.txt', size: payload.length },
      }),
    })).json();
    const upRes: any = await (await fetch(`${r.base}/api/operations/optest/file`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pairedToken}`, Origin: WEB,
        'Content-Type': 'application/octet-stream',
        'X-Peek-Grant': g2.grant, 'X-Peek-Source': 'other-machine-1',
      },
      body: payload,
    })).json();
    const expectedHash = new Bun.CryptoHasher('sha256').update(payload).digest('hex');
    check('streamed 2.4 MB file operation transfers exact bytes to provider', upRes.t === 'result' && upRes.value?.read_len === payload.length && upRes.value?.sha256 === expectedHash && upRes.value?.name === 'note.txt', { t: upRes.t, read_len: upRes.value?.read_len, sha256: upRes.value?.sha256 });
    check('uploaded temp file cleaned up after operation', typeof upRes.value?.path === 'string' && !existsSync(upRes.value.path), upRes.value?.path);
  } finally {
    await r.stop();
    rmSync(srcDir, { recursive: true, force: true });
  }
}

console.log('3) Plugin fetching: CLI add/update/remote-install + browser inspect/install');
{
  const srcDir = mkdtempSync(join(tmpdir(), 'peek-feat-plug-'));
  const plugA = join(srcDir, 'alpha');
  const plugB = join(srcDir, 'beta');
  mkdirSync(plugA, { recursive: true });
  mkdirSync(plugB, { recursive: true });
  writeFileSync(join(plugA, 'run.sh'), '#!/bin/sh\nexit 0\n'); chmodSync(join(plugA, 'run.sh'), 0o755);
  writeFileSync(join(plugA, 'peek-plugin.json'), JSON.stringify({ name: 'alpha', version: '1.0.0', description: 'a', run: ['./run.sh'] }));
  writeFileSync(join(plugB, 'run.sh'), '#!/bin/sh\nexit 0\n'); chmodSync(join(plugB, 'run.sh'), 0o755);
  writeFileSync(join(plugB, 'peek-plugin.json'), JSON.stringify({ name: 'beta', version: '0.2.0', description: 'b', run: ['./run.sh'] }));

  const r = await rig(9375, [...blood, '--no-clipboard']);
  try {
    const cfgDir = r.env.PEEK_CONFIG_DIR;
    // CLI plugin add + update.
    const addRes = await runCli(['--port', String(r.port), 'plugin', 'add', plugA], { PEEK_CONFIG_DIR: cfgDir });
    check('CLI plugin add installs folder plugin', addRes.code === 0 && existsSync(join(cfgDir, 'plugins/alpha/peek-plugin.json')), addRes);

    writeFileSync(join(plugA, 'peek-plugin.json'), JSON.stringify({ name: 'alpha', version: '1.2.0', description: 'a2', run: ['./run.sh'] }));
    const updRes = await runCli(['--port', String(r.port), 'plugin', 'update', 'alpha'], { PEEK_CONFIG_DIR: cfgDir });
    const updatedManifest = JSON.parse(readFileSync(join(cfgDir, 'plugins/alpha/peek-plugin.json'), 'utf8'));
    check('CLI plugin update refreshes plugin from source', updRes.code === 0 && updatedManifest.version === '1.2.0', { updRes, updatedManifest });

    // CLI remote-install off blocks browser inspect.
    await runCli(['--port', String(r.port), 'plugin', 'remote-install', 'off'], { PEEK_CONFIG_DIR: cfgDir });
    const blocked: any = await (await fetch(`${r.base}/api/plugins`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${r.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: 'inspect', from: plugB, ref: 1 }),
    })).json();
    check('remote-install off blocks browser inspect', blocked.t === 'error' && blocked.why.includes('turned off'), blocked);

    // Turn back on -> browser inspect + install works!
    await runCli(['--port', String(r.port), 'plugin', 'remote-install', 'on'], { PEEK_CONFIG_DIR: cfgDir });
    const staged: any = await (await fetch(`${r.base}/api/plugins`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${r.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: 'inspect', from: plugB, ref: 2 }),
    })).json();
    check('browser inspect stages plugin and returns manifest', staged.t === 'staged' && staged.name === 'beta' && staged.version === '0.2.0' && typeof staged.id === 'string', staged);

    const inst: any = await (await fetch(`${r.base}/api/plugins`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${r.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: 'install', id: staged.id, ref: 3 }),
    })).json();
    check('browser install installs staged plugin', inst.t === 'ok' && existsSync(join(cfgDir, 'plugins/beta/peek-plugin.json')), inst);
  } finally {
    await r.stop();
    rmSync(srcDir, { recursive: true, force: true });
  }
}

console.log('4) Zero-flag standalone binary (embedded assets), Connection: close, and graceful SIGTERM');
{
  const dir = mkdtempSync(join(tmpdir(), 'peek-feat-embed-'));
  // Run from /tmp with NO --client flag at all!
  const proc = Bun.spawn([bin, '--view-only', '--no-clipboard', '--port', '9376'], {
    cwd: tmpdir(),
    env: { ...process.env, PEEK_CONFIG_DIR: dir, WAYLAND_DISPLAY: '/nonexistent' },
    stdout: 'ignore', stderr: 'ignore',
  });
  try {
    await until('standalone ready', async () => (await fetch('http://127.0.0.1:9376/.well-known/peek')).ok);
    const [idx, sdk, mgr] = await Promise.all([
      fetch('http://127.0.0.1:9376/'),
      fetch('http://127.0.0.1:9376/p/_sdk.js'),
      fetch('http://127.0.0.1:9376/p/plugins/'),
    ]);
    const idxText = await idx.text();
    const sdkText = await sdk.text();
    const mgrText = await mgr.text();
    check('embedded index.html served from /tmp without --client', idx.status === 200 && idxText.toLowerCase().startsWith('<!doctype'));
    check('embedded page_sdk.js served at /p/_sdk.js', sdk.status === 200 && sdkText.length > 500);
    check('embedded plugins.html served at /p/plugins/', mgr.status === 200 && mgrText.includes('<html'));

    // Verify Connection: close closes TCP promptly (< 500 ms) instead of hanging 15 s.
    const t0 = performance.now();
    const closed = await new Promise<boolean>((res) => {
      Bun.connect({
        hostname: '127.0.0.1', port: 9376,
        socket: {
          open(s) { s.write('GET /.well-known/peek HTTP/1.1\r\nHost: 127.0.0.1:9376\r\nConnection: close\r\n\r\n'); },
          data() {},
          close() { res(true); },
          error() { res(false); },
        },
      });
    });
    const closeMs = performance.now() - t0;
    check('Connection: close closes TCP immediately', closed && closeMs < 500, { closed, closeMs: Math.round(closeMs) });

    // Graceful SIGTERM exits with code 0 promptly and cleans up child providers.
    const tSig = performance.now();
    proc.kill('SIGTERM');
    const code = await proc.exited;
    const sigMs = performance.now() - tSig;
    check('SIGTERM triggers clean exit code 0', code === 0 && sigMs < 1000, { code, sigMs: Math.round(sigMs) });
  } finally {
    try { proc.kill('SIGKILL'); } catch {}
    await proc.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

process.exit(bad ? 1 : 0);
