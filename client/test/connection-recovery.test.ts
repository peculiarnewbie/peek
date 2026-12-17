import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

// connection.ts with its browser surroundings faked: sockets, image decoding,
// the screen canvas and the tile atlas's OffscreenCanvas. Modules other test
// files load for real (statlog, util, views) stay real here: a module mocked
// in one file is mocked for the whole run, with the export names of the first
// file to mock it. So the `hosted` mock here and in views.test.ts name the same exports.

type Op = string;
const ops: Op[] = [];
let throwOnDraw: string | null = null;
let ctxLost = false;

class FakeBitmap {
  closed = false;
  constructor(public id: string, public width: number) {}
  close() { this.closed = true; }
}
const bitmaps: FakeBitmap[] = [];

const cv = Object.assign(new EventTarget(), { width: 16, height: 9, style: {} as Record<string, string> });
const stage = new EventTarget();
const view = { z: 1 };
const viewChanges: (() => void)[] = [];
const animationFrames: FrameRequestCallback[] = [];
let monitors: { w: number; h: number }[] = [];
function flushFrames() {
  for (const draw of animationFrames.splice(0)) draw(performance.now());
}
function pointer(type: string, pointerId: number, pointerType = 'touch', buttons = 1, isPrimary = true) {
  const event = Object.assign(new Event(type), { pointerId, pointerType, buttons, isPrimary });
  if (type === 'pointerdown') stage.dispatchEvent(event);
  else dispatchEvent(event);
}
const ctx = {
  drawImage(src: unknown, ...args: number[]) {
    if (src instanceof FakeBitmap) {
      if (throwOnDraw === src.id) throw new Error('draw failed');
      ops.push(`img ${src.id}`);
    } else if (src === cv) ops.push(`copy ${args.slice(0, 4).join(',')}`);
    else ops.push('recall');
  },
  clearRect() {},
  isContextLost: () => ctxLost,
};

const { first } = await import('../src/stats');
mock.module('../src/screen', () => ({
  cv, ctx, stage, view, effectiveScale: () => 1, onViewChange: (f: () => void) => viewChanges.push(f),
  areaW: () => 16, areaH: () => 9, shownRect: () => ({ left: 0, top: 0, width: 16 * view.z, height: 9 * view.z }),
  resizeScreen: (w: number, h: number) => { if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; ops.push(`resize ${w}x${h}`); } },
}));
mock.module('../src/state', () => ({
  active: () => true, cfg: { quality: 'med', scale: 1, fps: 60, soft: false, lossless: true, mon: 0, clipImages: false },
  keepRecord: () => true, live: () => false, monitors: () => monitors, setBlocked: () => {}, setCfg: () => {},
  setClipboardOn: () => {}, setLive: () => {}, setMessage: () => {}, setMonitors: (m: typeof monitors) => { monitors = m; }, setSasReply: () => {},
  setSentScale: () => {}, setViewOnly: () => {}, sleeping: () => false, statsMode: () => 'off', tabHidden: () => false,
  viewOnly: () => false, wantImages: () => false,
}));
mock.module('../src/hosted', () => ({
  BLOCKED_HELP: '', HOSTED: false, current: () => ({ host: 'desk.test', token: 't', name: 'Desk' }),
  localAccess: () => 'granted', requestRepair: () => {},
  machines: () => [], reach: {}, updateMachine: () => {}, about: async () => null, learn: () => {},
}));
mock.module('../src/pair-here', () => ({
  codeInUrl: () => '', pairFromHash: () => {}, pairHooks: {}, setPairError: () => {}, setPairing: () => {},
}));
mock.module('../src/plugin-mode', () => ({ SCREEN_PLUGIN: false }));

class FakeSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = 0;
  binaryType = '';
  sent: string[] = [];
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor(public url: string) { sockets.push(this); }
  send(d: string) { this.sent.push(d); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  hello(viewport?: number) {
    this.onmessage?.({ data: JSON.stringify({ t: 'hello', monitors: [{ w: 128, h: 64 }], mon: 0, viewOnly: true, clipboard: false, viewport }) });
  }
  frame(buf: ArrayBuffer) { this.onmessage?.({ data: buf }); }
  acks() { return this.sent.map(s => JSON.parse(s)).filter(m => m.t === 'ack').map(m => m.s as number); }
  hints() { return this.sent.map(s => JSON.parse(s)).filter(m => m.t === 'viewport'); }
}
const sockets: FakeSocket[] = [];

/** Image decodes in the order they were started, finished by the test. */
const decodes: { id: string; resolve: () => void; reject: () => void }[] = [];
async function fakeCreateImageBitmap(blob: Blob) {
  const id = new TextDecoder().decode(await blob.arrayBuffer());
  return new Promise<FakeBitmap>((resolve, reject) => {
    decodes.push({
      id,
      resolve: () => { const bm = new FakeBitmap(id, 64); bitmaps.push(bm); resolve(bm); },
      reject: () => reject(new Error(`bad image ${id}`)),
    });
  });
}

const atlases: (EventTarget & { width: number; height: number })[] = [];
let atlasLost = false;
class FakeOffscreenCanvas extends EventTarget {
  constructor(public width: number, public height: number) { super(); atlases.push(this); }
  getContext() { return { drawImage: () => { ops.push('put'); }, isContextLost: () => atlasLost }; }
}

const original = {
  WebSocket: globalThis.WebSocket, createImageBitmap: (globalThis as Record<string, unknown>).createImageBitmap,
  OffscreenCanvas: (globalThis as Record<string, unknown>).OffscreenCanvas, now: performance.now,
  consoleError: console.error, localStorage: globalThis.localStorage, document: globalThis.document,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  window: globalThis.window, location: globalThis.location, screen: globalThis.screen,
  devicePixelRatio: globalThis.devicePixelRatio, innerWidth: globalThis.innerWidth, innerHeight: globalThis.innerHeight,
};
const saved = new Map<string, string>();
Object.assign(globalThis, {
  window: {}, location: { protocol: 'https:', host: 'desk.test', hash: '' }, screen: { width: 16, height: 9 },
  devicePixelRatio: 1, innerWidth: 16, innerHeight: 9,
  WebSocket: FakeSocket, createImageBitmap: fakeCreateImageBitmap, OffscreenCanvas: FakeOffscreenCanvas,
  localStorage: original.localStorage ?? {
    getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v),
    removeItem: (k: string) => saved.delete(k),
  },
  document: original.document ?? { hidden: false },
  requestAnimationFrame: (draw: FrameRequestCallback) => animationFrames.push(draw),
});
// Each test starts well after the last one's recoveries.
let skew = 0;
performance.now = () => original.now.call(performance) + skew;
console.error = () => {};

const { connect, connectionState, disconnect, onFirstFrame, sendCfg } = await import('../src/connection');
const { cfg } = await import('../src/state');
const { setRecording, snapshot } = await import('../src/statlog');

afterAll(() => {
  disconnect();
  Object.assign(globalThis, original);
  performance.now = original.now;
  console.error = original.consoleError;
});

const FLAG_COPY = 16, FLAG_CACHE = 32;
interface Rect { id: string }
interface FrameSpec {
  seq: number; w?: number; h?: number; rects?: Rect[];
  copies?: number[][]; hits?: [number, number][]; puts?: [number, number][]; truncate?: boolean;
}
/** A frame as the host sends it: lossless WebP rectangles whose bytes name them. */
function frame({ seq, w = 128, h = 64, rects = [], copies, hits, puts, truncate }: FrameSpec): ArrayBuffer {
  const bytes: number[] = [];
  const u8 = (v: number) => bytes.push(v & 255);
  const u16 = (v: number) => { u8(v); u8(v >> 8); };
  const u32 = (v: number) => { u16(v); u16(v >>> 16); };
  const cache = hits || puts;
  u8(1); u32(seq); u16(w); u16(h); u16(rects.length); u32(0); u8(80);
  u8(2 | 8 | (copies ? FLAG_COPY : 0) | (cache ? FLAG_CACHE : 0));
  if (copies) { u16(copies.length); for (const c of copies) c.forEach(u16); }
  if (cache) {
    u8(0);
    u16(hits?.length ?? 0); for (const [t, s] of hits ?? []) { u16(t); u16(s); }
    u16(puts?.length ?? 0); for (const [t, s] of puts ?? []) { u16(t); u16(s); }
  }
  for (const r of rects) {
    const body = new TextEncoder().encode(r.id);
    u16(0); u16(0); u16(64); u16(64); u8(1); u32(body.length);
    bytes.push(...body);
  }
  const out = Uint8Array.from(bytes);
  return (truncate ? out.slice(0, out.length - 2) : out).buffer;
}

const settle = () => new Promise(r => setTimeout(r, 5));
const decode = async (id: string, ok = true) => {
  for (let i = 0; i < 20 && !decodes.some(d => d.id === id); i++) await settle();
  const d = decodes.find(d => d.id === id);
  if (!d) throw new Error(`no decode of ${id}`);
  if (ok) d.resolve(); else d.reject();
  await settle();
};
const live = () => sockets[sockets.length - 1];
const recoveries = () => snapshot({ machine: '', settings: {}, canvas: { w: 0, h: 0 } }).events
  .filter(e => e.e === 'recover').map(({ e, at: _, ...data }) => ({ e, data }));

beforeEach(() => {
  skew += 60000;
  setRecording(false);
  setRecording(true);
  ops.length = decodes.length = bitmaps.length = sockets.length = atlases.length = 0;
  throwOnDraw = null;
  ctxLost = atlasLost = false;
  first.connect = first.page = null;
  cv.width = 16;
  cv.height = 9;
  view.z = 1;
  animationFrames.length = 0;
  connect();
  live().open();
});
afterEach(() => disconnect());

describe('speculative connection', () => {
  test('a scale mismatch reconciles on the existing socket and the overlay lasts through draw', async () => {
    const url = live().url.replace('scale=1', 'scale=2');
    disconnect();
    sockets.length = 0;
    const sock = new FakeSocket(url);
    const started = performance.now() - 100;
    const buf = frame({ seq: 1, rects: [{ id: 'first' }] });
    const bitmap = new FakeBitmap('boot', 64);
    window.peekBoot = {
      socket: sock as unknown as WebSocket, url, started, inset: 0, painted: started + 40,
      adopt: () => ops.push('adopt'), align() {}, hide: () => ops.push('hide'),
      cancel: () => { throw new Error('unexpected second socket'); },
      preview: { buf, image: Promise.resolve(bitmap as unknown as ImageBitmap) },
      replay() { sock.open(); sock.hello(); sock.frame(buf); sock.frame(frame({ seq: 2, rects: [{ id: 'sharp' }] })); },
    };
    connect();
    expect(window.peekBoot).toBeUndefined();
    expect(ops).toEqual(['adopt']);
    expect(sockets).toHaveLength(1);
    expect(sock.sent.map(m => JSON.parse(m)).find(m => m.t === 'cfg').scale).toBe(1);
    await decode('sharp');
    expect(decodes.map(d => d.id)).toEqual(['sharp']);
    expect(ops).toEqual(['adopt', 'resize 128x64', 'img boot', 'hide', 'img sharp']);
    expect(bitmap.closed).toBeTrue();
    expect(sock.acks()).toEqual([1, 2]);
    expect(first.connect).toBe(40);
    expect(first.page).toBe(started + 40);
    expect(first.live!).toBeGreaterThanOrEqual(started + 100);
  });

  test('a buffered 4403 follows the ordinary login path without opening another socket', () => {
    const url = live().url;
    disconnect();
    sockets.length = 0;
    const sock = new FakeSocket(url);
    window.peekBoot = {
      socket: sock as unknown as WebSocket, url, started: 0, inset: 0,
      adopt() {}, align() {}, hide() {}, cancel() {},
      replay() { sock.open(); sock.close(); sock.onclose?.({ code: 4403 }); },
    };
    connect();
    expect(connectionState().kind).toBe('auth_failed');
    expect(sockets).toHaveLength(1);
  });
});

describe('frames that draw', () => {
  test('draw in socket order, then acknowledge, close their images and count the first frame', async () => {
    let firsts = 0;
    onFirstFrame(() => firsts++);
    const sock = live();
    sock.frame(frame({ seq: 1, rects: [{ id: 'a' }, { id: 'b' }] }));
    sock.frame(frame({ seq: 2, rects: [{ id: 'c' }] }));
    await decode('c');
    await decode('b');
    expect(ops).toEqual([]);
    await decode('a');
    expect(ops).toEqual(['resize 128x64', 'img a', 'img b', 'img c']);
    expect(sock.acks()).toEqual([1, 2]);
    expect(bitmaps.every(b => b.closed)).toBe(true);
    expect(firsts).toBe(1);
    expect(first.connect).not.toBeNull();
    expect(sockets.length).toBe(1);
    expect(recoveries()).toEqual([]);
  });
});

describe('viewport negotiation and pointer events', () => {
  test('no hints at fit, then the first pinch and a two-finger cancel', async () => {
    const sock = live();
    sock.hello(2);
    for (const seq of [1, 2, 3]) sock.frame(frame({ seq }));
    await settle();
    expect(sock.acks()).toEqual([1, 2, 3]);
    expect(animationFrames.length).toBe(1);
    flushFrames();
    expect(sock.hints()).toEqual([]);

    pointer('pointerdown', 1);
    pointer('pointerdown', 2, 'touch', 1, false);
    pointer('pointermove', 2);
    view.z = 2;
    for (const change of viewChanges) change();
    flushFrames();
    expect(sock.hints().map(h => h.drag)).toEqual([true]);
    pointer('pointercancel', 1);
    pointer('lostpointercapture', 1);
    expect(sock.hints().map(h => h.drag)).toEqual([true]);
    pointer('pointercancel', 2);
    expect(sock.hints().map(h => h.drag)).toEqual([true, false]);
  });

  test('pointer observation starts after first-frame reporting', async () => {
    const sock = live();
    view.z = 2;
    sock.hello(2);
    onFirstFrame(() => pointer('pointerdown', 1));
    sock.frame(frame({ seq: 1 }));
    await settle();
    pointer('pointermove', 1);
    flushFrames();
    expect(sock.hints().map(h => h.drag)).toEqual([false]);
  });

  test('a pending decode cannot activate a later hello, and absent or zero offers disable hints', async () => {
    const sock = live();
    view.z = 2;
    sock.hello(2);
    sock.frame(frame({ seq: 1, rects: [{ id: 'old' }] }));
    sock.hello(1);
    await decode('old');
    expect(sock.acks()).toEqual([1]);
    expect(animationFrames.length).toBe(0);
    sock.frame(frame({ seq: 2 }));
    await settle();
    flushFrames();
    expect(sock.hints().map(h => h.drag)).toEqual([false]);
    for (const offer of [undefined, 0]) {
      sock.hello(offer);
      sock.frame(frame({ seq: 3 }));
      await settle();
      expect(animationFrames.length).toBe(0);
    }
    expect(sock.hints().length).toBe(1);
  });

  test('lost capture and zero-button mouse or pen moves immediately end a drag', async () => {
    const sock = live();
    view.z = 2;
    sock.hello(2);
    sock.frame(frame({ seq: 1 }));
    await settle();
    flushFrames();
    for (const type of ['touch', 'mouse', 'pen']) {
      pointer('pointerdown', 1, type);
      pointer('pointermove', 1, type);
      flushFrames();
      expect(sock.hints().at(-1).drag).toBe(true);
      if (type === 'touch') pointer('lostpointercapture', 1);
      else pointer('pointermove', 1, type, 0);
      expect(sock.hints().at(-1).drag).toBe(false);
      pointer('pointerup', 1, type);
      pointer('lostpointercapture', 1, type);
    }
    expect(sock.hints().map(h => h.drag)).toEqual([false, true, false, true, false, true, false]);
  });
});

describe('a frame that fails', () => {
  test('after an early copy, a bad decode is not acknowledged, and the frame queued behind it is not drawn', async () => {
    let firsts = 0;
    onFirstFrame(() => firsts++);
    const sock = live();
    sock.frame(frame({ seq: 1, rects: [{ id: 'base' }] }));
    await decode('base');
    expect(sock.acks()).toEqual([1]);
    expect(firsts).toBe(1);

    sock.frame(frame({ seq: 2, copies: [[0, 10, 0, 0, 128, 54]], rects: [{ id: 'bad' }, { id: 'good' }] }));
    sock.frame(frame({ seq: 3, rects: [{ id: 'later' }] }));
    await settle();
    expect(ops).toContain('copy 0,10,128,54');
    await decode('good');
    await decode('later');
    await decode('bad', false);
    expect(sock.acks()).toEqual([1]);
    expect(ops).not.toContain('img good');
    expect(ops).not.toContain('img later');
    expect(sock.readyState).toBe(FakeSocket.CLOSED);
    expect(sock.onmessage).toBeNull();
    expect(bitmaps.every(b => b.closed)).toBe(true);
    expect(recoveries().map(e => e.data.delay)).toEqual([0]);

    // The next socket starts from a fresh picture and acknowledges again.
    expect(sockets.length).toBe(2);
    const next = live();
    next.open();
    next.frame(frame({ seq: 1, rects: [{ id: 'fresh' }] }));
    await decode('fresh');
    expect(next.acks()).toEqual([1]);
    expect(ops[ops.length - 1]).toBe('img fresh');
    expect(firsts).toBe(1);
  });

  test('a first frame that fails keeps the first-frame callback and clock for the fresh one', async () => {
    let firsts = 0;
    onFirstFrame(() => firsts++);
    const sock = live();
    sock.frame(frame({ seq: 1, rects: [{ id: 'bad' }] }));
    await new Promise(r => setTimeout(r, 30));
    await decode('bad', false);
    expect(firsts).toBe(0);
    expect(first.connect).toBeNull();
    const next = live();
    expect(next).not.toBe(sock);
    next.open();
    next.frame(frame({ seq: 1, rects: [{ id: 'fresh' }] }));
    await decode('fresh');
    expect(firsts).toBe(1);
    expect(first.connect!).toBeGreaterThanOrEqual(30);
  });

  test('a draw that throws is not acknowledged and releases its images', async () => {
    const sock = live();
    throwOnDraw = 'a';
    sock.frame(frame({ seq: 1, rects: [{ id: 'a' }, { id: 'b' }] }));
    await decode('a');
    await decode('b');
    expect(sock.acks()).toEqual([]);
    expect(bitmaps.length).toBe(2);
    expect(bitmaps.every(b => b.closed)).toBe(true);
    expect(sockets.length).toBe(2);
  });

  test('a frame that cannot be read is not acknowledged, and nothing after it is drawn', async () => {
    const sock = live();
    sock.frame(frame({ seq: 1, rects: [{ id: 'ok' }] }));
    sock.frame(frame({ seq: 2, rects: [{ id: 'cut' }], truncate: true }));
    sock.frame(frame({ seq: 3, rects: [{ id: 'after' }] }));
    await decode('ok');
    await settle();
    expect(sock.acks()).toEqual([]);
    expect(ops).toEqual([]);
    expect(decodes.map(d => d.id)).toEqual(['ok']);
    expect(bitmaps.every(b => b.closed)).toBe(true);
    expect(recoveries().length).toBe(1);
  });

  test('a lost canvas stops drawing and acknowledging until a fresh picture', async () => {
    const sock = live();
    sock.frame(frame({ seq: 1, rects: [{ id: 'a' }] }));
    await decode('a');
    sock.frame(frame({ seq: 2, rects: [{ id: 'queued' }] }));
    cv.dispatchEvent(new Event('contextlost'));
    await decode('queued');
    expect(sock.acks()).toEqual([1]);
    expect(ops).not.toContain('img queued');
    expect(bitmaps.every(b => b.closed)).toBe(true);
    cv.dispatchEvent(new Event('contextrestored'));
    const next = live();
    expect(next).not.toBe(sock);
    next.open();
    next.frame(frame({ seq: 1, rects: [{ id: 'fresh' }] }));
    await decode('fresh');
    expect(next.acks()).toEqual([1]);
  });

  test('a canvas lost before its event fires is not acknowledged', async () => {
    const sock = live();
    ctxLost = true;
    sock.frame(frame({ seq: 1, rects: [{ id: 'a' }] }));
    await decode('a');
    expect(sock.acks()).toEqual([]);
    expect(recoveries().length).toBe(1);
  });
});

describe('the tile atlas', () => {
  test('stores, then recalls, and a recall of nothing stored fails', async () => {
    const sock = live();
    sock.frame(frame({ seq: 1, rects: [{ id: 'a' }], puts: [[0, 0]] }));
    await decode('a');
    sock.frame(frame({ seq: 2, hits: [[1, 0]] }));
    await settle();
    expect(ops).toEqual(['resize 128x64', 'img a', 'put', 'recall']);
    expect(sock.acks()).toEqual([1, 2]);

    // A new socket's atlas is empty: a recall there means it lost track.
    disconnect();
    connect();
    const next = live();
    next.open();
    next.frame(frame({ seq: 1, hits: [[0, 0]] }));
    await settle();
    expect(next.acks()).toEqual([]);
    expect(recoveries().length).toBe(1);
  });

  test('losing its context stops the socket that relies on it', async () => {
    const sock = live();
    sock.frame(frame({ seq: 1, rects: [{ id: 'a' }], puts: [[0, 0]] }));
    await decode('a');
    expect(atlases.length).toBe(1);
    sock.frame(frame({ seq: 2, rects: [{ id: 'b' }] }));
    atlases[0].dispatchEvent(new Event('contextlost'));
    await decode('b');
    expect(sock.acks()).toEqual([1]);
    expect(ops).not.toContain('img b');
    expect(atlases[0].width).toBe(0);
    expect(sockets.length).toBe(2);
  });

  test('a store into a lost atlas is not acknowledged', async () => {
    const sock = live();
    sock.frame(frame({ seq: 1, rects: [{ id: 'a' }], puts: [[0, 0]] }));
    await decode('a');
    atlasLost = true;
    sock.frame(frame({ seq: 2, rects: [{ id: 'b' }], puts: [[0, 1]] }));
    await decode('b');
    expect(sock.acks()).toEqual([1]);
    expect(recoveries().length).toBe(1);
  });
});

describe('races and repeats', () => {
  test('frames of a replaced socket are neither drawn nor acknowledged, and do not recover', async () => {
    const sock = live();
    sock.frame(frame({ seq: 1, rects: [{ id: 'old' }] }));
    connect();
    const next = live();
    next.open();
    await decode('old');
    expect(sock.acks()).toEqual([]);
    expect(ops).toEqual([]);
    expect(bitmaps[0].closed).toBe(true);
    expect(recoveries()).toEqual([]);
    expect(sockets.length).toBe(2);
  });

  test('failing again soon waits longer each time, and a disconnect cancels the wait', async () => {
    live().frame(frame({ seq: 1, rects: [{ id: 'x1' }] }));
    await decode('x1', false);
    expect(sockets.length).toBe(2);
    expect(new URL(live().url).searchParams.get('cache')).toBe('1');

    live().open();
    live().frame(frame({ seq: 1, rects: [{ id: 'x2' }] }));
    await decode('x2', false);
    expect(sockets.length).toBe(2);
    await new Promise(r => setTimeout(r, 270));
    expect(sockets.length).toBe(3);

    live().open();
    // A repeated failure negotiates a simpler fresh frame. A settings
    // update must not turn these features back on behind the viewer.
    const params = new URL(live().url).searchParams;
    view.z = 2;
    live().hello(2);
    live().frame(frame({ seq: 1 }));
    await settle();
    expect(live().acks()).toEqual([1]);
    expect(animationFrames.length).toBe(0);
    sendCfg({ ...cfg, lossless: true });
    expect(live().hints()).toEqual([]);
    const update = JSON.parse(live().sent.at(-1)!);
    for (const feature of ['cache', 'copy', 'strip', 'pal', 'webp']) {
      expect(params.get(feature)).toBe('0');
      expect(update[feature]).toBe(false);
    }
    expect(update.lossless).toBe(true);
    live().frame(frame({ seq: 2, rects: [{ id: 'x3' }] }));
    await decode('x3', false);
    expect(recoveries().map(e => e.data.delay)).toEqual([0, 250, 500]);
    disconnect();
    await new Promise(r => setTimeout(r, 520));
    expect(sockets.length).toBe(3);
    connect();
    expect(new URL(live().url).searchParams.get('cache')).toBe('1');
    live().open();
    live().hello(2);
    live().frame(frame({ seq: 1 }));
    await settle();
    flushFrames();
    expect(live().hints().length).toBe(1);
  });

  test('a failure long after the last one starts again at once', async () => {
    live().frame(frame({ seq: 1, rects: [{ id: 'y1' }] }));
    await decode('y1', false);
    skew += 20000;
    live().open();
    live().frame(frame({ seq: 1, rects: [{ id: 'y2' }] }));
    await decode('y2', false);
    expect(recoveries().map(e => e.data.delay)).toEqual([0, 0]);
    expect(sockets.length).toBe(3);
  });
});
