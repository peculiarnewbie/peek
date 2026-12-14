// Run with bun bench/plugin-dev.ts [path/to/peek] after cargo build --release.
// Uses a generated plugin and ephemeral loopback ports, never an installed host.
import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';

const exe = resolve(process.argv[2] || join(import.meta.dir, '..', 'target/release', process.platform === 'win32' ? 'peek.exe' : 'peek'));
const temp = await mkdtemp(join(tmpdir(), 'peek-plugin-dev-'));
const source = join(temp, 'dev-counter');
const manifestPath = join(source, 'peek-plugin.json');
const providerPath = join(source, 'provider.mjs');
const pagePath = join(source, 'page', 'index.html');
const marker = join(temp, 'data-dir.txt');
const env = {
  ...process.env, PEEK_CONFIG_DIR: join(temp, 'installed'), PEEK_DEV_MARKER: marker,
  PEEK_VIEW_ONLY: '0', TMPDIR: temp, TEMP: temp, TMP: temp,
};

interface State {
  revision: number;
  pageRevision: number;
  viewOnly: boolean;
  locked: boolean;
  ticket: string | null;
  stats: unknown;
  errors: string[];
  warnings: string[];
  status: { ready: boolean; log: string[] };
}

async function until<T>(what: string, read: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (let i = 0; i < 200; ++i) {
    const result = await read();
    if (result) return result;
    await Bun.sleep(50);
  }
  throw new Error('Timed out waiting for ' + what);
}

function start(locked: boolean) {
  const dev = Bun.spawn([exe, '--port', '0', 'plugin', 'dev', ...(locked ? ['--view-only'] : [])], {
    cwd: source, env, stdout: 'pipe', stderr: 'pipe',
  });
  const stderr = new Response(dev.stderr).text();
  let output = '';
  const stdout = (async () => {
    for await (const chunk of dev.stdout) output += new TextDecoder().decode(chunk);
  })();
  return {
    async connect() {
      const url = await until('loopback URL', () => output.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[0-9a-f]{48}/)?.[0]);
      return client(new URL(url));
    },
    async stop() {
      dev.kill('SIGINT');
      try {
        await until('SIGINT shutdown', () => dev.exitCode !== null || dev.signalCode != null);
      } finally {
        if (dev.exitCode === null && !dev.signalCode) dev.kill('SIGKILL');
        await dev.exited;
        await stdout;
      }
      assert.equal(dev.exitCode, 0, await stderr);
    },
  };
}

function client(url: URL) {
  const base = url.origin;
  const headers = { authorization: 'Bearer ' + url.hash.slice('#token='.length), 'content-type': 'application/json' };
  const state = async () => {
    const res = await fetch(base + '/api/dev', { headers });
    assert.equal(res.status, 200);
    return await res.json() as State;
  };
  const wait = (label: string, test: (s: State) => boolean) => until(label, async () => {
    const result = await state();
    return test(result) ? result : null;
  });
  const ready = (after = 0) => wait('ready provider', s => s.revision > after && s.status.ready && !!s.ticket && !s.errors.length);
  const control = (revision: number, viewOnly?: boolean) => fetch(base + '/api/dev', {
    method: 'POST', headers, body: JSON.stringify({ revision, action: viewOnly == null ? 'restart' : 'viewOnly', viewOnly }),
  });
  const ask = (revision: number, action = false) => fetch(base + '/api/provider/dev-counter', {
    method: 'POST', headers: { ...headers, 'x-peek-revision': String(revision) },
    body: JSON.stringify(action ? { t: 'do', do: { t: 'increment' } } : { t: 'view', place: 'card' }),
  });
  const page = (s: State) => {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/frame/dev-counter/ws?ticket=' + s.ticket,
      { headers: { Origin: base } } as any);
    const messages: any[] = [];
    ws.onmessage = e => messages.push(JSON.parse(e.data));
    return { ws, message: (type: string) => until(type, () => messages.find(message => message.t === type)) };
  };
  return { base, headers, ready, wait, control, ask, page };
}

try {
  const init = Bun.spawn([exe, '--port', '0', 'plugin', 'init', 'dev-counter'], { cwd: temp, env, stdout: 'ignore', stderr: 'inherit' });
  assert.equal(await init.exited, 0);
  const manifest = await readFile(manifestPath, 'utf8');
  const provider = `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.PEEK_DEV_MARKER, process.env.PEEK_DATA_DIR);
console.error('dev log marker');
` + await readFile(providerPath, 'utf8');
  await writeFile(providerPath, provider);
  const html = await readFile(pagePath, 'utf8');
  const preview = start(false);
  try {
    const dev = await preview.connect();
    assert.equal((await fetch(dev.base + '/api/dev')).status, 401);
    const foreign = { ...dev.headers, origin: 'https://other.test' };
    assert.equal((await fetch(dev.base + '/api/dev', { headers: foreign })).status, 403);
    for (const path of ['/ws', '/api/plugins', '/api/clients', '/api/pair-code', '/api/restart', '/.well-known/peek']) {
      assert.equal((await fetch(dev.base + path)).status, 404, path);
    }
    console.log('PASS loopback, bearer and origin checks, no desktop or management routes');

    const initial = await dev.ready();
    assert.ok(!initial.locked && !initial.viewOnly);
    await dev.wait('provider stderr', s => s.status.log.includes('dev log marker'));
    const data = await readFile(marker, 'utf8');
    assert.equal(dirname(dirname(dirname(data))), temp);
    assert.ok(!await Bun.file(join(env.PEEK_CONFIG_DIR, 'plugins.json')).exists());
    await writeFile(join(data, 'kept'), 'yes');
    assert.match(await (await dev.ask(initial.revision)).text(), /Count: 0/);
    const app = dev.page(initial);
    assert.equal((await app.message('counter')).count, 0);
    await dev.wait('initial Stats', s => JSON.stringify(s.stats).includes('Count: 0'));
    assert.equal((await dev.ask(initial.revision, true)).status, 200);
    await dev.wait('refreshed Stats', s => JSON.stringify(s.stats).includes('Count: 1'));
    console.log('PASS card, Stats, action, page socket, log and isolated data');

    await writeFile(pagePath, html + '\n<!-- dev edit -->');
    const edited = await dev.wait('page reload', s => s.pageRevision > initial.pageRevision);
    assert.equal(edited.revision, initial.revision);
    assert.match(await (await fetch(dev.base + '/p/dev-counter/')).text(), /dev edit/);
    assert.match(await (await dev.ask(edited.revision)).text(), /Count: 1/);
    assert.equal((await dev.control(edited.revision, true)).status, 204);
    const readOnly = await dev.ready(edited.revision);
    assert.ok(readOnly.viewOnly);
    assert.equal((await dev.ask(readOnly.revision, true)).status, 403);
    await until('revoked page', () => app.ws.readyState === WebSocket.CLOSED);
    const stale = dev.page(initial);
    await until('rejected old ticket', () => stale.ws.readyState === WebSocket.CLOSED);
    const readPage = dev.page(readOnly);
    assert.equal((await readPage.message('counter')).viewOnly, true);
    readPage.ws.send(JSON.stringify({ t: 'do', do: { t: 'increment' } }));
    assert.match((await readPage.message('error')).why, /view-only/);
    assert.equal((await dev.control(readOnly.revision, false)).status, 204);
    const restored = await dev.ready(readOnly.revision);
    assert.ok(!restored.viewOnly);
    assert.equal(await readFile(join(data, 'kept'), 'utf8'), 'yes');
    console.log('PASS page edit keeps state, view-only blocks writes and retires old tickets');

    await writeFile(providerPath, provider.replace("settings.label ?? 'Count'", "'Edited'"));
    const changed = await dev.ready(restored.revision);
    assert.match(await (await dev.ask(changed.revision)).text(), /Edited: 0/);
    assert.equal((await dev.ask(restored.revision, true)).status, 409);
    assert.equal((await dev.control(restored.revision)).status, 409);
    await writeFile(manifestPath, '{');
    const bad = await dev.wait('manifest diagnostic', s => s.errors.some(e => e.includes('peek-plugin.json')));
    await writeFile(manifestPath, manifest);
    await dev.ready(bad.revision);
    console.log('PASS provider reload, stale requests rejected, broken manifest recovery');

    await writeFile(providerPath, 'process.stdin.resume();');
    await dev.wait('missing ABOUT', s => s.errors.some(e => e.includes('No ABOUT')));
    await writeFile(providerPath, `const header = Buffer.alloc(13);
header.writeUInt32LE(5000); header[4] = 7;
process.stdout.write(Buffer.concat([header, Buffer.alloc(5000)]));
process.stdin.resume();`);
    const huge = await dev.wait('oversized ABOUT', s => s.errors.some(e => /ABOUT.*4096/.test(e)));
    await writeFile(providerPath, provider);
    await dev.ready(huge.revision);
    console.log('PASS missing and oversized ABOUT diagnostics recover after edits');
  } finally {
    await preview.stop();
  }
  const lastData = await readFile(marker, 'utf8');
  await assert.rejects(stat(dirname(dirname(lastData))), { code: 'ENOENT' });

  await rm(dirname(pagePath), { recursive: true });
  const lockedPreview = start(true);
  try {
    const dev = await lockedPreview.connect();
    const missing = await dev.wait('missing page', s => s.errors.some(e => e.includes('ABOUT.page')));
    assert.ok(!missing.ticket && missing.viewOnly && missing.locked);
    await mkdir(dirname(pagePath));
    await writeFile(pagePath, html);
    const repaired = await dev.ready(missing.revision);
    assert.equal(repaired.warnings.length, 0);
    assert.equal((await dev.control(repaired.revision, false)).status, 403);
    assert.equal((await dev.control(repaired.revision)).status, 204);
    assert.ok((await dev.ready(repaired.revision)).viewOnly);
    console.log('PASS missing page recovery and CLI view-only lock across restarts');
  } finally {
    await lockedPreview.stop();
  }
  const lockedData = await readFile(marker, 'utf8');
  assert.notEqual(lockedData, lastData);
  await assert.rejects(stat(dirname(dirname(lockedData))), { code: 'ENOENT' });
  console.log('PASS Ctrl+C removes temporary data');
} finally {
  await rm(temp, { recursive: true, force: true });
}
