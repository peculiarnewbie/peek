import { afterEach, beforeEach, expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { parseCacheDelta } from '../src/codecs';
import { clearTiles, closeTiles, enableTiles, PersistentTiles } from '../src/opfs-cache';
import { cacheKey, cacheMode } from '../src/opfs-policy';
import { tileWorker, type CacheReply, type CacheRequest } from '../src/opfs-worker';
import { socketUrl } from '../boot-script';

const url = 'wss://desk.test/ws', other = 'wss://other.test/ws', token = 'secret';
const hash = 0xfedcba9876543210n;
const canvas = { width: 128, height: 64 } as HTMLCanvasElement;
const ops = [{ tile: 0, slot: 0, hash }];
const logs: string[] = [];
const saved = new Map<string, string>();
let usage: number, quota: number, hang: boolean, blocked: boolean;
let workers: FakeWorker[], clients: PersistentTiles[];

class File {
  data = new Uint8Array(0);
  failWrite = false;
  shortRead = false;
  constructor(readonly name: string) {}
  getSize() { return this.data.length; }
  read(dst: Uint8Array, { at }: { at: number }) {
    const bytes = this.data.subarray(at, at + dst.length);
    dst.set(bytes);
    return bytes.length - (this.shortRead ? 1 : 0);
  }
  write(src: Uint8Array, { at }: { at: number }) {
    logs.push(this.name + ':write');
    if (this.failWrite) throw new DOMException('full', 'QuotaExceededError');
    if (at + src.length > this.data.length) this.truncate(at + src.length);
    this.data.set(src, at);
    return src.length;
  }
  truncate(size: number) {
    const data = new Uint8Array(size);
    data.set(this.data.subarray(0, size));
    this.data = data;
  }
  flush() { logs.push(this.name + ':flush'); }
  close() {}
}

class Directory {
  dirs = new Map<string, Directory>();
  files = new Map<string, File>();
  async getDirectoryHandle(name: string) {
    if (!this.dirs.has(name)) this.dirs.set(name, new Directory());
    return this.dirs.get(name)!;
  }
  async getFileHandle(name: string) {
    if (!this.files.has(name)) this.files.set(name, new File(name));
    return { createSyncAccessHandle: async () => this.files.get(name)! };
  }
  async removeEntry(name: string, options: { recursive: boolean }) {
    expect(options.recursive).toBeTrue();
    this.dirs.delete(name);
  }
}
let root: Directory;
const files = () => root.dirs.values().next().value!.dirs.values().next().value!.files;
const storage = { getDirectory: async () => root, estimate: async () => ({ quota, usage }) };

class Canvas {
  drawn: number[] = [];
  getContext() {
    return {
      drawImage() {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4).fill(0xa7),
      }),
      putImageData: (img: { data: Uint8Array }) => this.drawn.push(img.data[0]),
    };
  }
  transferToImageBitmap() { return { drawn: this.drawn, close() {} }; }
}

// Run the production worker body, with synchronous file handles, a minimal
// canvas, and a clock we can stop between a pixel write and the index flush.
class FakeWorker {
  onmessage!: (e: { data: CacheReply }) => void;
  stopped = false;
  flush?: () => void;
  requests: CacheRequest[] = [];
  context = {
    onmessage: (_e: { data: CacheRequest }) => {},
    postMessage: (data: CacheReply) => queueMicrotask(() => {
      if (!this.stopped) this.onmessage({ data });
    }),
  };
  constructor(src: string) {
    if (blocked) throw new DOMException('blocked', 'SecurityError');
    expect(src.startsWith('blob:')).toBeTrue();
    logs.push('worker');
    workers.push(this);
    runInNewContext('(' + tileWorker.toString() + ')(self)', {
      self: this.context, isSecureContext: true, navigator: { storage }, FileSystemSyncAccessHandle: File,
      OffscreenCanvas: Canvas, ImageData: class { constructor(public data: Uint8Array) {} },
      setTimeout: (cb: () => void) => { this.flush = cb; return 1; },
      clearTimeout: () => { this.flush = undefined; },
    });
  }
  postMessage(data: CacheRequest) {
    this.requests.push(data);
    if (!hang && !this.stopped) this.context.onmessage({ data });
  }
  terminate() { this.stopped = true; this.flush = undefined; }
}

let original: {
  localStorage: typeof globalThis.localStorage; Worker: typeof globalThis.Worker;
  navigator: typeof globalThis.navigator; isSecureContext: typeof globalThis.isSecureContext;
  OffscreenCanvas: typeof globalThis.OffscreenCanvas;
  createImageBitmap: typeof globalThis.createImageBitmap; location: typeof globalThis.location;
};
beforeEach(() => {
  original = {
    localStorage: globalThis.localStorage, Worker: globalThis.Worker, navigator: globalThis.navigator,
    isSecureContext: globalThis.isSecureContext, OffscreenCanvas: globalThis.OffscreenCanvas,
    createImageBitmap: globalThis.createImageBitmap, location: globalThis.location,
  };
  logs.length = 0;
  workers = []; clients = [];
  saved.clear();
  root = new Directory();
  usage = 0; quota = 1 << 30;
  blocked = hang = false;
  Object.assign(globalThis, {
    isSecureContext: true, Worker: FakeWorker, OffscreenCanvas: Canvas, navigator: { storage },
    location: { pathname: '/' },
    createImageBitmap: async (_: unknown, _x: number, _y: number, width: number, height: number) =>
      ({ width, height, close() {} }),
    localStorage: {
      getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v),
      removeItem: (k: string) => saved.delete(k),
    },
  });
});
afterEach(() => {
  for (const c of clients) c.cancel();
  Object.assign(globalThis, original);
});

async function until(condition: () => boolean) {
  for (let n = 0; n < 100 && !condition(); n++) await Bun.sleep(2);
  expect(condition()).toBeTrue();
}

function session(warm = false, address = url, credential = token) {
  const cache = new PersistentTiles(address, credential, warm, {
    inventory: data => logs.push('inventory:' + Array.from(data).join(',')),
    resume: () => logs.push('resume'), recover: () => logs.push('recover'),
  });
  clients.push(cache);
  return cache;
}

async function seed() {
  enableTiles(url);
  const c = session();
  c.hello(1);
  c.afterAck(canvas);
  await until(() => logs.includes('inventory:'));
  c.afterAck(canvas, ops);
  await until(() => !!workers[0].flush);
  workers[0].flush!();
  await until(() => cacheMode(url) === 2);
  c.dispose();
  await until(() => workers[0].stopped);
  logs.length = 0;
}

test('unhinted first visit opens after ACK only, coalesces saves and publishes a hint after pixel and index flush', async () => {
  enableTiles(url);
  const c = session();
  c.hello(1);
  expect(workers).toHaveLength(0);
  logs.push('ack');
  c.afterAck(canvas);
  await until(() => logs.includes('inventory:'));
  expect(logs).toEqual(['ack', 'worker', 'inventory:']);
  logs.push('ack');
  c.afterAck(canvas, ops);
  c.afterAck(canvas, [{ tile: 1, slot: 1, hash: 1n }]);
  await until(() => logs.filter(l => l === 'pixels:write').length === 2);
  expect(logs).not.toContain('index:write');
  expect(cacheMode(url)).toBe(1);
  workers[0].flush!();
  await until(() => cacheMode(url) === 2);
  expect(logs.slice(-3)).toEqual(['pixels:flush', 'index:write', 'index:flush']);
  expect(cacheMode(other)).toBe(0);
});

test('returning visit sends exact little-endian inventory once, before resume and only after hello', async () => {
  await seed();
  const c = session(true);
  await until(() => workers[1].requests.length === 1);
  expect(logs).toEqual(['worker']);
  c.hello(1); c.hello(1);
  await until(() => !c.waiting);
  expect(logs).toEqual(['worker', 'inventory:16,50,84,118,152,186,220,254,0,0', 'resume']);
  const hit = await c.recall([{ tile: 1, slot: 0 }], 128, 64);
  expect(hit.x).toBe(64);
  expect(hit.bitmap).toMatchObject({ drawn: [0xa7] });
  expect(workers[1].flush).toBeUndefined();
});

test('a recall cannot pass an earlier asynchronous canvas snapshot', async () => {
  await seed();
  const c = session(true);
  c.hello(1);
  await until(() => !c.waiting);
  c.afterAck(canvas, [{ tile: 1, slot: 1, hash: 2n }]);
  await c.recall([{ tile: 0, slot: 1 }], 64, 64);
  expect(workers[1].requests.map(m => m.op)).toEqual(['open', 'save', 'recall']);
});

test('warm worker timeout resumes without inventory or retries and ignores late readiness', async () => {
  hang = true;
  const c = session(true);
  c.hello(1);
  await Bun.sleep(125);
  expect(workers[0].stopped).toBeTrue();
  workers[0].onmessage({ data: { op: 'open', inventory: new Uint8Array() } });
  c.afterAck(canvas);
  expect(logs).toEqual(['worker', 'resume']);
});

test('unsupported hosts, blocked workers and low quota never negotiate persistent references', async () => {
  const old = session();
  old.hello();
  old.afterAck(canvas);
  expect(workers).toHaveLength(0);
  blocked = true;
  const denied = session(true);
  expect(denied.waiting).toBeFalse();
  blocked = false;
  usage = quota - 8 * 1024 * 1024;
  const low = session(true);
  low.hello(1);
  await until(() => !low.waiting);
  expect(logs).toEqual(['resume', 'worker', 'resume']);
});

test('plain HTTP, unavailable storage, half resolution, plugins and recovery retain the original URL flags', () => {
  const values = { quality: 'med', scale: 1, mon: 0, lossless: true, fps: 60, soft: false } as const;
  const flags = (scale = 1, extras = true, plugin = false) =>
    new URL(socketUrl(url, token, values, scale, true, false, extras, plugin)).searchParams;
  expect(flags().get('cache')).toBe('1');
  expect(flags().has('pcache')).toBeFalse();
  enableTiles(url);
  expect(flags().get('pcache')).toBe('1');
  expect(flags(2).has('pcache')).toBeFalse();
  expect(flags(1, false).has('pcache')).toBeFalse();
  expect(flags(1, true, true).has('pcache')).toBeFalse();
  Object.assign(globalThis, { isSecureContext: false });
  expect(flags().has('pcache')).toBeFalse();
  Object.assign(globalThis, { isSecureContext: true, navigator: {} });
  expect(flags().has('pcache')).toBeFalse();
  Object.assign(globalThis, { navigator: { storage }, localStorage: { getItem() { throw Error('blocked'); } } });
  expect(flags().get('cache')).toBe('1');
  expect(flags().has('pcache')).toBeFalse();
});

for (const damage of ['crc', 'index truncation', 'pixel truncation']) {
  test(damage + ' at open wipes the store before a single inventory can escape', async () => {
    await seed();
    const index = files().get('index')!;
    if (damage === 'crc') index.data[8] ^= 1;
    else if (damage === 'index truncation') index.truncate(index.data.length - 1);
    else files().get('pixels')!.truncate(512);
    const c = session(true);
    c.hello(1);
    await until(() => !root.dirs.size);
    expect(logs).toContain('resume');
    expect(logs.some(l => l.startsWith('inventory:'))).toBeFalse();
    expect(cacheMode(url)).toBe(0);
  });
}

for (const indexed of [true, false]) {
  test(`a page left between a pixel write and its index keeps the store, ${indexed ? 'with' : 'without'} an older index`, async () => {
    await seed();
    if (!indexed) files().get('index')!.truncate(0);
    const left = session(true);
    left.hello(1);
    await until(() => !left.waiting);
    left.afterAck(canvas, [{ tile: 1, slot: indexed ? 1 : 0, hash: 2n }]);
    await until(() => !!workers[1].flush);
    workers[1].terminate();
    logs.length = 0;
    const c = session(true);
    c.hello(1);
    await until(() => !c.waiting);
    expect(logs).toContain(indexed ? 'inventory:16,50,84,118,152,186,220,254,0,0' : 'inventory:');
    expect(cacheMode(url)).toBe(2);
    if (indexed) await c.recall([{ tile: 0, slot: 0 }], 64, 64);
    // The slot the index never named is free to be written again.
    c.afterAck(canvas, [{ tile: 1, slot: indexed ? 1 : 0, hash: 3n }]);
    await c.recall([{ tile: 1, slot: indexed ? 1 : 0 }], 128, 64);
    expect(logs).not.toContain('recover');
  });
}

for (const damage of ['wrong pixel', 'short read', 'missing slot', 'interrupted overwrite']) {
  test(damage + ' discards the whole recall, wipes and recovers once', async () => {
    await seed();
    const pixels = files().get('pixels')!;
    if (damage === 'interrupted overwrite') {
      // Same-size replacement reaches disk but its new index never does.
      pixels.data.fill(99);
    } else if (damage === 'wrong pixel') pixels.data[12] ^= 1;
    else if (damage === 'short read') pixels.shortRead = true;
    const c = session(true);
    c.hello(1);
    await until(() => !c.waiting);
    await expect(c.recall([{ tile: 0, slot: 0 }, { tile: 1, slot: damage === 'missing slot' ? 1 : 0 }], 128, 64)).rejects.toThrow();
    await until(() => !root.dirs.size);
    expect(logs.filter(l => l === 'recover')).toHaveLength(1);
    expect(cacheMode(url)).toBe(0);
  });
}

test('QuotaExceededError after ACK invalidates the mapping and triggers a clean reconnect', async () => {
  await seed();
  const c = session(true);
  c.hello(1);
  await until(() => !c.waiting);
  files().get('pixels')!.failWrite = true;
  c.afterAck(canvas, ops);
  await until(() => !root.dirs.size);
  expect(logs).toContain('recover');
});

test('4403 before hello clears all token epochs of just that machine, ordinary close preserves them', async () => {
  await seed();
  const second = session(true, url, 'replacement-token');
  second.hello(1);
  await until(() => !second.waiting);
  expect(logs).toContain('inventory:');
  expect(root.dirs.values().next().value!.dirs.size).toBe(2);
  const control = session(true, other);
  control.hello(1);
  await until(() => !control.waiting);
  expect(root.dirs.size).toBe(2);
  const names = Array.from(root.dirs.keys());
  expect(names.join('')).not.toContain(token);
  await closeTiles(url, 1006, second);
  expect(cacheMode(url)).toBe(2);
  await closeTiles(url, 4403);
  expect(root.dirs.size).toBe(1);
  expect(root.dirs.has(names[1])).toBeTrue();
  expect(saved.has(cacheKey(url))).toBeFalse();
});

test('hosted unpair and explicit clear delete stored pixels and remove the hint', async () => {
  await seed();
  saved.set('peek-machines', JSON.stringify([{ id: 'desk', host: 'desk.test', token }]));
  const hosted = await import('../src/hosted.ts?opfs-unpair');
  hosted.forget('desk');
  await until(() => !root.dirs.size);
  expect(cacheMode(url)).toBe(0);
  enableTiles(url);
  await clearTiles(url);
  expect(saved.has(cacheKey(url))).toBeFalse();
});

test('only persistent puts include the 64-bit key and truncated keys are rejected', () => {
  const data = new Uint8Array([4, 1, 0, 5, 0, 255, 31, 1, 0, 0, 0, 0, 0, 16, 50, 84, 118, 152, 186, 220, 254]);
  const { delta, nextOff } = parseCacheDelta(new DataView(data.buffer), 0);
  expect(nextOff).toBe(data.length);
  expect(delta.hits).toEqual([{ tile: 5, slot: 8191 }]);
  expect(delta.puts).toEqual(ops);
  expect(() => parseCacheDelta(new DataView(data.buffer, 0, data.length - 1), 0)).toThrow();
});
