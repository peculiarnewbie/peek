// Shared by the small classic script built for the machine page and the app.
// No Solid state, token writes, ACKs or reconnects before the app takes over.
import { FMT_JPEG, PROTOCOL } from './src/screen-protocol';
import type { Settings, StreamValues } from './src/settings';
import { store } from './src/util';
import { cacheMode } from './src/opfs-policy';

export const MON_KEY = 'mon-size:';
export function remembered(url: string) {
  const [w, h] = (store.get(MON_KEY + url) ?? '').split('x').map(Number);
  return w > 0 && h > 0 ? { w, h } : undefined;
}
export const machineUrl = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
export const hasPalette = () => typeof DecompressionStream === 'function';
export const hasCache = () => typeof OffscreenCanvas === 'function';
export const hasVideo = () => typeof VideoDecoder === 'function';

export function socketUrl(base: string, token: string, c: StreamValues & { mon: number }, scale: number,
                          visible: boolean, stat: boolean, extras = true, plugin = false) {
  const flag = (v: boolean) => v ? '1' : '0';
  const q = new URLSearchParams({
    v: String(PROTOCOL), token, q: c.quality, scale: String(scale), auto: flag(c.scale === 'auto'),
    fps: String(c.fps), soft: flag(c.soft), lossless: flag(c.lossless), mon: String(c.mon),
    vis: flag(visible), copy: flag(extras), strip: flag(extras), pal: flag(extras && hasPalette()),
    cache: flag(extras && hasCache()), webp: flag(extras), vid: flag(extras && hasVideo()), stat: flag(stat),
  });
  if (!plugin && extras && token && scale === 1) {
    const mode = cacheMode(base);
    if (mode) q.set('pcache', String(mode));
  }
  // Plugins use a page ticket and have no separate clipboard image route.
  if (plugin) { q.delete('token'); q.set('ticket', token); }
  else q.set('clipurl', '1');
  return `${base}?${q}`;
}

export function frameHeader(d: DataView) {
  return {
    seq: d.getUint32(1, true), W: d.getUint16(5, true), H: d.getUint16(7, true),
    n: d.getUint16(9, true), hostUs: d.getUint32(11, true), jpegQ: d.getUint8(15), flags: d.getUint8(16),
    off: 17,
  };
}

export function rectangle(d: DataView, off: number, flags: number) {
  const x = d.getUint16(off, true), y = d.getUint16(off + 2, true);
  const w = d.getUint16(off + 4, true), h = d.getUint16(off + 6, true);
  const format = flags & 8 ? d.getUint8(off + 8) : FMT_JPEG;
  off += flags & 8 ? 9 : 8;
  const len = d.getUint32(off, true);
  return { x, y, w, h, format, len, data: off + 4 };
}

interface BootScreen {
  effectiveScale: typeof import('./src/screen').effectiveScale;
  layout: () => void;
  resizeScreen: (w: number, h: number) => void;
  setBottomInset: (px: number) => void;
  cv: HTMLCanvasElement;
  stage: HTMLElement;
}

export function previewPacket(buf: ArrayBuffer, w: number, h: number) {
  const d = new DataView(buf);
  if (buf.byteLength < 29 || d.getUint8(0) !== 1) return;
  const { seq, W, H, n, hostUs, flags, off } = frameHeader(d);
  if (seq !== 1 || n !== 1 || flags !== 4 || hostUs !== 0 || !W || !H || W !== w || H !== h) return;
  const r = rectangle(d, off, flags);
  if (r.x || r.y || r.w !== W || r.h !== H || r.data + r.len !== buf.byteLength || r.len < 4) return;
  if (d.getUint16(r.data) !== 0xffd8 || d.getUint16(buf.byteLength - 2) !== 0xffd9) return;
  return new Blob([new Uint8Array(buf, r.data)], { type: 'image/jpeg' });
}

export interface EarlySocket {
  socket: WebSocket;
  started: number;
  inset: number;
  cancel: () => void;
  painted?: number;
  url: string;
  hide: () => void;
  adopt: (stage: HTMLElement, resize: BootScreen['resizeScreen']) => void;
  align: (screen: HTMLCanvasElement) => void;
  replay: () => void;
  // Reuse an in-progress or completed decode when the app draws packet one.
  preview?: { buf: ArrayBuffer; image: Promise<ImageBitmap> };
}

declare global {
  interface Window { peekBoot?: EarlySocket }
}

export function speculate(screen: BootScreen, defaults: Readonly<Settings>, clean: (v: unknown) => Partial<Settings>) {
  const get = store.get;
  const autoSleep = get('pause') !== '0';
  const paused = () => document.hidden || (autoSleep && !document.hasFocus());
  if (window !== top || paused() || location.hash.startsWith('#code=')) return;
  const token = location.hash.slice(1) || get('token');
  // Generated host and paired browser tokens. Leave custom tokens and
  // profiles needing legacy migration or repair to the ordinary login path.
  if (!token || !/^(?:[a-f0-9]{48}|[a-f0-9]{64})$/i.test(token)) return;
  const rawSettings = get('settings');
  let saved: any;
  if (rawSettings === null) {
    // Leave profiles with legacy keys to the app's migration path, but allow
    // default-profile users who have never customized settings to speculate.
    if (['q', 'scale', 'soft', 'lossless', 'fps', 'clipimg'].some(k => get(k) !== null)) return;
    saved = { all: {}, machines: {} };
  } else {
    saved = JSON.parse(rawSettings);
  }
  const object = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!object(saved?.all) || !object(saved.machines)) return;
  const layer = clean(saved.all);
  if (Object.keys(saved.all).some(k => !Object.hasOwn(layer, k)) ||
      (layer.quality && !['lowest', 'low', 'med', 'high'].includes(layer.quality))) return;
  const mon = Number(get('mon') ?? '0');
  if (!Number.isSafeInteger(mon) || mon < 0 || String(mon) !== (get('mon') ?? '0')) return;
  const c = { ...defaults, ...layer, mon };
  const base = machineUrl();
  const { stage, cv, layout } = screen;
  stage.id = 'early-stage';
  cv.id = 'early';
  cv.tabIndex = -1;
  cv.style.cssText = 'position:absolute;left:0;top:0;transform-origin:0 0;pointer-events:none';
  stage.style.cssText = 'position:fixed;inset:0 0 var(--bottom-inset,0px);pointer-events:none;visibility:hidden';
  stage.setAttribute('aria-hidden', 'true');
  // The touch dock initially shows its 38px text field, 6px padding on
  // either side and a 1px border. The mounted dock takes over on resize.
  let inset = 0;
  if (matchMedia('(pointer: coarse)').matches) {
    stage.style.paddingBottom = 'calc(51px + env(safe-area-inset-bottom))';
    document.documentElement.append(stage);
    inset = Math.round(parseFloat(getComputedStyle(stage).paddingBottom)) || 0;
    screen.setBottomInset(inset);
    stage.style.paddingBottom = '';
    stage.remove();
  }
  const scale = screen.effectiveScale(c.scale, remembered(base), 1);
  const stat = get('stats-record') !== '0' || ['open', 'folded'].includes(get('stats') ?? '');
  const url = socketUrl(base, token, c, scale, true, stat);
  const started = performance.now();
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const queue: (() => void)[] = [];
  let adopted = false, hidden = false, first = true, w = 0, h = 0;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const hide = () => {
    if (hidden) return;
    hidden = true;
    stage.remove();
    cv.remove();
    cv.width = cv.height = 0;
    removeEventListener('resize', layout);
    document.removeEventListener('fullscreenchange', layout);
  };
  const cancel = () => {
    hide();
    listeners.abort();
    clearTimeout(timer);
    if (!adopted) {
      if (inset) screen.setBottomInset(0);
      delete window.peekBoot;
      queue.length = 0;
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
      void early.preview?.image.then(b => b.close(), () => {});
    }
  };
  const pause = () => {
    if (!paused()) return;
    hide();
    if (!adopted && socket.readyState === WebSocket.OPEN) socket.send('{"t":"vis","v":false}');
  };
  const timer = setTimeout(cancel, 10000);
  addEventListener('pagehide', cancel, options);
  addEventListener('hashchange', cancel, options);
  addEventListener('blur', pause, options);
  document.addEventListener('visibilitychange', pause, options);
  addEventListener('resize', layout);
  document.addEventListener('fullscreenchange', layout);
  const early: EarlySocket = window.peekBoot = {
    socket, started, inset, url, hide, cancel,
    adopt(real, resize) {
      adopted = true;
      listeners.abort();
      clearTimeout(timer);
      removeEventListener('resize', layout);
      document.removeEventListener('fullscreenchange', layout);
      stage.remove();
      if (hidden || early.painted === undefined || paused()) { hide(); return; }
      resize(w, h);
      real.append(cv);
    },
    align(real) {
      if (hidden) return;
      cv.style.width = real.style.width;
      cv.style.height = real.style.height;
      cv.style.transform = real.style.transform;
    },
    replay() { for (const deliver of queue.splice(0)) deliver(); },
  };
  socket.onopen = e => { queue.push(() => socket.onopen?.(e)); pause(); };
  socket.onclose = e => { queue.push(() => socket.onclose?.(e)); hide(); };
  socket.onerror = hide;
  socket.onmessage = e => {
    queue.push(() => socket.onmessage?.(e));
    if (hidden || paused()) { hide(); return; }
    if (typeof e.data === 'string') {
      const msg = JSON.parse(e.data);
      if (msg.t === 'blocked' && msg.v) hide();
      if (msg.t === 'hello') {
        const m = msg.monitors[mon];
        if (w || msg.mon !== mon || !m) { hide(); return; }
        w = Math.ceil(m.w / scale);
        h = Math.ceil(m.h / scale);
      }
      return;
    }
    if (!first || !(e.data instanceof ArrayBuffer) || typeof createImageBitmap !== 'function') return;
    first = false;
    const blob = previewPacket(e.data, w, h);
    if (!blob) return;
    const image = createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    early.preview = { buf: e.data, image };
    void image.then(bm => {
      if (hidden || paused() || adopted || socket.readyState !== WebSocket.OPEN) return;
      screen.resizeScreen(w, h);
      cv.getContext('2d', { alpha: false })!.drawImage(bm, 0, 0, w, h);
      stage.style.visibility = 'visible';
      (document.body ?? document.documentElement).append(stage);
      early.painted = performance.now();
    }).catch(hide);
  };
}
