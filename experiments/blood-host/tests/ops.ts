// End-to-end tests for install, uninstall, Tailscale Serve, update, rollback
// and restart. Runs entirely in an isolated temp tree with fake `systemctl`
// and `tailscale` scripts first on PATH and a local mock release server
// (never touching real systemd, real Tailscale Serve, or port 9182).
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { here, isolateCli, sleep, until } from './rig';

const bloodBin = resolve(here, '../peek');
await isolateCli();
const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
const assetName = arch === 'aarch64' ? 'peek-linux-arm64' : 'peek-linux-x64';

type Check = (what: string, ok: boolean, detail?: unknown) => void;

function makeSandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'peek-ops-'));
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  const xdgConfig = join(dir, 'xdg-config');
  const xdgData = join(dir, 'xdg-data');
  const peekConfig = join(dir, 'peek-config');
  const sysLog = join(dir, 'systemctl.log');
  const tsLog = join(dir, 'tailscale.log');
  const tsState = join(dir, 'tailscale.state');
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgData, { recursive: true });
  mkdirSync(peekConfig, { recursive: true });

  // Fake systemctl: records every call and exits 0.
  const systemctlPath = join(bin, 'systemctl');
  writeFileSync(systemctlPath, `#!/bin/sh
printf '%s\\n' "$*" >> "${sysLog}"
exit 0
`);
  chmodSync(systemctlPath, 0o755);

  // Fake tailscale: controlled by tsState JSON file (when missing, acts as not installed).
  const tailscalePath = join(bin, 'tailscale');
  writeFileSync(tailscalePath, `#!/usr/bin/env python3
import json, os, sys
state_file = ${JSON.stringify(tsState)}
log_file = ${JSON.stringify(tsLog)}
args = sys.argv[1:]
with open(log_file, "a") as f:
    f.write(" ".join(args) + "\\n")
if not os.path.exists(state_file):
    sys.exit(127)
state = json.load(open(state_file))
if not state.get("installed", True):
    sys.exit(127)
if args == ["version"]:
    print("1.76.0")
    sys.exit(0)
if args[:2] == ["status", "--json"]:
    if not state.get("up", True):
        sys.exit(1)
    print(json.dumps({"Self": {"DNSName": state.get("dns", "box.tail1.ts.net.")}}))
    sys.exit(0)
if args == ["serve", "status", "--json"]:
    print(json.dumps(state.get("serve", {})))
    sys.exit(0)
if args[:2] == ["serve", "--bg"]:
    if state.get("fail_serve"):
        print("Access denied: serve config denied", file=sys.stderr)
        sys.exit(1)
    port = 443
    target = args[-1]
    for a in args[2:-1]:
        if a.startswith("--https="):
            port = int(a.split("=", 1)[1])
    host = state.get("dns", "box.tail1.ts.net.").rstrip(".")
    serve = state.setdefault("serve", {})
    serve.setdefault("TCP", {})[str(port)] = {"HTTPS": True}
    serve.setdefault("Web", {})[f"{host}:{port}"] = {"Handlers": {"/": {"Proxy": target}}}
    with open(state_file, "w") as f:
        json.dump(state, f)
    sys.exit(0)
sys.exit(1)
`);
  chmodSync(tailscalePath, 0o755);

  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    PEEK_CONFIG_DIR: peekConfig,
  };
  delete env.PEEK_UPDATE_URL;
  delete env.PEEK_UPDATE_TARGET;

  const run = async (exe: string, args: string[], extraEnv: Record<string, string> = {}) => {
    const p = Bun.spawn([exe, ...args], { env: { ...env, ...extraEnv }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };
  const setTs = (obj: Record<string, unknown> | null) => {
    if (obj === null) rmSync(tsState, { force: true });
    else writeFileSync(tsState, JSON.stringify(obj));
  };
  const readLog = (p: string) => existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean) : [];
  const cleanup = () => rmSync(dir, { recursive: true, force: true });

  return { dir, bin, home, xdgConfig, xdgData, peekConfig, sysLog, tsLog, tsState, env, run, setTs, readLog, cleanup };
}

function sha256(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function testInstall(check: Check) {
  const s = makeSandbox();
  try {
    const unitFile = join(s.xdgConfig, 'systemd/user/peek.service');
    const exeFile = join(s.xdgData, 'peek/peek');

    // Uninstall when nothing is installed.
    const empty = await s.run(bloodBin, ['uninstall']);
    check('uninstall when nothing installed succeeds', empty.code === 0 && empty.out.includes('not installed'), empty);

    // Invalid install flags fail cleanly without creating files.
    const bad1 = await s.run(bloodBin, ['install', '--no-such-flag']);
    const bad2 = await s.run(bloodBin, ['install', 'pair']);
    const bad3 = await s.run(bloodBin, ['install', '--defaults', '--view-only']);
    check('invalid install flags are rejected', bad1.code !== 0 && bad2.code !== 0 && bad3.code !== 0 && !existsSync(unitFile), { bad1, bad2, bad3 });

    // First install with flags.
    const inst = await s.run(bloodBin, ['install', '--view-only', '--port', '9341', '--web', 'https://peek.example']);
    check('install succeeds', inst.code === 0, inst);
    check('binary copied to XDG_DATA_HOME', existsSync(exeFile));
    check('unit file written with flags', existsSync(unitFile) && readFileSync(unitFile, 'utf8').includes(`ExecStart=${exeFile} --view-only --port 9341 --web https://peek.example`), readFileSync(unitFile, 'utf8'));
    const calls = s.readLog(s.sysLog);
    check('systemctl daemon-reload, enable, restart called in order',
      calls.length === 3 && calls[0] === '--user daemon-reload' && calls[1] === '--user enable peek' && calls[2] === '--user restart peek', calls);

    // Re-install with no flags keeps previous flags.
    const reinst = await s.run(bloodBin, ['install']);
    check('reinstall keeps previous flags', reinst.code === 0 && reinst.out.includes('flags of the last install') && readFileSync(unitFile, 'utf8').includes('--view-only --port 9341 --web https://peek.example'), { reinst, unit: readFileSync(unitFile, 'utf8') });

    // Install with --defaults drops flags.
    const defs = await s.run(bloodBin, ['install', '--defaults']);
    check('install --defaults drops flags', defs.code === 0 && readFileSync(unitFile, 'utf8').includes(`ExecStart=${exeFile}\n`), { defs, unit: readFileSync(unitFile, 'utf8') });

    // Installing over the Rust host: the unit its `peek install` wrote is
    // taken over, its flags kept, and its config folder left as it is.
    writeFileSync(exeFile, '#!/bin/sh\necho "peek 0.6.0"\n');
    writeFileSync(unitFile, `# Written by \`peek install\`; run it again to change, \`peek uninstall\` to remove.\n[Unit]\nDescription=peek remote desktop host\n\n[Service]\nExecStart=${exeFile} --port 9341 --log "${s.dir}/a b.log"\nRestart=on-failure\n`);
    const rustFiles = { token: 'rust-token\n', 'host-id': '0123456789abcdef\n', 'local-secret': 'ab\n', 'clients.json': '[]' };
    for (const [name, text] of Object.entries(rustFiles)) writeFileSync(join(s.peekConfig, name), text);
    const over = await s.run(bloodBin, ['install']);
    check('install over the Rust host keeps its flags, pairings and identity',
      over.code === 0 && sha256(exeFile) === sha256(bloodBin)
      && readFileSync(unitFile, 'utf8').includes(`ExecStart=${exeFile} --port 9341 --log "${s.dir}/a b.log"\n`)
      && Object.entries(rustFiles).every(([name, text]) => readFileSync(join(s.peekConfig, name), 'utf8') === text), { over, unit: readFileSync(unitFile, 'utf8') });

    // Uninstall with Tailscale Serve still pointing at peek's port prints reminder.
    s.setTs({
      installed: true, up: true, dns: 'box.tail1.ts.net.',
      serve: { Web: { 'box.tail1.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9341' } } } } },
    });
    const un = await s.run(bloodBin, ['uninstall', '--port', '9341']);
    check('uninstall removes unit and exe and reminds about Tailscale Serve',
      un.code === 0 && !existsSync(unitFile) && !existsSync(exeFile) && un.out.includes('tailscale serve --https=8443 off'), un);
    const allCalls = s.readLog(s.sysLog);
    check('uninstall disabled service and reloaded systemd',
      allCalls.includes('--user disable --now peek'), allCalls);
  } finally {
    s.cleanup();
  }
}

async function testTailscaleServe(check: Check) {
  const s = makeSandbox();
  const port = 9351;
  let host: ReturnType<typeof Bun.spawn> | null = null;
  try {
    // --serve-port without tailscale fails cleanly.
    const noTs = await s.run(bloodBin, ['pair', '--port', String(port), '--serve-port', '8443']);
    check('--serve-port without Tailscale fails cleanly', noTs.code !== 0 && noTs.err.includes('Tailscale is not running'), noTs);

    // Start host with --web https://peek.example
    host = Bun.spawn([bloodBin, '--view-only', '--bind', '127.0.0.1', '--port', String(port), '--web', 'https://peek.example'],
      { env: s.env, stdout: 'ignore', stderr: Bun.file(join(s.dir, 'host.log')) });
    const base = `http://127.0.0.1:${port}`;
    await until('host up', () => fetch(`${base}/.well-known/peek`));

    // Case 1: Tailscale Serve unset on 443 -> sets up 443 and prints hosted & own links.
    s.setTs({ installed: true, up: true, dns: 'desk.tail1.ts.net.', serve: {} });
    const p1 = await s.run(bloodBin, ['pair', '--port', String(port)]);
    check('pair sets up Tailscale Serve on 443 and prints hosted + own links',
      p1.code === 0
      && p1.out.includes('https://peek.example/pair?host=desk.tail1.ts.net')
      && p1.out.includes('https://desk.tail1.ts.net/#code='), p1);
    const tsCalls1 = s.readLog(s.tsLog);
    check('tailscale serve --bg called with loopback target',
      tsCalls1.some(l => l === `serve --bg http://127.0.0.1:${port}`), tsCalls1);

    // Case 2: Port 443 busy with another service -> refuses 443 and suggests 8443.
    s.setTs({
      installed: true, up: true, dns: 'desk.tail1.ts.net.',
      serve: { Web: { 'desk.tail1.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3773' } } } } },
    });
    const p2 = await s.run(bloodBin, ['pair', '--port', String(port)]);
    check('busy port 443 is left alone with --serve-port 8443 suggestion',
      p2.code !== 0 && p2.err.includes('already uses HTTPS port 443') && p2.err.includes('--serve-port 8443'), p2);

    // Case 3: --serve-port 8443 succeeds and links include :8443.
    const p3 = await s.run(bloodBin, ['pair', '--port', String(port), '--serve-port', '8443']);
    check('--serve-port 8443 configures Serve and includes :8443 in links',
      p3.code === 0
      && p3.out.includes('host=desk.tail1.ts.net%3A8443')
      && p3.out.includes('https://desk.tail1.ts.net:8443/#code='), p3);

    // Case 4: subsequent `pair` without --serve-port keeps existing 8443 without re-running `serve --bg`.
    const beforeCount = s.readLog(s.tsLog).filter(l => l.startsWith('serve --bg')).length;
    const p4 = await s.run(bloodBin, ['pair', '--port', String(port)]);
    const afterCount = s.readLog(s.tsLog).filter(l => l.startsWith('serve --bg')).length;
    check('subsequent pair keeps existing port 8443 without calling serve --bg again',
      p4.code === 0 && afterCount === beforeCount && p4.out.includes('https://desk.tail1.ts.net:8443/#code='), { p4, beforeCount, afterCount });

    // Case 5: X-Forwarded-For logged behind Tailscale Serve loopback proxy.
    const code = p4.out.match(/[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}/)?.[0] ?? '';
    const paired = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { Origin: 'https://peek.example', 'X-Forwarded-For': '100.64.12.34, 127.0.0.1' },
      body: JSON.stringify({ code, label: 'ts-phone' }),
    });
    check('pair behind X-Forwarded-For succeeds and logs forwarded IP',
      paired.status === 200 && readFileSync(join(s.dir, 'host.log'), 'utf8').includes('from 100.64.12.34'),
      { status: paired.status, log: readFileSync(join(s.dir, 'host.log'), 'utf8') });

    // Case 6: `pair` when no host is running starts the host and prints the offer.
    host.kill();
    await host.exited;
    host = null;
    const port2 = 9352;
    s.setTs(null);
    const pairHost = Bun.spawn([bloodBin, 'pair', '--view-only', '--bind', '127.0.0.1', '--port', String(port2)],
      { env: s.env, stdout: 'pipe', stderr: 'ignore' });
    try {
      let pairOut = '';
      void (async () => { for await (const part of pairHost.stdout.pipeThrough(new TextDecoderStream())) pairOut += part; })();
      const code = /[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}/;
      await until('pair starts host and prints code', async () => code.test(pairOut));
      const probe = await fetch(`http://127.0.0.1:${port2}/.well-known/peek`);
      check('pair with no host running starts host and prints code', probe.status === 200 && code.test(pairOut), pairOut);
    } finally {
      pairHost.kill();
      await pairHost.exited;
    }
  } finally {
    if (host) { host.kill(); await host.exited; }
    s.cleanup();
  }
}

async function testUpdateAndRestart(check: Check) {
  const s = makeSandbox();
  let server: ReturnType<typeof Bun.serve> | null = null;
  let host: ReturnType<typeof Bun.spawn> | null = null;
  try {
    // --version flag
    const ver = await s.run(bloodBin, ['--version']);
    check('--version prints peek 0.6.0-blood.2', ver.code === 0 && ver.out.trim() === 'peek 0.6.0-blood.2', ver);

    // Prepare mock release artifacts: v2.0.0 wrapper script (for CLI offline tests)
    // and a real v9.9.9 wrapper script that prints `peek 9.9.9` on --version
    // and execs the real peek binary for everything else (so live execve restart works!).
    const fakeV1 = join(s.dir, 'fake-v1');
    const fakeV2 = join(s.dir, 'fake-v2');
    const fakeBadVer = join(s.dir, 'fake-badver');
    writeFileSync(fakeV1, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "peek 1.0.0"; exit 0; fi\nexec "${bloodBin}" "$@"\n`);
    writeFileSync(fakeV2, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "peek 2.0.0"; exit 0; fi\nexec "${bloodBin}" "$@"\n`);
    writeFileSync(fakeBadVer, `#!/bin/sh\necho "peek wrong"\n`);
    chmodSync(fakeV1, 0o755);
    chmodSync(fakeV2, 0o755);
    chmodSync(fakeBadVer, 0o755);

    let servedVersion = '2.0.0';
    let servedFile = fakeV2;
    let servedSumOverride: string | null = null;

    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === '/version.json') {
          return new Response(JSON.stringify({ version: servedVersion }), { headers: { 'content-type': 'application/json' } });
        }
        if (path === '/SHA256SUMS') {
          const sum = servedSumOverride ?? sha256(servedFile);
          return new Response(`${sum}  ${assetName}\n`);
        }
        if (path === `/${assetName}`) {
          return new Response(readFileSync(servedFile));
        }
        return new Response('not found', { status: 404 });
      },
    });
    const updateUrl = `http://127.0.0.1:${server.port}/`;

    // Offline update tests via PEEK_UPDATE_TARGET
    const targetFile = join(s.dir, 'installed-target');
    copyFileSync(fakeV1, targetFile);
    chmodSync(targetFile, 0o755);
    const updEnv = { PEEK_UPDATE_URL: updateUrl, PEEK_UPDATE_TARGET: targetFile };

    const chk = await s.run(bloodBin, ['update', '--check'], updEnv);
    check('update --check reports installed and channel version', chk.code === 0 && chk.out.includes('installed: 1.0.0; blood: 2.0.0'), chk);

    // Mismatched checksum refused, target untouched.
    servedSumOverride = '0'.repeat(64);
    const badSum = await s.run(bloodBin, ['update', '--no-restart'], updEnv);
    check('checksum mismatch refused without touching target',
      badSum.code !== 0 && badSum.err.includes('does not match SHA256SUMS') && readFileSync(targetFile, 'utf8').includes('1.0.0'), badSum);
    servedSumOverride = null;

    // Wrong --version refused, target untouched.
    servedFile = fakeBadVer;
    const badVer = await s.run(bloodBin, ['update', '--no-restart'], updEnv);
    check('wrong --version binary refused without touching target',
      badVer.code !== 0 && badVer.err.includes('nothing was changed') && readFileSync(targetFile, 'utf8').includes('1.0.0'), badVer);

    // Good offline update + already-latest + rollback.
    servedFile = fakeV2;
    const okUpd = await s.run(bloodBin, ['update', '--no-restart'], updEnv);
    check('offline update replaces target and saves .prev',
      okUpd.code === 0 && readFileSync(targetFile, 'utf8').includes('2.0.0') && existsSync(`${targetFile}.prev`), okUpd);

    const again = await s.run(bloodBin, ['update', '--no-restart'], updEnv);
    check('second update sees target is already latest', again.code === 0 && again.out.includes('already the latest'), again);

    const rb1 = await s.run(bloodBin, ['update', '--rollback', '--no-restart'], { PEEK_UPDATE_TARGET: targetFile });
    check('rollback restores previous version without the release server', rb1.code === 0 && readFileSync(targetFile, 'utf8').includes('1.0.0'), rb1);

    const rb2 = await s.run(bloodBin, ['update', '--rollback', '--no-restart'], updEnv);
    check('second rollback swaps back to 2.0.0', rb2.code === 0 && readFileSync(targetFile, 'utf8').includes('2.0.0'), rb2);

    // Live self-update & in-place execve restart on an installed binary!
    const livePort = 9353;
    const installedExe = join(s.xdgData, 'peek/peek');
    mkdirSync(join(s.xdgData, 'peek'), { recursive: true });
    copyFileSync(bloodBin, installedExe);
    chmodSync(installedExe, 0o755);

    // Prepare a real ELF copy of bloodBin (Wait: let's also test with a wrapper that prints 9.9.9
    // AND delegates to bloodBin so `--version` matches 9.9.9 AND `execve` brings the server back up!).
    const fakeV9 = join(s.dir, 'fake-v9');
    writeFileSync(fakeV9, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "peek 9.9.9"; exit 0; fi\nexec "${bloodBin}" "$@"\n`);
    chmodSync(fakeV9, 0o755);
    servedVersion = '9.9.9';
    servedFile = fakeV9;

    // A host that is not the installed file offers the check but updates nothing.
    const loosePort = 9354;
    host = Bun.spawn([bloodBin, '--view-only', '--bind', '127.0.0.1', '--port', String(loosePort)],
      { env: { ...s.env, PEEK_UPDATE_URL: updateUrl }, stdout: 'ignore', stderr: Bun.file(join(s.dir, 'loose.log')) });
    await until('host that is not installed up', () => fetch(`http://127.0.0.1:${loosePort}/.well-known/peek`));
    const aboutLoose: any = await (await fetch(`http://127.0.0.1:${loosePort}/.well-known/peek`)).json();
    check('discovery offers the update check', aboutLoose.update_check === true && aboutLoose.update === null, aboutLoose);
    const looseUpd = await s.run(bloodBin, ['update', '--port', String(loosePort)], { PEEK_UPDATE_URL: updateUrl });
    check('a host that is not installed refuses to update itself', looseUpd.code !== 0 && looseUpd.err.includes('does not run from its installed file'), looseUpd);
    host.kill();
    await host.exited;

    host = Bun.spawn([installedExe, '--view-only', '--bind', '127.0.0.1', '--port', String(livePort)],
      { env: { ...s.env, PEEK_UPDATE_URL: updateUrl }, stdout: 'ignore', stderr: Bun.file(join(s.dir, 'live.log')) });
    const base = `http://127.0.0.1:${livePort}`;
    await until('live host up', () => fetch(`${base}/.well-known/peek`));
    const about1: any = await (await fetch(`${base}/.well-known/peek`)).json();
    const token = readFileSync(join(s.peekConfig, 'token'), 'utf8').trim();
    const localSecret = readFileSync(join(s.peekConfig, 'local-secret'), 'utf8').trim();
    check('/.well-known/peek advertises update_check: true', about1.update_check === true && typeof about1.instance === 'string', about1);

    // Remote caller on view-only host is refused; local secret is allowed!
    const remoteRefused = await fetch(`${base}/api/update`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ check: true }),
    });
    check('view-only refuses remote /api/update', remoteRefused.status === 403, remoteRefused.status);

    const localCheck = await fetch(`${base}/api/update`, {
      method: 'POST', headers: { Authorization: `Bearer ${localSecret}` }, body: JSON.stringify({ check: true }),
    });
    const localCheckBody: any = await localCheck.json();
    check('local /api/update check finds 9.9.9',
      localCheck.status === 200 && localCheckBody.t === 'checked' && localCheckBody.update === '9.9.9', localCheckBody);

    // Live restart via CLI preserves PID and yields a new instance id!
    const pidBefore = host.pid;
    const rst = await s.run(bloodBin, ['restart', '--port', String(livePort)]);
    check('peek restart succeeds', rst.code === 0 && rst.out.includes('restarting'), rst);
    const about2: any = await until('restarted instance', async () => {
      const r = await fetch(`${base}/.well-known/peek`);
      const j: any = await r.json();
      return j.instance !== about1.instance ? j : null;
    }, 5000);
    check('restart replaced process in-place with new instance', about2.instance !== about1.instance && host.pid === pidBefore, { about1, about2, pidBefore, pidNow: host.pid });

    // Live self-update via CLI updates installedExe to v9.9.9 and restarts in-place!
    const liveUpd = await s.run(bloodBin, ['update', '--port', String(livePort)], { PEEK_UPDATE_URL: updateUrl });
    check('live update asks running host and succeeds', liveUpd.code === 0 && liveUpd.out.includes('updated from 0.6.0-blood.2 to 9.9.9'), liveUpd);
    const about3: any = await until('updated instance', async () => {
      const r = await fetch(`${base}/.well-known/peek`);
      const j: any = await r.json();
      return j.instance !== about2.instance ? j : null;
    }, 5000);
    check('live self-update restarted in-place and saved .prev',
      about3.instance !== about2.instance && existsSync(`${installedExe}.prev`) && readFileSync(installedExe, 'utf8').includes('9.9.9'),
      { about3, hasPrev: existsSync(`${installedExe}.prev`) });
  } finally {
    if (host) { host.kill(); await host.exited; }
    if (server) server.stop(true);
    s.cleanup();
  }
}

const parts: Record<string, (check: Check) => Promise<void>> = {
  install: testInstall,
  tailscale: testTailscaleServe,
  update: testUpdateAndRestart,
};

let bad = 0;
const wanted = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(parts);
for (const name of wanted) {
  let ok = true;
  const lines: string[] = [];
  const check: Check = (what, pass, detail = '') => {
    if (!pass) { ok = false; lines.push(`  FAIL  ${what}  ${detail ? JSON.stringify(detail) : ''}`); }
    else lines.push(`  ok    ${what}`);
  };
  try {
    await parts[name](check);
  } catch (e) {
    ok = false;
    lines.push(`  CRASH ${String(e)}`);
  }
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  for (const l of lines) console.log(l);
  if (!ok) bad++;
}
process.exit(bad ? 1 : 0);
