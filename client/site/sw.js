// Only the hosted build replaces the machine's worker with this one.
const SHELL = '%SHELL%';
const SCRIPTS = new Set('%SCRIPTS%');
const PREFIX = 'peek-home-';
const CACHE = PREFIX + SHELL['/'];

self.addEventListener('install', event => event.waitUntil((async () => {
  // addAll commits together. If a deploy races installation, integrity
  // rejects a different home page or stylesheet and the old worker stays.
  const cache = await caches.open(CACHE);
  await cache.addAll(Object.entries(SHELL).map(([path, integrity]) =>
    new Request(path, { integrity, cache: 'reload', credentials: 'omit', redirect: 'error' })));
  await self.skipWaiting();
})()));

const previous = async () => (await caches.keys()).filter(name => name.startsWith(PREFIX) && name !== CACHE);
self.addEventListener('activate', event => event.waitUntil((async () => {
  // A page already open can still ask for its own hashed assets.
  let kept = false;
  for (const name of (await previous()).reverse()) {
    // An interrupted or failed installation can leave an empty cache.
    if (!kept && await caches.match('/', { cacheName: name })) kept = true;
    else await caches.delete(name);
  }
  await self.clients.claim();
})()));

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.hash || request.headers.has('authorization') ||
      request.headers.has('range')) return;
  if (request.mode === 'navigate' && url.pathname === '/' &&
      ['', '?favorite', '?shortcut=a', '?shortcut=b'].includes(url.search)) {
    event.respondWith(fromCache(event, '/'));
  } else if (!url.search && (request.destination === 'script' || request.destination === 'style') &&
    /^\/assets\/[\w-]+-[\w-]{8}\.(js|css)$/.test(url.pathname)) {
    event.respondWith(fromCache(event, url.pathname));
  }
});

async function fromCache(event, path) {
  try {
    const cached = await caches.match(path, { cacheName: CACHE });
    if (cached) return cached;
    if (path !== '/') {
      for (const name of await previous()) {
        const old = await caches.match(path, { cacheName: name });
        if (old) return old;
      }
    }
  } catch {} // Storage may be unavailable or evicted.
  let response;
  try {
    response = await fetch(event.request);
  } catch (error) {
    if (path !== '/') throw error;
    return new Response('Could not load peek. Check your connection and reopen the app.', {
      status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  // Never download the app for a visitor just reading the introduction.
  // Remember only built chunks the browser actually used, keyed by path
  // alone so no request headers or referrer are stored.
  if (SCRIPTS.has(path) && response.status === 200 && !response.redirected &&
      /^(application|text)\/javascript(?:;|$)/i.test(response.headers.get('content-type')) &&
      !/no-store|private/i.test(response.headers.get('cache-control'))) {
    const copy = response.clone();
    event.waitUntil(caches.open(CACHE).then(cache => cache.put(path, copy)).catch(() => {}));
  }
  return response;
}
