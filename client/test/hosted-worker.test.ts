import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { hostedWorker } from '../vite.config';

const origin = 'https://peek.test';
const css = '/assets/styles-abc_1234.css', js = '/assets/app-abc_1234.js';
const home = (style = css) => `<link rel="stylesheet" href="${style}"><script>import("${js}")</script>`;

function build(html: string, style: string) {
  const dir = mkdtempSync(join(tmpdir(), 'peek-sw-'));
  try {
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, style), 'body{}');
    writeFileSync(join(dir, js), 'app()');
    return hostedWorker(html, dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

// Run the generated script against an isolated origin. Model addAll's atomic
// write and integrity check, including a deploy between sw.js and its files.
function site() {
  const stores = new Map<string, Map<string, Response>>();
  const files = new Map<string, Response>();
  const requests: string[] = [];
  async function fetch({ url }: { url: string }) {
    const path = url.slice(origin.length);
    requests.push(path);
    const response = files.get(path);
    if (!response) throw Error('offline');
    return response.clone();
  }
  const caches = {
    keys: () => [...stores.keys()],
    delete: (name: string) => stores.delete(name),
    match: (path: string, { cacheName }: CacheQueryOptions) => stores.get(cacheName!)?.get(path)?.clone(),
    async open(name: string) {
      if (!stores.has(name)) stores.set(name, new Map());
      const cache = stores.get(name)!;
      return {
        put: (path: string, response: Response) => cache.set(path, response),
        async addAll(requests: Request[]) {
          const entries = await Promise.all(requests.map(async request => {
            expect(request).toMatchObject({ cache: 'reload', credentials: 'omit', redirect: 'error' });
            const response = await fetch(request);
            const hash = createHash('sha256').update(await response.clone().text()).digest('base64');
            if (request.integrity !== 'sha256-' + hash) throw Error('wrong release');
            return [request.url.slice(origin.length), response] as const;
          }));
          for (const [path, response] of entries) cache.set(path, response);
        },
      };
    },
  };
  function worker(html = home(), style = css) {
    files.set('/', new Response(html));
    files.set(style, new Response('body{}'));
    const events: Record<string, Function> = {};
    const self = { location: { origin }, skipWaiting() {}, clients: { claim() {} },
      addEventListener(type: string, handler: Function) { events[type] = handler; } };
    class Request {
      constructor(path: string, init: RequestInit) { Object.assign(this, { url: origin + path }, init); }
    }
    runInNewContext(build(html, style), { self, caches, fetch, Request, Response, URL });
    async function dispatch(type: string, request?: object) {
      const pending: Promise<void>[] = [];
      let result: Promise<Response> | undefined;
      events[type]({ request, waitUntil: (p: Promise<void>) => pending.push(p),
        respondWith: (p: Promise<Response>) => { result = p; } });
      const response = await result;
      await Promise.all(pending);
      return response;
    }
    return {
      async start() { await dispatch('install'); await dispatch('activate'); },
      get: (path: string, overrides = {}) => dispatch('fetch', {
        url: new URL(path, origin).href, method: 'GET', headers: new Headers(), mode: 'navigate', ...overrides,
      }),
    };
  }
  return { stores, files, requests, worker };
}

test('launch and shortcut use the same shell offline, without precaching app code', async () => {
  const { requests, files, worker } = site();
  const sw = worker();
  await sw.start();
  files.clear();
  expect(await (await sw.get('/'))?.text()).toBe(home());
  for (const path of ['/?favorite', '/?shortcut=a', '/?shortcut=b'])
    expect(await (await sw.get(path))?.text()).toBe(home());
  expect(await (await sw.get(css, { destination: 'style', mode: 'no-cors' }))?.text()).toBe('body{}');
  expect(requests).toEqual(['/', css]);
});

test('bypass pairing, other navigations, credentials, API and remote traffic', async () => {
  const { requests, worker } = site();
  const sw = worker();
  await sw.start();
  for (const path of ['/pair#key', '/?token=secret', '/?favorite&key=x', '/?favorite=1', '/plugins', '/docs',
    '/?shortcut=c', '/?shortcut=b&token=secret', '/screen/desk', '/ws', '/api', '/index.html',
    'https://desk.test/']) expect(await sw.get(path)).toBeUndefined();
  for (const options of [{ method: 'POST' }, { mode: 'cors' }, { headers: new Headers({ authorization: 'x' }) }])
    expect(await sw.get('/', options)).toBeUndefined();
  for (const path of [js + '?key=x', 'https://desk.test' + js, '/plugins/example.js', '/assets/app.js'])
    expect(await sw.get(path, { destination: 'script', mode: 'cors' })).toBeUndefined();
  expect(requests).toEqual(['/', css]);
});

test('only successful used build chunks are retained, and a missing cache can fall back', async () => {
  const { stores, files, worker } = site();
  const sw = worker();
  await sw.start();
  const script = { mode: 'cors', destination: 'script' };
  for (const response of [new Response('error', { status: 500 }), new Response('HTML'),
    new Response('private', { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' } }),
    new Response('app()', { headers: { 'Content-Type': 'application/javascript; charset=utf-8' } })]) {
    files.set(js, response);
    expect(await (await sw.get(js, script))?.text()).toBe(await response.text());
  }
  const other = '/assets/not-built-00000000.js';
  files.set(other, new Response('unknown()', { headers: { 'Content-Type': 'text/javascript' } }));
  expect(await (await sw.get(other, script))?.text()).toBe('unknown()');
  files.clear();
  await expect(sw.get(other, script)).rejects.toThrow('offline');
  expect(await (await sw.get(js, script))?.text()).toBe('app()');
  stores.clear();
  expect((await sw.get('/'))?.status).toBe(503);
  files.set('/', new Response('new page'));
  expect(await (await sw.get('/'))?.text()).toBe('new page');
});

test('a failed update keeps the old shell, a successful one keeps the previous assets only', async () => {
  const { stores, files, worker } = site();
  stores.set('other', new Map());
  const old = worker();
  await old.start();
  const broken = worker(home() + 'v2');
  files.set('/', new Response('already v3'));
  await expect(broken.start()).rejects.toThrow('wrong release');
  expect(await (await old.get('/'))?.text()).toBe(home());
  const badCss = worker(home() + 'bad CSS');
  files.set(css, new Response('<html>'));
  await expect(badCss.start()).rejects.toThrow('wrong release');
  const nextCss = '/assets/styles-98765432.css';
  const next = worker(home(nextCss), nextCss);
  await next.start();
  files.clear();
  expect(await (await next.get('/'))?.text()).toBe(home(nextCss));
  expect(await (await next.get(css, { mode: 'no-cors', destination: 'style' }))?.text()).toBe('body{}');
  await worker(home() + 'v4').start();
  expect(stores.has('other')).toBe(true);
  expect(stores.size).toBe(3);
});
