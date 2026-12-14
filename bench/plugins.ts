// End-to-end plugin checks against isolated host processes. No installed
// service, user configuration, desktop input, or public registry is changed.
// cargo build --release
// cargo build --release --manifest-path apps/files/Cargo.toml
// bun bench/plugins.ts
// Optional Chromium checks: --browser for the machine client, --hosted for
// the hosted client. For the latter, in client/ first run:
// bun run vite build --mode hosted
// bun run vite preview --mode hosted --host 127.0.0.1 --port 5199 --strictPort
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, cp, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';

const root = resolve(import.meta.dir, '..');
const exe = resolve(process.argv.slice(2).find(a => !a.startsWith('--')) || join(root, 'target/release', process.platform === 'win32' ? 'peek.exe' : 'peek'));
const temp = await mkdtemp(join(tmpdir(), 'peek-e2e-'));
assert.equal(dirname(temp), resolve(tmpdir()));
const hosts: Host[] = [];
const sockets: PageSocket[] = [];
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const site = process.argv.includes('--hosted') ? 'http://127.0.0.1:5199' : undefined;
const origin = site ?? 'https://peek.test';

async function until<T>(fn: () => Promise<T>, what: string): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 150; i++) {
    try { const value = await fn(); if (value) return value; } catch (e) { last = e; }
    await Bun.sleep(50);
  }
  throw new Error(`Timed out: ${what}${last ? ` (${last})` : ''}`);
}
async function run(command: string[], cwd = root) {
  const p = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  assert.equal(code, 0, `${command[0]} failed: ${err}`);
  return out;
}
class Host {
  process!: ReturnType<typeof Bun.spawn>;
  config: string;
  port: number;
  token = '';
  constructor(readonly name: string, readonly viewOnly = false) {
    this.config = join(temp, name);
    const reservation = Bun.serve({ port: 0, fetch: () => new Response() });
    this.port = reservation.port!;
    reservation.stop(true);
  }
  get base() { return `http://127.0.0.1:${this.port}`; }
  async start() {
    this.process = Bun.spawn([exe, '--bind', '127.0.0.1', '--port', String(this.port), '--web', origin, ...(this.viewOnly ? ['--view-only'] : [])], {
      env: { ...process.env, PEEK_CONFIG_DIR: this.config }, stdout: 'ignore', stderr: 'ignore',
    });
    await until(async () => (await fetch(`${this.base}/.well-known/peek`)).ok, `${this.name} startup`);
    this.token = (await readFile(join(this.config, 'token'), 'utf8')).trim();
  }
  async stop() { this.process.kill(); await this.process.exited; }
  /** The plugins page's requests without the page (POST /api/plugins), as the hosted client sends them. */
  async api(body: object, token: string | null = this.token) {
    const r = await fetch(`${this.base}/api/plugins`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(token == null ? body : { ...body, token }),
    });
    return { status: r.status, body: await r.json() };
  }
  cli(...args: string[]) { return this.command('plugin', ...args); }
  async command(...args: string[]) {
    const p = Bun.spawn([exe, '--port', String(this.port), ...args], {
      env: { ...process.env, PEEK_CONFIG_DIR: this.config }, stdout: 'pipe', stderr: 'pipe',
    });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    assert.equal(code, 0, `${args[0]} failed: ${err}`);
    return out;
  }
  async ready(name: string) {
    await until(async () => {
      const d = await (await fetch(`${this.base}/.well-known/peek`)).json() as any;
      return d.providers.some((p: any) => p.name === name && p.frame);
    }, `${name} descriptor`);
  }
  async ticket(name: string, token = this.token) {
    return fetch(`${this.base}/api/frame/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', Origin: this.base }, body: JSON.stringify({ token }) });
  }
  async operation(token: string, body: object, from = origin, provider = 'jobs') {
    const r = await fetch(this.base + '/api/operations/' + provider, {
      method: 'POST', headers: { 'content-type': 'application/json', Origin: from, authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    });
    const result = await r.json() as any;
    if (!r.ok) assert.equal(result.t, 'error');
    return result;
  }
  async page(name: string, ticket?: string) {
    ticket ??= (await (await this.ticket(name)).json() as any).ticket;
    return this.socket(`/api/frame/${name}/ws?ticket=${ticket}`);
  }
  // The main socket with the screen hidden. No desktop stream or input.
  desktop(protocol: number, token = this.token) {
    return this.socket(`/ws?v=${protocol}&vis=0&token=${token}`);
  }
  private async socket(path: string) {
    const page = new PageSocket(this.base.replace('http', 'ws') + path, this.base);
    sockets.push(page);
    await page.opened;
    return page;
  }
}
class PageSocket {
  ws: WebSocket;
  messages: any[] = [];
  binary: ArrayBuffer[] = [];
  opened: Promise<void>;
  closeCode?: number;
  constructor(url: string, origin: string) {
    this.ws = new WebSocket(url, { headers: { Origin: origin } } as any);
    this.ws.binaryType = 'arraybuffer';
    this.opened = new Promise((resolve, reject) => { this.ws.onopen = () => resolve(); this.ws.onerror = () => reject(new Error('socket error')); });
    this.ws.onclose = e => { this.closeCode = e.code; };
    this.ws.onmessage = e => typeof e.data === 'string' ? this.messages.push(JSON.parse(e.data)) : this.binary.push(e.data);
  }
  send(msg: object) { this.ws.send(JSON.stringify(msg)); }
  async answer(msg: object, type: string) {
    this.messages.length = 0;
    this.send(msg);
    return until(async () => this.messages.find(m => m.t === type), type);
  }
  async expectClose(code: number) {
    assert.equal(await until(async () => this.closeCode, `close code ${code}`), code);
  }
  close() { this.ws.close(); }
}

try {
  const a = new Host('a'), b = new Host('b', true);
  hosts.push(a, b);
  // Seed two independent pairings with the same label in the temporary host.
  const phone = randomBytes(24).toString('hex'), other = randomBytes(24).toString('hex');
  const pairing = (id: string, token: string) => ({
    id, label: 'test phone', hash: createHash('sha256').update(token).digest('hex'), created: 1, last_seen: 1,
  });
  await mkdir(a.config);
  const spare = randomBytes(24).toString('hex'), viewer = randomBytes(24).toString('hex');
  await writeFile(join(a.config, 'clients.json'), JSON.stringify([pairing('deadbeef', phone), pairing('cafecafe', other), pairing('1234abcd', spare)]));
  await mkdir(b.config);
  await writeFile(join(b.config, 'clients.json'), JSON.stringify([pairing('10203040', viewer)]));
  await a.start(); await b.start();
  const da = await (await fetch(`${a.base}/.well-known/peek`)).json() as any;
  const db = await (await fetch(`${b.base}/.well-known/peek`)).json() as any;
  assert.notEqual(da.id, db.id);
  assert.equal((await a.ticket('plugins', 'wrong')).status, 403);
  assert.equal((await a.ticket('plugins', b.token)).status, 403);
  console.log('PASS: independent host identities and authentication');

  const manager = await a.page('plugins');
  const source = join(temp, 'notes-source');
  await cp(join(root, 'examples/provider/frame'), source, { recursive: true });
  // Exercise a packaged distribution path without publishing anything.
  await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'peek-test-notes', version: '0.0.1', scripts: { prepack: "node -e \"require('fs').writeFileSync('should-not-run','bad')\"" } }));
  await run([npm, 'pack', '--ignore-scripts', '--pack-destination', temp], source);
  const archive = join(temp, 'peek-test-notes-0.0.1.tgz');
  const manifest = JSON.parse(await readFile(join(source, 'peek-plugin.json'), 'utf8'));
  const name = manifest.name as string;
  await a.cli('add', archive); await a.ready(name);
  assert.equal(await Bun.file(join(source, 'should-not-run')).exists(), false);
  console.log('PASS: npm tarball installs through the CLI and appears without a host restart');

  const oldTicket = (await (await a.ticket(name)).json() as any).ticket;
  const notes = await a.page(name, oldTicket);
  await until(async () => notes.messages.find(m => m.t === 'notes'), 'initial notes');
  // Revoke a pairing with several tabs already open, leaving another browser
  // and the host-token sessions connected to the very same providers.
  const ticketFor = async (provider: string, token: string) => {
    const response = await a.ticket(provider, token);
    assert.equal(response.status, 200);
    return (await response.json() as { ticket: string }).ticket;
  };
  const [grant, pageGrant, otherGrant, otherPageGrant] = await Promise.all([
    ticketFor('plugins', phone), ticketFor(name, phone), ticketFor('plugins', other), ticketFor(name, other),
  ]);
  const [desktop, tab, pairedManager, pairedPage, otherDesktop, otherManager, otherPage] = await Promise.all([
    a.desktop(da.protocol, phone), a.desktop(da.protocol, phone), a.page('plugins', grant), a.page(name, pageGrant),
    a.desktop(da.protocol, other), a.page('plugins', otherGrant), a.page(name, otherPageGrant),
  ]);
  for (const socket of [desktop, tab, otherDesktop]) await socket.answer({ t: 'ping', n: 1 }, 'pong');
  for (const socket of [pairedManager, otherManager]) await until(async () => socket.messages.find(m => m.t === 'list'), 'paired manager');
  for (const socket of [pairedPage, otherPage]) await until(async () => socket.messages.find(m => m.t === 'notes'), 'paired page');
  await a.command('unpair', 'deadbeef');
  await Promise.all([desktop, tab, pairedManager, pairedPage].map(socket => socket.expectClose(4403)));
  assert.equal((await otherDesktop.answer({ t: 'ping', n: 2 }, 'pong')).n, 2);
  await otherManager.answer({ t: 'list' }, 'list');
  await otherPage.answer({ t: 'do', do: { t: 'note', args: 'still connected' } }, 'notes');
  await until(async () => notes.messages.find(m => m.notes?.at(-1)?.text === 'still connected'), 'direct page still connected');
  assert.equal((await a.ticket('plugins', phone)).status, 403);
  await (await a.desktop(da.protocol, phone)).expectClose(4403);
  await (await a.page('plugins', grant)).expectClose(4403);
  await (await a.page(name, pageGrant)).expectClose(4403);
  otherDesktop.close(); otherManager.close(); otherPage.close();
  console.log('PASS: unpair closes every desktop tab, page and manager, blocks reuse and leaves another pairing connected');

  const added = await notes.answer({ t: 'do', ref: 'add', do: { t: 'note', args: 'hello from integration test' } }, 'result');
  assert.equal(added.ref, 'add');
  await until(async () => notes.messages.some(m => m.notes?.at(-1)?.text === 'hello from integration test'), 'updated notes');
  await until(async () => notes.binary.length > 0, 'binary samples');
  assert.equal(notes.binary[0].byteLength, 32 * Float32Array.BYTES_PER_ELEMENT);
  notes.ws.send(Uint8Array.of(1, 2, 3));
  await until(async () => notes.messages.some(m => m.t === 'got' && m.bytes === 3), 'binary acknowledgement');
  const wrongProvider = await a.page('plugins', oldTicket);
  await wrongProvider.expectClose(4403);
  assert.equal((await manager.answer({ t: 'restart', name }, 'ok')).t, 'ok');
  await notes.expectClose(1012);
  await a.ready(name);
  const reopened = await a.page(name, oldTicket);
  await until(async () => reopened.messages.find(m => m.t === 'notes'), 'replacement provider');
  console.log('PASS: page text/binary, provider-scoped tickets, restart closes stale sockets, and reconnect');

  const initial = await manager.answer({ t: 'list' }, 'list');
  const builtin = initial.items.find((item: any) => item.name === 'files');
  assert.equal(builtin.kind, "peek's own");
  assert.equal(builtin.on, false);
  assert.equal((await a.ticket('files')).status, 404);
  assert.equal((await fetch(`${a.base}/p/files/`)).status, 404);
  const shared = join(temp, 'shared'); await mkdir(shared);
  await writeFile(join(shared, 'R\u00e9sum\u00e9.txt'), 'download integrity');
  assert.equal((await manager.answer({ t: 'settings', name: 'files', values: { folders: [shared] } }, 'ok')).t, 'ok');
  assert.equal((await manager.answer({ t: 'on', name: 'files', on: true }, 'ok')).t, 'ok');
  await a.ready('files');
  const enabled = (await a.api({ t: 'list' })).body.items.find((i: any) => i.name === 'files');
  assert.ok(enabled.on && enabled.status.running && enabled.status.ready && enabled.page);
  assert.equal((await fetch(`${a.base}/p/files/`)).status, 200);
  const builtinPage = await a.page('files');
  const builtinRoots = await builtinPage.answer({ t: 'roots' }, 'roots');
  assert.equal(builtinRoots.roots.length, 1);
  const builtinListing = await builtinPage.answer({ t: 'list', root: builtinRoots.roots[0].id, path: '' }, 'list');
  assert.ok(builtinListing.entries.some((entry: any) => entry.name === 'R\u00e9sum\u00e9.txt'));
  assert.equal((await manager.answer({ t: 'on', name: 'files', on: false }, 'ok')).t, 'ok');
  assert.equal((await a.ticket('files')).status, 404);
  assert.equal((await fetch(`${a.base}/p/files/`)).status, 404);
  console.log('PASS: built-in files starts, shares a folder, and stops');

  assert.equal(initial.items.find((item: any) => item.name === 'processes').on, false);
  assert.equal((await a.ticket('processes')).status, 404);
  assert.equal((await manager.answer({ t: 'on', name: 'processes', on: true }, 'ok')).t, 'ok');
  await a.ready('processes');
  const victim = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 60000)'], { stdout: 'ignore', stderr: 'ignore' });
  const procPage = await a.page('processes');
  procPage.send({ t: 'watch' });
  const firstTick = await until(async () => procPage.messages.find(m => m.t === 'tick' && m.full), 'first processes tick');
  assert.ok(firstTick.cores >= 1 && firstTick.mem[1] > 0 && firstTick.ending === true);
  const victimRow = firstTick.add.find((p: any[]) => p[0] === victim.pid);
  assert.ok(victimRow, 'the spawned process is listed');
  await until(async () => procPage.messages.find(m => m.t === 'tick' && m.cpu != null), 'processor figures');
  const end = (start: string, ref: number) => ({ t: 'do', do: { t: 'end', pid: victim.pid, start, force: false, ref } });
  assert.equal((await procPage.answer(end('1', 1), 'error')).why, 'it has already ended');
  assert.equal((await procPage.answer(end(victimRow[1], 2), 'ended')).pid, victim.pid);
  await victim.exited;
  await until(async () => procPage.messages.find(m => m.t === 'tick' && m.gone.includes(victim.pid)), 'ended process gone');
  const procCard = await fetch(`${a.base}/api/provider/processes`, { method: 'POST', headers: { 'content-type': 'application/json', Origin: a.base }, body: JSON.stringify({ token: a.token, t: 'view', place: 'card' }) });
  assert.ok(Array.isArray((await procCard.json() as any).view.items));
  procPage.close();
  assert.equal((await manager.answer({ t: 'on', name: 'processes', on: false }, 'ok')).t, 'ok');
  assert.equal((await a.ticket('processes')).status, 404);
  console.log('PASS: built-in processes lists, ends only the process it was shown, answers its card, and stops');

  const filesSource = join(temp, 'files-source');
  await cp(join(root, 'apps/files/page'), join(filesSource, 'page'), { recursive: true });
  await copyFile(join(root, 'apps/files/peek-plugin.json'), join(filesSource, 'peek-plugin.json'));
  await mkdir(join(filesSource, 'bin'));
  const filesExe = process.platform === 'win32' ? 'peek-files.exe' : 'peek-files';
  await copyFile(join(root, 'apps/files/target/release', filesExe), join(filesSource, 'bin', filesExe));
  const filesManifest = JSON.parse(await readFile(join(filesSource, 'peek-plugin.json'), 'utf8'));
  filesManifest.name = 'explorer';
  filesManifest.version = '1';
  await writeFile(join(filesSource, 'peek-plugin.json'), JSON.stringify(filesManifest));
  const inspected = await manager.answer({ t: 'inspect', source: filesSource }, 'inspected');
  assert.equal((await manager.answer({ t: 'install', id: inspected.id }, 'ok')).name, 'explorer');
  assert.equal((await manager.answer({ t: 'settings', name: 'explorer', values: { folders: [shared] } }, 'ok')).t, 'ok');
  const dataFile = join(a.config, 'plugin-data', 'explorer', 'kept');
  await writeFile(dataFile, 'persistent data');
  filesManifest.version = '2';
  await writeFile(join(filesSource, 'peek-plugin.json'), JSON.stringify(filesManifest));
  const replacement = await manager.answer({ t: 'inspect', source: filesSource }, 'inspected');
  assert.equal((await manager.answer({ t: 'update', id: replacement.id }, 'ok')).name, 'explorer');
  assert.equal(await readFile(dataFile, 'utf8'), 'persistent data');
  await a.ready('explorer');
  const files = await a.page('explorer');
  const roots = await files.answer({ t: 'roots' }, 'roots');
  assert.equal(roots.roots.length, 1);
  const folder = roots.roots[0].id;
  const listing = await files.answer({ t: 'list', root: folder, path: '' }, 'list');
  assert.ok(listing.entries.some((f: any) => f.name === 'R\u00e9sum\u00e9.txt'));
  assert.equal((await files.answer({ t: 'get', root: folder, path: '../outside.txt' }, 'error')).t, 'error');
  const offered = await files.answer({ t: 'get', root: folder, path: 'R\u00e9sum\u00e9.txt', ref: 1 }, 'file');
  const download = await fetch(a.base + offered.url);
  assert.ok(download.headers.get('content-disposition')?.includes('filename*=UTF-8'));
  assert.equal(await download.text(), 'download integrity');
  assert.equal((await fetch(a.base + offered.url)).status, 404);
  assert.equal((await manager.answer({ t: 'remove', name: 'explorer' }, 'ok')).t, 'ok');
  assert.equal((await a.ticket('explorer')).status, 404);
  console.log('PASS: native file plugin installs over management socket, saves settings, lists and downloads verified files');

  // A page path must remain inside its root after following directory links.
  const outside = join(temp, 'outside');
  await mkdir(outside); await writeFile(join(outside, 'secret.txt'), 'not a page asset');
  const pageDir = join(a.config, 'plugins', name, 'page');
  if (process.platform === 'win32') await run(['cmd.exe', '/c', 'mklink', '/J', join(pageDir, 'escape'), outside]);
  else { const { symlink } = await import('node:fs/promises'); await symlink(outside, join(pageDir, 'escape')); }
  assert.equal((await fetch(`${a.base}/p/${name}/escape/secret.txt`)).status, 404);
  console.log('PASS: linked page directories cannot expose files outside the page root');

  await b.cli('add', archive); await b.ready(name);
  const readOnly = await b.page(name);
  assert.equal((await readOnly.answer({ t: 'do', do: { t: 'note', args: 'refuse this' } }, 'error')).why, 'this machine is view-only');
  await until(async () => readOnly.binary.length > 0, 'view-only waveform');
  const readOnlyManager = await b.page('plugins');
  assert.equal((await readOnlyManager.answer({ t: 'restart', name }, 'error')).t, 'error');
  await a.cli('remote-install', 'off');
  assert.equal((await manager.answer({ t: 'remove', name }, 'error')).t, 'error');
  assert.equal((await manager.answer({ t: 'on', name, on: false }, 'ok')).t, 'ok');
  assert.equal((await manager.answer({ t: 'on', name, on: true }, 'ok')).t, 'ok');
  await a.ready(name);
  // The same requests over HTTP: a token is needed, and the same rules hold.
  assert.equal((await a.api({ t: 'list' }, null)).status, 403);
  assert.equal((await a.api({ t: 'list' }, 'wrong')).body.why, 'token');
  const listed = await a.api({ t: 'list' });
  assert.equal(listed.body.t, 'list');
  assert.equal(listed.body.remote_install, false);
  assert.ok(listed.body.items.some((i: { name: string; on: boolean }) => i.name === name && i.on));
  assert.equal((await a.api({ t: 'inspect', source: archive })).body.t, 'error');
  assert.equal((await a.api({ t: 'on', name, on: false })).body.t, 'ok');
  assert.ok((await a.api({ t: 'list' })).body.items.some((i: { name: string; on: boolean }) => i.name === name && !i.on));
  assert.equal((await a.api({ t: 'on', name, on: true })).body.t, 'ok');
  await a.ready(name);
  assert.equal((await b.api({ t: 'list' })).body.view_only, true);
  assert.equal((await b.api({ t: 'on', name, on: false })).body.why, 'this machine is view-only');
  assert.equal((await b.api({ t: 'restart', name })).body.why, 'this machine is view-only');
  assert.equal((await a.api({ t: 'restart', name })).body.t, 'ok');
  await a.ready(name);
  console.log('PASS: view-only and remote-install policies, on the page and over /api/plugins');

  const jobs = join(temp, 'jobs');
  await run([process.execPath, join(root, 'examples/provider/jobs/create.mjs'), jobs]);
  for (const host of [a, b]) {
    await host.cli('add', '--link', jobs);
    await host.ready('jobs');
    const ticket = await (await host.ticket('jobs')).json() as { viewOnly: boolean };
    assert.equal(ticket.viewOnly, host.viewOnly);
    const view = async (place: string) => {
      const response = await fetch(host.base + '/api/provider/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json', Origin: host.base },
        body: JSON.stringify({ token: host.token, t: 'view', place }),
      });
      assert.ok(response.ok);
      return (await response.json() as any).view.items;
    };
    const items = await view('card');
    assert.ok(items.some((item: any) => item.kind === 'open' && item.route === 'queue'));
    assert.equal(items.some((item: any) => item.kind === 'button'), !host.viewOnly);
    assert.equal(!!(await view('toolbar'))[0].disabled, host.viewOnly);
  }
  console.log('PASS: Jobs keeps read-only links, hides card actions and disables toolbar writes on a view-only host');

  const publicInfo = await (await fetch(a.base + '/.well-known/peek')).json() as any;
  assert.equal(publicInfo.providers.find((p: any) => p.name === 'jobs').remote, undefined);
  const ticket = await (await a.ticket('jobs', other)).json() as any;
  assert.equal(ticket.remote, true);
  const describe = { t: 'describe', ticket: ticket.ticket };
  const app = await a.operation(other, describe);
  assert.equal(app.contract, 'peek.jobs.v1');
  assert.equal(app.machine, da.id);
  assert.equal(app.operations.runNext.effect, 'write');
  for (const denied of [
    await a.operation(a.token, { t: 'describe' }), await a.operation(other, describe, a.base),
    await a.operation(spare, describe), await a.operation(other, { ...describe, ticket: oldTicket }),
  ]) assert.equal(denied.t, 'error');

  const read = { t: 'grant', source: db.id, contract: app.contract, installation: app.installation, operation: 'summary', effect: 'read', args: null };
  const write = { ...read, operation: 'runNext', effect: 'write' };
  const invoke = (grant: string, source = db.id) => ({ t: 'invoke', grant, source });
  const readOnlyApp = await b.operation(viewer, { t: 'describe' });
  const onB = { ...read, source: da.id, installation: readOnlyApp.installation };
  assert.equal((await b.operation(viewer, { ...onB, operation: 'runNext', effect: 'write' })).t, 'error');
  const permit = await b.operation(viewer, onB);
  assert.equal(permit.t, 'grant');
  assert.deepEqual((await b.operation(viewer, invoke(permit.grant, da.id))).value, { waiting: 3, completed: 0 });
  for (const denied of [
    { ...write, effect: 'read' }, { ...read, operation: 'missing' }, { ...read, contract: 'other' },
    { ...read, installation: 'stale' }, { ...write, args: 'X'.repeat(4097) }, { ...write, source: da.id },
  ]) assert.equal((await a.operation(other, denied)).t, 'error');
  const bound = await a.operation(spare, read);
  assert.equal(bound.t, 'grant');
  assert.equal((await a.operation(spare, invoke(bound.grant, 'another'))).t, 'error');
  assert.equal((await a.operation(other, invoke(bound.grant))).t, 'error');
  assert.equal((await a.operation(spare, invoke(bound.grant))).t, 'result');
  const revoked = await a.operation(spare, read);
  await a.command('unpair', '1234abcd');
  assert.equal((await a.operation(spare, invoke(revoked.grant))).t, 'error');
  const approved = await a.operation(other, write);
  assert.equal((await a.operation(other, { ...invoke(approved.grant), args: 'changed' })).t, 'error');
  const results = await Promise.all([a.operation(other, invoke(approved.grant)), a.operation(other, invoke(approved.grant))]);
  assert.deepEqual(results.map(r => r.t).sort(), ['error', 'result']);
  assert.deepEqual(results.find(r => r.t === 'result').value, { waiting: 2, completed: 1 });
  const stale = await a.operation(other, write);
  assert.equal((await a.api({ t: 'restart', name: 'jobs' })).body.t, 'ok');
  await a.ready('jobs');
  assert.equal((await a.operation(other, invoke(stale.grant))).t, 'error');
  assert.equal((await a.operation(other, write)).t, 'error');
  console.log('PASS: paired operation discovery, view-only reads, one-use writes, revocation, replay and restart');

  await a.cli('remote-install', 'on');
  const drop = join(root, 'examples/provider/drop');
  for (const host of [a, b]) {
    await host.cli('add', drop);
    await host.ready('drop');
  }
  const outbox = join(temp, 'outbox');
  await mkdir(outbox);
  await writeFile(join(outbox, 'outgoing.txt'), 'from Desk');
  await writeFile(join(outbox, '.hidden'), 'hidden');
  if (process.platform !== 'win32') {
    const { symlink } = await import('node:fs/promises');
    await symlink(join(outside, 'secret.txt'), join(outbox, 'not-shared'));
  }
  assert.equal((await a.api({ t: 'settings', name: 'drop', values: { outbox } })).body.t, 'ok');
  await a.ready('drop');
  const toDrop = (body: object) => a.operation(other, body, origin, 'drop');
  const receiver = await toDrop({ t: 'describe' });
  assert.equal(receiver.operations.file.file, true);
  const payload = randomBytes((2 << 20) + 3);
  const fileGrant = {
    t: 'grant', source: db.id, contract: receiver.contract, installation: receiver.installation,
    operation: 'file', effect: 'write', args: null, file: { name: 'report.bin', size: payload.length },
  };
  const upload = (grant: string, bytes = payload, token = other) =>
    fetch(a.base + '/api/operations/drop/file', {
      method: 'POST', body: bytes, headers: {
        origin, authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream',
        'x-peek-grant': grant, 'x-peek-source': db.id,
      },
    });
  const readOnlyDrop = await b.operation(viewer, { t: 'describe' }, origin, 'drop');
  assert.equal((await b.operation(viewer, { ...fileGrant, installation: readOnlyDrop.installation, source: da.id }, origin, 'drop')).t, 'error');
  for (const invalid of [undefined, { name: '../bad', size: 2 }, { name: 'file', size: (64 << 20) + 1 }]) {
    assert.equal((await toDrop({ ...fileGrant, file: invalid })).t, 'error');
  }
  const partial = await toDrop(fileGrant);
  assert.equal((await upload(partial.grant, payload.subarray(0, 10))).status, 400);
  assert.equal((await upload(partial.grant)).status, 403);
  const permission = await toDrop(fileGrant);
  assert.equal((await toDrop(invoke(permission.grant))).t, 'error');
  assert.equal((await upload(permission.grant, payload, a.token)).status, 403);
  assert.deepEqual(await (await upload(permission.grant)).json(), { t: 'result', value: { status: 'saved' } });
  assert.equal((await upload(permission.grant)).status, 403);
  const { file: _, ...messageGrant } = fileGrant;
  for (const args of [{ kind: 'text', text: 'hi' }, { kind: 'link', text: 'https://example.org/' }]) {
    const message = await toDrop({ ...messageGrant, operation: 'message', args });
    assert.deepEqual((await toDrop(invoke(message.grant))).value, { status: 'saved' });
  }
  assert.equal((await a.api({ t: 'restart', name: 'drop' })).body.t, 'ok');
  await a.ready('drop');
  const inbox = await a.page('drop');
  const saved = await until(async () => inbox.messages.find(m => m.t === 'inbox'), 'persistent inbox');
  assert.deepEqual(saved.items.map((i: any) => i.kind), ['link', 'text', 'file']);
  assert.equal(saved.used, payload.length);
  const queryDrop = (t: string, args?: string) => ({ t: 'query', query: { t, args }, ref: 'drop' });
  const downloadedDrop = await inbox.answer(queryDrop('download', saved.items[2].id), 'file');
  assert.equal(downloadedDrop.name, 'report.bin');
  assert.ok(payload.equals(Buffer.from(await (await fetch(a.base + downloadedDrop.url)).arrayBuffer())));
  assert.equal((await fetch(a.base + downloadedDrop.url)).status, 404);
  const available = (await inbox.answer(queryDrop('outbox'), 'result')).value;
  assert.deepEqual(available.map((f: any) => f.name), ['outgoing.txt']);
  const sourceFile = await inbox.answer(queryDrop('source', available[0].id), 'file');
  const secondFile = await inbox.answer(queryDrop('source', available[0].id), 'file');
  assert.equal(await (await fetch(a.base + sourceFile.url)).text(), 'from Desk');
  assert.equal(await (await fetch(a.base + secondFile.url)).text(), 'from Desk');
  const deleted = await inbox.answer({ t: 'do', do: { t: 'remove', args: saved.items[2].id } }, 'inbox');
  assert.equal(deleted.used, 0);
  inbox.close();
  console.log('PASS: Drop file, text and link delivery, one-use upload and download, limits, shared folder, persistence and deletion');

  // Replace the capture module before installation. This test must never
  // take a screenshot, even on a machine with real capture tools available.
  const snapshots = join(temp, 'snapshots');
  await cp(join(root, 'examples/provider/snapshots'), snapshots, { recursive: true });
  const captures = join(temp, 'captures');
  const blueJpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA4KCw0LCQ4NDA0QDw4RFiQXFhQUFiwgIRokNC43NjMuMjI6QVNGOj1OPjIySGJJTlZYXV5dOEVmbWVabFNbXVn/2wBDAQ8QEBYTFioXFypZOzI7WVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVn/wAARCAAIAAwDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCGAUQR/9k=';
  await writeFile(join(snapshots, 'capture.mjs'), `
    import { appendFileSync } from 'node:fs';
    export function captureDesktop() {
      appendFileSync(${JSON.stringify(captures)}, 'x');
      return Buffer.from('${blueJpeg}', 'base64');
    }
    export const jpegBase64 = bytes => bytes.toString('base64');
  `);
  await a.cli('add', snapshots);
  const snapshotCard = () => until(async () => {
    const r = await fetch(a.base + '/api/provider/snapshots', {
      method: 'POST', headers: { 'content-type': 'application/json', Origin: a.base },
      body: JSON.stringify({ token: a.token, t: 'view', place: 'card' }),
    });
    const answer = await r.json() as any;
    return answer.t === 'view' && answer.view.items;
  }, 'Snapshots card');
  assert.match((await snapshotCard())[0].text, /off/);
  const enableSnapshots = async (pause: boolean) => {
    const values = { enabled: true, refresh_seconds: '30', pause_when_idle: pause };
    assert.equal((await a.api({ t: 'settings', name: 'snapshots', values })).body.t, 'ok');
  };
  await enableSnapshots(true);
  assert.match((await snapshotCard())[0].text, /Paused/);
  assert.equal(await Bun.file(captures).exists(), false);
  await enableSnapshots(false);
  for (let i = 0; i < 2; i++) {
    const [thumbnail] = await snapshotCard();
    assert.equal(thumbnail.kind, 'thumbnail');
    assert.equal(thumbnail.jpeg, blueJpeg);
  }
  assert.equal(await readFile(captures, 'utf8'), 'x');
  console.log('PASS: Snapshots defaults off, pauses without a viewer and shares one synthetic capture per interval');

  if (site || process.argv.includes('--browser')) {
    for (const builtin of ['files', 'processes']) {
      assert.equal((await a.api({ t: 'on', name: builtin, on: true })).body.t, 'ok');
      await a.ready(builtin);
    }
    const inspect = await a.page('processes');
    const tick = await inspect.answer({ t: 'watch' }, 'tick');
    const self = tick.add.find((row: any[]) => row[0] === process.pid);
    inspect.close();
    assert.ok(self);
    if (process.argv.includes('--browser')) {
      const starter = join(temp, 'sdk-demo');
      await a.cli('init', 'sdk-demo', '--lang', 'ts', '--dir', starter);
      await a.cli('add', '--link', starter); await a.ready('sdk-demo');
    }
    const screen = process.argv.includes('--screen');
    if (screen) { await a.cli('add', join(root, 'experiments/screen-plugin/package')); await a.ready('screen-experiment'); }
    const { verifyBrowser } = await import('./browser-client');
    let fleet;
    if (site) {
      const c = new Host('c'), worker = randomBytes(24).toString('hex');
      hosts.push(c);
      await mkdir(c.config);
      await writeFile(join(c.config, 'clients.json'), JSON.stringify([pairing('10203041', worker)]));
      await c.start();
      await c.cli('add', '--link', jobs);
      await c.ready('jobs');
      await c.cli('add', drop);
      await c.ready('drop');
      const dc = await (await fetch(c.base + '/.well-known/peek')).json() as any;
      fleet = [
        { base: a.base, id: da.id, name: 'Desk', host: 'desk.test', token: other },
        { base: b.base, id: db.id, name: 'Laptop', host: 'laptop.test', token: viewer },
        { base: c.base, id: dc.id, name: 'Studio', host: 'studio.test', token: worker },
      ];
    }
    await verifyBrowser(a, async () => { await a.stop(); await a.start(); await a.ready(name); await a.ready('jobs'); if (screen) await a.ready('screen-experiment'); }, self[1], screen, site, fleet);
    if (site) {
      const destination = hosts.find(host => host.name === 'c')!;
      const received = await destination.page('drop');
      const snapshot = await until(async () => received.messages.find(m => m.t === 'inbox'), 'Studio inbox');
      assert.equal(snapshot.items.length, 1);
      assert.equal(snapshot.items[0].name, 'outgoing.txt');
      const file = await received.answer(queryDrop('download', snapshot.items[0].id), 'file');
      assert.equal(await (await fetch(destination.base + file.url)).text(), 'from Desk');
      received.close();
    }
  }

  // A ticket follows its installation through a host restart, but never a reinstall.
  manager.close(); reopened.close();
  await a.stop(); await a.start(); await a.ready(name);
  const resumed = await a.page(name, oldTicket);
  await until(async () => resumed.messages.find(m => m.t === 'notes'), 'same-config restart');
  const newManager = await a.page('plugins');
  assert.equal((await newManager.answer({ t: 'remove', name }, 'ok')).t, 'ok');
  assert.equal((await a.ticket(name)).status, 404);
  await a.cli('add', archive); await a.ready(name);
  const expired = await a.page(name, oldTicket);
  await expired.expectClose(4403);
  const fresh = await a.page(name);
  await until(async () => fresh.messages.find(m => m.t === 'notes'), 'fresh authorization');
  console.log('PASS: host restart preserves tickets, same-name reinstall invalidates them');

  for (const lang of ['js', 'ts', 'py']) {
    if (lang === 'py' && !Bun.which(process.platform === 'win32' ? 'python' : 'python3')) continue;
    const counter = `counter-${lang}`, dir = join(temp, counter);
    await b.cli('init', counter, '--lang', lang, '--dir', dir);
    await b.cli('add', '--link', dir); await b.ready(counter);
    const page = await b.page(counter);
    await until(async () => page.messages.find(m => m.t === 'counter' && m.viewOnly), 'read-only starter');
    const view = await page.answer({ t: 'view', place: 'card' }, 'view');
    assert.ok(view.view.items.every((i: any) => i.kind !== 'button'));
    const denied = await page.answer({ t: 'do', do: { t: 'increment' }, ref: 'test' }, 'error');
    assert.equal(denied.why, 'this machine is view-only');
    assert.equal(denied.ref, 'test');
    const echo = await page.answer({ t: 'query', query: { t: 'echo', args: 'hello' }, ref: 'echo' }, 'result');
    assert.deepEqual(echo, { t: 'result', value: 'hello', ref: 'echo' });
    await a.cli('add', '--link', dir); await a.ready(counter);
    const app = await a.page(counter);
    await until(async () => app.messages.find(m => m.t === 'counter' && m.count === 0), 'initial app state');
    const result = await app.answer({ t: 'do', do: { t: 'increment' }, ref: 'first' }, 'result');
    assert.equal(result.ref, 'first');
    await until(async () => app.messages.find(m => m.t === 'counter' && m.count === 1), 'app update');
    app.close(); page.close();
    console.log(`PASS: ${lang} starter hides view-only actions and refuses writes`);
  }

  // Exercise a real Stats channel, with no desktop stream or input. Only our
  // temporary fixture exits on request, so the supervisor takes its normal path.
  const counter = 'stats-test', dir = join(temp, counter);
  await a.cli('init', counter, '--dir', dir);
  const script = join(dir, 'provider.mjs');
  await writeFile(script, (await readFile(script, 'utf8')).replace(
    'actions: {', "actions: { exitTest() { process.exit(0); },"));
  await a.cli('add', '--link', dir); await a.ready(counter);
  const stats = await a.desktop(da.protocol);
  stats.send({ t: 'open', p: counter });
  stats.send({ t: 'to', p: counter, m: { t: 'view', place: 'page' } });
  const snapshot = () => until(async () => stats.messages.find(m => m.p === counter && m.m?.place === 'page'), 'Stats snapshot');
  await snapshot();
  stats.messages.length = 0;
  assert.equal((await a.api({ t: 'restart', name: counter })).body.t, 'ok');
  await snapshot();
  stats.messages.length = 0;
  stats.send({ t: 'to', p: counter, m: { t: 'do', do: { t: 'exitTest' } } });
  await until(async () => {
    const item = (await a.api({ t: 'list' })).body.items.find((i: any) => i.name === counter);
    return item.on && !item.status.running && !item.status.ready && !item.page;
  }, 'provider in backoff');
  assert.equal((await a.ticket(counter)).status, 404);
  const discovery = await (await fetch(`${a.base}/.well-known/peek`)).json() as any;
  assert.ok(!discovery.providers.find((p: any) => p.name === counter)?.frame);
  await snapshot();
  stats.send({ t: 'close', p: counter });
  console.log('PASS: Stats recovers after manual and automatic restarts, with no page advertised in backoff');
  console.log(`${hosts.length} isolated hosts on one physical machine. Browser checks are opt-in with --browser and --hosted.`);
} finally {
  for (const socket of sockets) socket.close();
  for (const host of hosts) { try { await host.stop(); } catch {} }
  // The resolved target is the unique temporary directory created above.
  for (let attempt = 0; ; attempt++) {
    try { await rm(temp, { recursive: true, force: true }); break; }
    catch (error) { if (attempt === 30) throw error; await Bun.sleep(100); }
  }
}
