import { beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { bootPage } from '../build-boot.mjs';
import { previewPacket, socketUrl, type EarlySocket } from '../boot-script';
import { first, recordFirst } from '../src/stats';

// Exercise the actual classic script, including the generated settings,
// screen geometry and protocol helpers, without the app's module mocks.
let script: string;
beforeAll(async () => {
  const page = (await bootPage(readFileSync('machine/index.html', 'utf8'))).toString();
  script = /<script>([\s\S]*?)<\/script>/.exec(page)![1];
  expect(page.indexOf(script)).toBeLessThan(page.indexOf('<script type="module"'));
  expect(page).not.toContain('data:image/jpeg');
});

class Element {
  style: Record<string, any> = { setProperty: (k: string, v: string) => { this.style[k] = v; } };
  parent: Element | null = null;
  id = '';
  width = 0;
  height = 0;
  setAttribute() {}
  getContext() { return { drawImage() {} }; }
  append(el: Element) { el.parent = this; }
  remove() { this.parent = null; }
}

class Socket {
  static OPEN = 1;
  readyState = 0;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string | ArrayBuffer }) => void;
  onclose?: (e: { code: number }) => void;
  constructor(public url: string) {}
  open() { this.readyState = 1; this.onopen?.(); }
  close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
  message(data: string | ArrayBuffer) { this.onmessage?.({ data }); }
  send(data: string) { this.sent.push(data); }
}

const token = 'ab'.repeat(24);
const base = 'wss://desk.test:9320/ws';
const values = { quality: 'low', scale: 'auto', soft: true, fps: 30, lossless: false } as const;
const settings = JSON.stringify({ all: values, machines: { other: { quality: 'high' } } });
const hello = JSON.stringify({ t: 'hello', mon: 1, monitors: [{ w: 640, h: 480 }, { w: 1200, h: 800 }] });

function load(overrides: Record<string, string | null> = {}, hash = '', touch = false, hidden = false) {
  const storage: Record<string, string | null> = {
    token, settings, mon: '1', 'stats-record': '0', stats: 'folded', ['mon-size:' + base]: '1200x800', ...overrides,
  };
  const sockets: Socket[] = [], elements: Element[] = [];
  const events = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    documentElement: new Element(), hasFocus: () => true, hidden,
    createElement() { const el = new Element(); elements.push(el); return el; },
  });
  let now = 30;
  const env: any = {
    document, location: { protocol: 'https:', host: 'desk.test:9320', hash },
    performance: { now: () => now }, innerWidth: 1000, innerHeight: 600, devicePixelRatio: 1,
    localStorage: { getItem: (key: string) => storage[key.slice(5)] ?? null },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    setTimeout: () => 1, clearTimeout() {}, matchMedia: () => ({ matches: touch }),
    getComputedStyle: () => ({ paddingBottom: '51px' }),
    WebSocket: class extends Socket { constructor(url: string) { super(url); sockets.push(this); } },
    createImageBitmap: async () => ({ width: 300, height: 200, close() {} }),
    AbortController, URLSearchParams, DecompressionStream, Blob, ArrayBuffer, DataView, Uint8Array,
  };
  env.window = env.top = env;
  runInNewContext(script, env);
  now = 74;
  return { sockets, document, events, env, boot: env.peekBoot as EarlySocket | undefined, cv: elements.find(e => e.id === 'early') };
}

function packet() {
  const buf = new ArrayBuffer(33), d = new DataView(buf);
  d.setUint8(0, 1);
  d.setUint32(1, 1, true);
  d.setUint16(5, 1200, true);
  d.setUint16(7, 800, true);
  d.setUint16(9, 1, true);
  d.setUint8(15, 50);
  d.setUint8(16, 4);
  d.setUint16(21, 1200, true);
  d.setUint16(23, 800, true);
  d.setUint32(25, 4, true);
  d.setUint32(29, 0xffd8ffd9);
  return buf;
}

test('the head and app use one URL, including the monitor, dock inset, flags and stats', () => {
  for (const touch of [false, true]) {
    const { sockets, boot } = load({}, '', touch);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe(socketUrl(base, token, { ...values, mon: 1 }, touch ? 2 : 1, true, true));
    expect(boot?.socket).toBe(sockets[0]);
    boot?.cancel();
  }
  const paired = 'fa'.repeat(32);
  const { sockets } = load({ stats: 'off' }, '#' + paired);
  expect(sockets[0].url).toBe(socketUrl(base, paired, { ...values, mon: 1 }, 1, true, false));
});

test('missing, legacy and malformed profiles, pairing and background loads do not speculate', () => {
  for (const input of [
    { token: null }, { token: '' }, { token: 'corrupt' }, { settings: null, q: 'low', scale: '2' },
    { settings: 'bad JSON' }, { settings: '{}' }, { settings: '{"all":[],"machines":{}}' },
    { settings: '{"all":{"fps":-2},"machines":{}}' }, { mon: '1.5' }, { mon: '-1' },
  ]) expect(load(input).sockets).toHaveLength(0);
  expect(load({}, '#code=abc').sockets).toHaveLength(0);
  expect(load({}, '', false, true).sockets).toHaveLength(0);
});

test('default-profile users with no saved settings speculate, and cancel clears bottom inset', () => {
  const { sockets, boot, document } = load({ settings: null, mon: null, stats: null, 'stats-record': null }, '', true);
  expect(sockets).toHaveLength(1);
  expect(boot?.inset).toBe(51);
  expect(document.documentElement.style['--bottom-inset']).toBe('51px');
  boot!.cancel();
  expect(document.documentElement.style['--bottom-inset']).toBe('0px');
});

test('only a complete sequence-one cached JPEG of the announced canvas is paintable', () => {
  expect(previewPacket(packet(), 1200, 800)?.size).toBe(4);
  expect(previewPacket(packet(), 600, 400)).toBeUndefined();
  for (const index of [0, 1, 5, 7, 9, 11, 16, 17, 21, 23, 25, 29, 32]) {
    const buf = packet();
    new Uint8Array(buf)[index] ^= 1;
    expect(previewPacket(buf, 1200, 800)).toBeUndefined();
  }
  expect(previewPacket(packet().slice(0, 23), 1200, 800)).toBeUndefined();
});

test('a painted preview follows portrait resize and moves under the live stage until draw', async () => {
  const { sockets: [sock], cv, boot, events, env } = load();
  sock.open();
  sock.message(hello);
  sock.message(packet());
  await Bun.sleep(0);
  expect(boot?.painted).toBe(74);
  expect(cv?.style.cssText).toContain('pointer-events:none');
  expect(cv?.style.width).toBe('900px');
  env.innerWidth = 400; env.innerHeight = 900;
  events.dispatchEvent(new Event('resize'));
  expect(cv?.style.width).toBe('400px');
  expect(cv?.style.height).toBe('266px');
  expect(cv?.style.transform).toBe('translate(0px, 317px) scale(1)');
  const stage = new Element();
  boot!.adopt(stage as any, (w, h) => expect([w, h]).toEqual([1200, 800]));
  boot!.align({ style: { width: '400px', height: '266px', transform: 'translate(-50px, 10px) scale(2)' } } as any);
  expect(cv?.parent).toBe(stage);
  expect(cv?.style.transform).toBe('translate(-50px, 10px) scale(2)');
  recordFirst(boot!.started, true, 115, boot!.painted);
  expect(first).toEqual({ connect: 44, page: 74, boot: 74, live: 115 });
  boot!.hide();
  expect(cv?.parent).toBeNull();
  recordFirst(120, false, 135);
  expect(first).toEqual({ connect: 15, page: null, boot: null, live: 135 });
});

test('adoption replays open, hello, frames and auth close in order, exactly once', () => {
  const { sockets, boot } = load();
  const sock = sockets[0];
  const one = packet(), two = packet();
  sock.open(); sock.message(hello); sock.message(one); sock.message(two); sock.close(4403);
  const seen: unknown[] = [];
  boot!.adopt(new Element() as any, () => {});
  sock.onopen = () => seen.push('open');
  sock.onmessage = e => seen.push(e.data);
  sock.onclose = e => seen.push(e.code);
  boot!.replay();
  boot!.replay();
  expect(seen).toEqual(['open', hello, one, two, 4403]);
  expect(sockets).toHaveLength(1);
});

test('hide, a changed monitor, pagehide or close cancels a pending paint', async () => {
  for (const what of ['hidden', 'monitor', 'pagehide', 'close']) {
    const { sockets: [sock], cv, boot, document, events } = load();
    sock.open(); sock.message(hello); sock.message(packet());
    if (what === 'hidden') {
      document.hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(sock.sent).toEqual(['{"t":"vis","v":false}']);
    }
    if (what === 'monitor') sock.message(hello.replace('"mon":1', '"mon":0'));
    if (what === 'pagehide') events.dispatchEvent(new Event('pagehide'));
    if (what === 'close') sock.close();
    await Bun.sleep(0);
    expect(boot?.painted).toBeUndefined();
    expect(cv?.parent).toBeNull();
  }
});
