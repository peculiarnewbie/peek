// bun bench/pwa-start.ts <hosted public directory> [--delay 150] [--baseline]
// PEEK_TEST_CHROME overrides Chromium. --baseline lets the second document
// through to measure a network-first build. Normally even a background refresh
// gets no reply until the machine link and the app are both ready.
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  options: { delay: { type: 'string', default: '150' }, baseline: { type: 'boolean' } },
  allowPositionals: true,
});
const [dir] = positionals, delay = Number(values.delay);
assert(dir && positionals.length === 1 && Number.isSafeInteger(delay) && delay > 0,
  'Usage: bun bench/pwa-start.ts <hosted public directory> [--delay 150] [--baseline]');
for (const file of ['index.html', 'sw.js']) assert(await Bun.file(join(dir, file)).exists(), `Missing ${dir}/${file}`);

const gate = Promise.withResolvers<void>();
let repeat = false, documents = 0, held = 0;
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0, idleTimeout: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const file = Bun.file(join(dir, path === '/' ? 'index.html' : path));
    if (!await file.exists()) return new Response(null, { status: 404 });
    if (path === '/' || path === '/index.html') {
      documents++;
      if (repeat && !values.baseline) { held++; await gate.promise; }
      await Bun.sleep(delay);
    }
    const cache = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    return new Response(file, { headers: { 'Cache-Control': cache } });
  },
});
const profile = await mkdtemp(join(tmpdir(), 'peek-pwa-'));
const chrome = process.env.PEEK_TEST_CHROME || Bun.which('chromium') || 'google-chrome';
let browser: Bun.Subprocess | undefined, ws: WebSocket | undefined;
try {
  browser = Bun.spawn([chrome, '--headless', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdout: 'ignore', stderr: 'ignore' });
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 200 && !await Bun.file(portFile).exists(); i++) {
    assert(browser.exitCode === null, `${chrome} exited before opening its debugger`);
    await Bun.sleep(50);
  }
  const [port] = (await readFile(portFile, 'utf8')).split('\n');
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as any[];
  ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    ws!.onopen = () => resolve();
    ws!.onerror = () => reject(new Error('Chromium debugger unavailable'));
  });

  // One command at a time. A network-first worker can block Page.navigate itself.
  let id = 0;
  const errors: string[] = [];
  const call = (method: string, params = {}) => new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => {
      const why = held ? `repeat startup stalled with ${held} network document response(s) held` : 'no debugger response';
      reject(new Error(`${method} timed out: ${why}`));
    }, 10000 + delay);
    ws!.onmessage = e => {
      const m = JSON.parse(e.data as string);
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      if (m.id !== id) return;
      clearTimeout(timer);
      if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
    };
    ws!.send(JSON.stringify({ id: ++id, method, params }));
  });
  await call('Page.enable');
  await call('Runtime.enable');
  await call('Emulation.setDeviceMetricsOverride', { width: 393, height: 830, deviceScaleFactor: 2, mobile: true });
  await call('Emulation.setTouchEmulationEnabled', { enabled: true });
  await call('Page.addScriptToEvaluateOnNewDocument', { source: `
    if (location.origin === '${server.url.origin}' && window === top) {
      if (!localStorage.getItem('peek-machines')) localStorage.setItem('peek-machines', JSON.stringify([
        { id: 'bench', name: 'Desk', host: 'desk.test', token: 'synthetic', added: 1 }
      ]));
      const timing = window.pwaStart = {};
      const request = window.fetch;
      window.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if (url.origin === location.origin) return request(input, init);
        if (url.href === 'https://desk.test/.well-known/peek') timing.probe ??= performance.now();
        return Promise.resolve(new Response(null, { status: 503 }));
      };
      requestAnimationFrame(function check() {
        const link = document.querySelector('a.dopen[href="/screen/desk"]');
        if (link?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
          const { x, y, width, height } = link.getBoundingClientRect();
          if (link.contains(document.elementFromPoint(x + width / 2, y + height / 2))) {
            timing.card = performance.now();
            timing.y = y;
            return;
          }
        }
        requestAnimationFrame(check);
      });
    }
  ` });

  async function visit(label: string) {
    const before = documents;
    const { errorText } = await call('Page.navigate', { url: server.url.href });
    assert(!errorText, errorText);
    let state;
    for (let i = 0; i < 200; i++) {
      const { result } = await call('Runtime.evaluate', { returnByValue: true, expression: `({
        ...window.pwaStart, controlled: !!navigator.serviceWorker?.controller,
        liveY: document.querySelector('#devices:not(.static) a.dopen')?.getBoundingClientRect().y,
        workerStart: performance.getEntriesByType('navigation')[0]?.workerStart
      })` });
      assert.deepEqual(errors, []);
      state = result.value;
      if (state?.card && state.probe && state.controlled) break;
      await Bun.sleep(50);
    }
    assert(state?.card && state.probe && state.controlled, `${label} timed out: ${JSON.stringify(state)}`);
    assert.equal(state.y, state.liveY, 'The first card moved as the app loaded');
    if (repeat) assert(state.workerStart > 0, 'Repeat navigation bypassed the service worker');
    console.log(`${label}: clickable card ${state.card.toFixed(1)} ms, first probe ${state.probe.toFixed(1)} ms, ${documents - before} document requests`);
  }
  console.log(`Document delay ${delay} ms. Repeat responses ${values.baseline ? 'allowed (baseline)' : 'held until ready'}.`);
  await visit('First');
  // Start a fresh navigation, without reload's special cache semantics.
  await call('Page.navigate', { url: 'about:blank' });
  repeat = true;
  await visit('Repeat');
  if (!values.baseline) console.log('PASS: repeat startup did not wait for a network document');
} finally {
  gate.resolve();
  ws?.close();
  browser?.kill();
  await browser?.exited;
  await server.stop(true);
  await rm(profile, { recursive: true, force: true, maxRetries: 30 });
}
