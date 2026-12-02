import { SCREEN_PLUGIN } from './plugin-mode';
// The WebSocket to the host: connecting, reconnecting, decoding frames.
import {
  active, cfg, setBlocked, setCfg, setClipboardOn, setLive, setMessage, setMonitors, setViewOnly,
  statsMode, viewOnly, wantImages, type Monitor,
} from './state';
import { countIn, countOut, first, ping, S, tick } from './stats';
import { cv, ctx, resizeScreen } from './screen';
import { BLOCKED_HELP, current, HOSTED, localAccess, requestRepair } from './hosted';
import { store } from './util';
import { dropPages, fromProvider } from './views';
import type { PairOffer } from './components/PairDevice';
import { codeInUrl, pairFromHash, pairHooks, setPairError, setPairing } from './pair-here';

/** Must match the host's wire format version. */
const PROTOCOL = 4;
// Close codes from the host (server.rs).
const CLOSE_BAD_ORIGIN = 4401;
const CLOSE_BAD_TOKEN = 4403;
const CLOSE_OUTDATED = 4426;

export type ConnectionState =
  | { kind: 'idle' }
  | { kind: 'pairing' }
  | { kind: 'connecting'; url: string }
  | { kind: 'open'; url: string }
  | { kind: 'reconnecting'; attempt: number; delayMs: number }
  | { kind: 'auth_failed' }
  | { kind: 'origin_rejected' }
  | { kind: 'outdated' };

let connState: ConnectionState = { kind: 'idle' };
export function connectionState(): ConnectionState { return connState; }

// Access token: arrives once in the URL fragment, then lives in localStorage.
// A host started with --no-token needs none, so connecting without one is fine.
// (The hosted client pairs instead: see hosted.ts.)
function takeToken() {
  // `#code=…` is a pairing code, not a token (pair-here.ts).
  if (codeInUrl()) return '';
  const t = location.hash.slice(1);
  if (t) { store.set('token', t); history.replaceState(null, '', location.pathname); }
  return t;
}
let token = HOSTED || SCREEN_PLUGIN ? '' : takeToken() || store.get('token') || '';
// Entering the full URL in a tab that already shows this page only changes the
// fragment, which does not reload the page, so pick the token up here.
if (!HOSTED && !SCREEN_PLUGIN) {
  pairHooks.start = () => {
    disconnect();
    connState = { kind: 'pairing' };
  };
  pairHooks.done = next => {
    token = next;
    setPairing('');
    setPairError('');
    setMessage('Connecting…');
    connect();
  };
  addEventListener('hashchange', () => {
    if (codeInUrl()) pairFromHash();
    else {
      const next = takeToken();
      if (next) {
        token = next;
        setPairing('');
        setPairError('');
        setMessage('Connecting…');
        connect();
      }
    }
  });
}

/** Where the socket goes: the host that served this page, or the chosen machine. */
function target(): { url: string; token: string; name: string } | null {
  if (SCREEN_PLUGIN) {
    const name = location.pathname.split('/')[2];
    const ticket = new URLSearchParams(location.hash.slice(1)).get('ticket') || '';
    return { url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/frame/${encodeURIComponent(name)}/ws`, token: ticket, name };
  }
  if (!HOSTED) {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    return { url: `${proto}://${location.host}/ws`, token, name: 'the host' };
  }
  const m = current();
  return m && { url: `wss://${m.host}/ws`, token: m.token, name: m.name };
}
/** The machine's address and token, for what is not the screen's socket. */
export function machine(): { base: string; token: string; name: string } | null {
  const t = target();
  return t && { base: t.url.replace(/^ws/, 'http').replace(/\/ws$/, ''), token: t.token, name: t.name };
}
let retryTimer: ReturnType<typeof setTimeout> | undefined;
/** On a message that will not go away by itself: try again now. */
const RETRY = { label: 'Retry', run: () => { setMessage('Reconnecting…'); connect(); } };
/** Failed attempts in a row, to say so once a machine stays away. */
let failures = 0;

let ws: WebSocket | null = null;
let retry = 250;
/** When the current socket was opened, while its first frame is still to come
 *  (and was asked for: one opened in a hidden tab waits for it to show). */
let firstFrameFrom: number | null = null;
/** Whether that socket was opened as the page loaded, so the page load counts too. */
let fromPageLoad = false;
/** Still running the page's startup code (a later connect is a click or a retry). */
let startup = true;
setTimeout(() => { startup = false; });
let firstFrameDrawn: (() => void) | undefined;

/** Call once when the connection next draws a frame. */
export function onFirstFrame(draw: () => void) {
  firstFrameDrawn = draw;
  return () => { if (firstFrameDrawn === draw) firstFrameDrawn = undefined; };
}

/** Set by the input code: the host's clipboard changed / its pointer shape changed. */
export const hooks = {
  clip: (_text: string) => {},
  /** An image copied on the host, as PNG. */
  clipImage: (_png: Blob) => {},
  cursor: (_css: string) => {},
  paircode: (_offer: PairOffer) => {},
};

export function send(o: object) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const text = JSON.stringify(o);
  countOut(text.length);
  ws.send(text);
}

/** First byte of a binary message to the screen (screen.rs): an image pasted here, as PNG. */
export const BIN_CLIPBOARD_PNG = 1;
/** From it: an image copied on the host, as PNG. */
const BIN_IN_CLIPBOARD_PNG = 2;

export function sendBinary(kind: number, body: Uint8Array) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const msg = new Uint8Array(1 + body.length);
  msg[0] = kind;
  msg.set(body, 1);
  countOut(msg.length);
  ws.send(msg);
}

/** Detach and close the active socket, and cancel any pending reconnect timer. */
function closeSocket() {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  const sock = ws;
  ws = null;
  if (sock) {
    sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
    if (sock.readyState === WebSocket.CONNECTING || sock.readyState === WebSocket.OPEN) sock.close();
  }
}

/** Drop the connection (to switch machines), without reconnecting. */
export function disconnect() {
  closeSocket();
  connState = { kind: 'idle' };
  retry = 250;
  failures = 0;
  firstFrameFrom = null;
  firstFrameDrawn = undefined;
  setLive(false);
  setBlocked(false);
  dropPages();
  setMonitors([]);
  ctx.clearRect(0, 0, cv.width, cv.height);
}

export function connect() {
  closeSocket();
  const t = target();
  if (!t) {
    connState = { kind: 'idle' };
    setMessage('');
    return;
  }
  const q = new URLSearchParams({
    v: String(PROTOCOL), token: t.token, q: cfg.quality, scale: String(cfg.scale), fps: String(cfg.fps),
    soft: cfg.soft ? '1' : '0', lossless: cfg.lossless ? '1' : '0', mon: String(cfg.mon), vis: active() ? '1' : '0',
  });
  if (SCREEN_PLUGIN) { q.delete('token'); q.set('ticket', t.token); }
  firstFrameFrom = active() ? performance.now() : null;
  fromPageLoad = startup;
  connState = { kind: 'connecting', url: t.url };
  const sock = ws = new WebSocket(`${t.url}?${q}`);
  // Start decoding on arrival, but draw and acknowledge frames in socket order.
  let chain = Promise.resolve();
  sock.binaryType = 'arraybuffer';
  sock.onopen = () => {
    if (ws !== sock) return;
    connState = { kind: 'open', url: t.url };
    retry = 250;
    failures = 0;
    setMessage('');
    setLive(true);
    // Pausing or resuming while the socket was still connecting (focus often
    // arrives just after a reload) could not be sent; restate where we are now.
    if (SCREEN_PLUGIN) send({ t: 'cfg', q: cfg.quality, scale: cfg.scale, mon: cfg.mon, fps: cfg.fps, soft: cfg.soft, lossless: cfg.lossless });
    send({ t: 'vis', v: active() });
    send({ t: 'clipimg', on: wantImages() });
  };
  sock.onmessage = e => {
    if (ws !== sock) return;
    if (typeof e.data === 'string') {
      countIn(e.data.length);
      onJson(JSON.parse(e.data));
    } else {
      const buf = e.data as ArrayBuffer;
      countIn(buf.byteLength);
      // The first byte says what it is: a frame (1), or the host's clipboard image (2).
      if (buf.byteLength && new Uint8Array(buf, 0, 1)[0] === BIN_IN_CLIPBOARD_PNG) {
        hooks.clipImage(new Blob([new Uint8Array(buf, 1)], { type: 'image/png' }));
        return;
      }
      const arrived = performance.now();
      try {
        const frame = decodeFrame(buf);
        chain = chain.then(() => drawFrame(sock, frame, arrived)).catch(err => console.error(err));
      } catch (err) { console.error(err); }
    }
  };
  sock.onclose = e => {
    if (ws !== sock) return;
    ws = null;
    setLive(false);
    setBlocked(false);
    dropPages();
    if (e.code === CLOSE_BAD_TOKEN) {
      connState = { kind: 'auth_failed' };
      if (SCREEN_PLUGIN) {
        setMessage('Authorization expired. Reopening…');
        if (parent !== window) parent.postMessage({ t: 'renew-ticket' }, '*');
        return;
      }
      if (HOSTED) {
        const m = current();
        setMessage(
          `This browser is no longer paired with ${t.name}. Run \`peek pair\` there to pair it again.`,
          m ? { label: 'Pair again', run: () => { disconnect(); requestRepair(m.host); } } : RETRY,
        );
        return;
      }
      const hadToken = !!token;
      token = '';
      store.set('token', '');
      setMessage('');
      setPairing(hadToken ? 'wrong' : 'needed');
      return;
    }
    if (e.code === CLOSE_BAD_ORIGIN) {
      connState = { kind: 'origin_rejected' };
      setMessage(HOSTED
        ? `${t.name} does not accept this site. Start peek there with --web ${location.origin}.`
        : 'The host refused this address. Open it by its IP address or Tailscale name.', RETRY);
      return;
    }
    if (e.code === CLOSE_OUTDATED) {
      connState = { kind: 'outdated' };
      // The host was upgraded while this tab was open. Reload once to pick up
      // its new client; if that does not help, say so instead of looping.
      if (Date.now() - Number(sessionStorage.getItem('peek-reloaded') || 0) > 10000) {
        sessionStorage.setItem('peek-reloaded', String(Date.now()));
        location.reload();
      } else if (HOSTED) {
        // The machine serves a client of its own version, which takes this
        // browser's paired token in the fragment like the host's own token.
        const m = current();
        setMessage(`${t.name} runs a different version of peek than this site. Update peek there, or open its own page meanwhile.`,
          m && { label: `Open ${m.name}'s own page`, href: `https://${m.host}/#${m.token}` });
      } else setMessage('This page does not match the host version. Reload it.', { label: 'Reload', run: () => location.reload() });
      return;
    }
    failures++;
    const delay = retry;
    connState = { kind: 'reconnecting', attempt: failures, delayMs: delay };
    setMessage(failures <= 2 ? 'Reconnecting…'
      : !HOSTED ? `Cannot reach ${location.host}. Retrying… (Is peek running there, and this device on its network?)`
      : localAccess() === 'denied' ? BLOCKED_HELP
      : `Cannot reach ${t.name}. Retrying… (Is Tailscale connected on this device?)`);
    retryTimer = setTimeout(connect, delay);
    retry = Math.min(retry * 2, 3000);
  };
}

type HostMsg =
  | { t: 'hello'; monitors: Monitor[]; mon: number; viewOnly: boolean; clipboard: boolean }
  | { t: 'cur'; c: string }
  | { t: 'blocked'; v: boolean }
  | { t: 'clip'; s: string }
  | { t: 'pong'; n: number }
  // From one of the host's other providers, on its channel of this socket.
  | { t: 'from'; p: string; m: Parameters<typeof fromProvider>[1] }
  | ({ t: 'paircode' } & PairOffer);

function onJson(m: HostMsg) {
  switch (m.t) {
    case 'hello':
      setMonitors(m.monitors); setCfg(s => { s.mon = m.mon; }); setViewOnly(m.viewOnly); setClipboardOn(m.clipboard);
      break;
    case 'cur':
      cv.style.cursor = m.c;
      hooks.cursor(m.c);
      break;
    case 'blocked':
      setBlocked(m.v && !viewOnly());
      break;
    case 'clip':
      hooks.clip(m.s);
      break;
    case 'paircode':
      hooks.paircode(m);
      break;
    case 'from':
      fromProvider(m.p, m.m);
      break;
    case 'pong':
      if (m.n === ping.n) { S.rtt += performance.now() - ping.at; S.pongs++; }
      break;
  }
}

// Frame: u8 kind, u32 seq, u16 width, u16 height, u16 count, u32 host time
// (µs from capture to send), u8 JPEG quality, u8 flags (1 = full colour
// resolution, 2 = sharp, 4 = encoded at half size, 8 = format bytes), then
// per rectangle u16 x, u16 y, u16 w, u16 h (where on the canvas), with flag 8
// a u8 format (0 JPEG, 1 lossless WebP), u32 length, image bytes. A JPEG
// smaller than its rectangle is stretched to fill it. Rectangles are drawn in
// order: JPEGs over the flat-painted tiles of the lossless pieces before them.
type FramePart = { x: number; y: number; w: number; h: number; bm: ImageBitmap };

function discardParts(jobs: Promise<FramePart>[]) {
  for (const job of jobs) void job.then(({ bm }) => bm.close(), () => {});
}

function decodeFrame(buf: ArrayBuffer) {
  const dv = new DataView(buf);
  const seq = dv.getUint32(1, true), W = dv.getUint16(5, true), H = dv.getUint16(7, true);
  const n = dv.getUint16(9, true), hostUs = dv.getUint32(11, true);
  const jpegQ = dv.getUint8(15), flags = dv.getUint8(16);
  const jobs: Promise<FramePart>[] = [];
  let off = 17;
  try {
    for (let i = 0; i < n; i++) {
      const x = dv.getUint16(off, true), y = dv.getUint16(off + 2, true);
      const w = dv.getUint16(off + 4, true), h = dv.getUint16(off + 6, true);
      const format = flags & 8 ? dv.getUint8(off + 8) : 0;
      off += flags & 8 ? 9 : 8;
      const len = dv.getUint32(off, true);
      off += 4;
      const blob = new Blob([new Uint8Array(buf, off, len)], { type: format === 1 ? 'image/webp' : 'image/jpeg' });
      jobs.push(createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
        .then(bm => ({ x, y, w, h, bm })));
      off += len;
    }
  } catch (err) {
    // A truncated rectangle header or payload can follow jobs already started.
    discardParts(jobs);
    throw err;
  }
  // Handle failures now, even while this frame is waiting in the draw queue.
  const decoded = Promise.all(jobs).catch(err => {
    discardParts(jobs);
    console.error(err);
    return null;
  });
  return { seq, W, H, n, hostUs, jpegQ, flags, size: buf.byteLength, decoded };
}

async function drawFrame(sock: WebSocket, frame: ReturnType<typeof decodeFrame>, arrived: number) {
  const { seq, W, H, n, hostUs, jpegQ, flags, size, decoded } = frame;
  const parts = await decoded;
  if (!parts) return;
  try {
    if (sock !== ws) return;
    resizeScreen(W, H);
    for (const { bm, x, y, w, h } of parts) ctx.drawImage(bm, x, y, w, h);
  } finally {
    for (const { bm } of parts) bm.close();
  }
  if (sock.readyState === WebSocket.OPEN) {
    const ack = JSON.stringify({ t: 'ack', s: seq });
    sock.send(ack);
    countOut(ack.length);
  }
  if (firstFrameFrom != null) {
    const now = performance.now();
    first.connect = now - firstFrameFrom;
    first.page = fromPageLoad ? now : null;   // performance.now() counts from navigation
    firstFrameFrom = null;
  }
  S.frames++; S.rects += n;
  S.host += hostUs / 1000; S.client += performance.now() - arrived;
  S.lastSize = size;
  S.lastKind = `q${jpegQ} ${flags & 1 ? '4:4:4' : '4:2:0'}, ${flags & 2 ? 'sharp' : 'moving'}` +
    (flags & 4 ? ', half size' : '') + (flags & 8 ? ', lossless text' : '');
  const drawn = firstFrameDrawn;
  if (drawn) { firstFrameDrawn = undefined; drawn(); }
}

// Round-trip probe, only while someone is looking at the numbers.
setInterval(() => {
  if (statsMode() !== 'off' && active()) {
    ping.n = (ping.n + 1) >>> 0;
    ping.at = performance.now();
    send({ t: 'ping', n: ping.n });
  }
}, 500);
setInterval(tick, 1000);
