import { CLOSE_BAD_ORIGIN, CLOSE_BAD_TOKEN, CLOSE_OUTDATED, FLAG_COPY } from './screen-protocol';
import { createEffect, createRoot } from 'solid-js';
import { SCREEN_PLUGIN } from './plugin-mode';
// The WebSocket to the host: connecting, reconnecting, decoding frames.
import {
  active, cfg, keepRecord, live, monitors, setBlocked, setCfg, setClipboardOn, setLive, setMessage, setMonitors,
  setSasReply, setSentScale, setViewOnly, sleeping, statsMode, tabHidden, viewOnly, wantImages, type Cfg, type Monitor,
} from './state';
import { countIn, countOut, recordFirst, ping, resetTick, S, tick } from './stats';
import { logEvent, recordFrame, recordHost, setHostInfo, setRecording, type HostStat } from './statlog';
import { areaH, areaW, cv, ctx, effectiveScale, onViewChange, resizeScreen, shownRect, stage, view } from './screen';
import { BLOCKED_HELP, current, HOSTED, localAccess, requestRepair } from './hosted';
import { resolve } from './settings';
import { store } from './util';
import { clearTiles, closeTiles, PersistentTiles } from './opfs-cache';
import { dropPages, fromProvider } from './views';
import type { PairOffer } from './components/PairDevice';
import { codeInUrl, pairFromHash, pairHooks, setPairError, setPairing } from './pair-here';
import {
  drawPaletteBatch, FLAG_CACHE, FMT_JPEG_STRIPPED, FMT_PALETTE, FMT_VIDEO, FMT_WEBP,
  parseCacheDelta, primeJpegTemplate, spliceStrippedJpeg, TileAtlas, type CacheDelta, type JpegTemplate,
} from './codecs';
import { HotVideoDecoder, probeH264 } from './video';
import { createViewport, gridRect, type Snapshot } from './viewport';
import {
  frameHeader, rectangle, hasCache, hasPalette, hasVideo, machineUrl, MON_KEY, remembered, socketUrl, type EarlySocket,
} from '../boot-script';

// On repeated frame failures, reconnect without optional encodings or
// references. Keep the user's lossless text setting independent of these.
let extras = true;
let palTileImg: ImageData | null = null;
let palTileU32: Uint32Array | null = null;
const pal32 = new Uint32Array(128);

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
  if (t) {
    const old = store.get('token');
    if (old && old !== t) void clearTiles(machineUrl(), false);
    store.set('token', t);
    history.replaceState(null, '', location.pathname);
  }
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
    if (token && token !== next) void clearTiles(machineUrl(), false);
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
    return { url: machineUrl(), token, name: 'the host' };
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
/** A reconnect was deferred while the tab was paused or hidden. */
let pendingReconnect = false;
/** On a message that will not go away by itself: try again now. */
const RETRY = { label: 'Retry', run: () => { setMessage('Reconnecting…'); connect(); } };
/** Failed attempts in a row, to say so once a machine stays away. */
let failures = 0;

let ws: WebSocket | null = null;
let early: EarlySocket | undefined;
let earlyPainted: number | undefined;
function hideEarly(dropPainted = false) {
  if (dropPainted) earlyPainted = undefined;
  else if (early?.painted != null) earlyPainted = early.painted;
  early?.hide();
  early = undefined;
}
/** The tile atlas of `ws`, released with it. */
let wsAtlas: TileAtlas | null = null;
let wsTiles: PersistentTiles | undefined;
/** Whether this socket's host was last told to send `stat` messages. */
let statAsked = false;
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

/** Sends `o` if the socket is open; says whether it was. */
export function send(o: object) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  const text = JSON.stringify(o);
  countOut(text.length);
  ws.send(text);
  return true;
}

/** The size of the host's screen as last seen, per address, so the first
 *  request of a later visit can already ask for the right resolution. */
let rememberedMon: Monitor | undefined;

/** The resolution, 1 or 2, to ask the host for with settings `c`. */
function wireScale(c: Pick<Cfg, 'scale' | 'mon'> = cfg, mon = monitors()[c.mon] ?? rememberedMon): 1 | 2 {
  return effectiveScale(c.scale, mon, view.z);
}

/** The resolution the host was last asked for on this socket. (A plain
 *  variable: a signal's new value is read only once the update lands.) */
let lastScale: 1 | 2 = 1;
function scaleSent(scale: 1 | 2) {
  lastScale = scale;
  setSentScale(scale);
}

let videoPref: 1 | 2 = 1;
let videoDisabled = false;
function currentVid() { return extras && hasVideo() && !videoDisabled ? videoPref : 0; }

/** Tells the host all of the stream settings. */
export function sendCfg(c: Cfg) {
  const scale = wireScale(c);
  // A region of the old monitor means nothing on the new one.
  if (c.mon !== askedMon) { hideEarly(); viewport.monitor(); }
  // `copy`: this client does FLAG_COPY (see drawFrame).
  // `auto`: Resolution is Auto, allowing adaptive quarter-res backoff under congestion.
  const values = {
    q: c.quality, scale, auto: c.scale === 'auto', mon: c.mon, fps: c.fps,
    soft: c.soft, lossless: c.lossless, copy: extras, strip: extras, pal: extras && hasPalette(),
    cache: extras && hasCache(), webp: extras, vid: currentVid(),
  };
  if (send({ t: 'cfg', ...values })) {
    scaleSent(scale);
    logEvent('cfg', values);
    askedMon = c.mon;
    viewport.changed(true);
  }
}

// With 'auto', ask again as the window, the zoom or the monitor changes, but
// only once it settles, and only when the answer differs from the last one.
let scaleTimer: ReturnType<typeof setTimeout> | undefined;
function checkScale(now = false, mon?: Monitor) {
  clearTimeout(scaleTimer);
  scaleTimer = undefined;
  if (cfg.scale !== 'auto' || !live()) return;
  const want = wireScale(cfg, mon);
  if (want === lastScale) return;
  if (!now) scaleTimer = setTimeout(() => checkScale(true), 250);
  else if (send({ t: 'cfg', scale: want, auto: true })) {
    scaleSent(want);
    logEvent('cfg', { scale: want, auto: true });
    viewport.changed(true);
  }
}
onViewChange(() => { early?.align(cv); checkScale(); viewport.changed(); });
addEventListener('resize', () => checkScale());
addEventListener('pagehide', () => hideEarly(true));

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
  hideEarly();
  clearTimeout(retryTimer);
  retryTimer = undefined;
  pendingReconnect = false;
  const sock = ws;
  ws = null;
  viewport.unbind();
  wsAtlas?.dispose();
  wsAtlas = null;
  wsTiles?.dispose();
  wsTiles = undefined;
  if (sock) {
    sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
    if (sock.readyState === WebSocket.CONNECTING || sock.readyState === WebSocket.OPEN) sock.close();
  }
}

/** Drop the connection (to switch machines), without reconnecting. */
export function disconnect() {
  closeSocket();
  earlyPainted = undefined;
  connState = { kind: 'idle' };
  retry = 250;
  failures = 0;
  recoveredAt = -Infinity;
  extras = true;
  firstFrameFrom = null;
  firstFrameDrawn = undefined;
  setLive(false);
  setBlocked(false);
  dropPages();
  setMonitors([]);
  ctx.clearRect(0, 0, cv.width, cv.height);
}

/** When the last recovery started, and how long the one after it waits. */
let recoveredAt = -Infinity;
let recoverDelay = 0;
/** A recovery more than this long after the last one starts at once again. */
const RECOVER_CALM_MS = 10000;
/** Set from the canvas's own events: its pixels are gone until it is restored. */
let canvasLost = false;
cv.addEventListener('contextlost', () => { canvasLost = true; if (ws) recover(ws, 'canvas lost'); });
cv.addEventListener('contextrestored', () => { canvasLost = false; });
const canvasOk = () => !canvasLost && !ctx.isContextLost?.();

/** Later frames depend on this one's pixels. Drop the socket and start fresh. */
function recover(sock: WebSocket, why: string, err?: unknown) {
  if (ws !== sock) return;
  const now = performance.now();
  // Failing again soon after waits longer each time, as reconnects do.
  recoverDelay = now - recoveredAt > RECOVER_CALM_MS ? 0 : Math.min(Math.max(recoverDelay * 2, 250), 3000);
  if (recoverDelay) extras = false;
  recoveredAt = now;
  console.error(`peek could not keep the picture up to date (${why}). Reconnecting…`, err ?? '');
  logEvent('recover', { why, delay: recoverDelay });
  // A first frame still to come is still the one the click waits for.
  const from = firstFrameFrom, pageLoad = fromPageLoad;
  closeSocket();
  earlyPainted = undefined;
  setLive(false);
  setBlocked(false);
  dropPages();
  connState = { kind: 'reconnecting', attempt: 1, delayMs: recoverDelay };
  if (recoverDelay) setMessage('Reconnecting…');
  const again = () => {
    connect();
    if (from != null && firstFrameFrom != null) { firstFrameFrom = from; fromPageLoad = pageLoad; }
  };
  if (!tabHidden() && !sleeping()) retryTimer = setTimeout(again, recoverDelay);
  else pendingReconnect = true;
}

export function connect() {
  closeSocket();
  earlyPainted = undefined;
  const t = target();
  if (!t) {
    connState = { kind: 'idle' };
    setMessage('');
    return;
  }
  rememberedMon = remembered(t.url);
  // Opening a machine sets cfg to its own settings just before this, when cfg still reads as it was.
  const c = { ...cfg, ...resolve(HOSTED ? current()?.id ?? null : null) };
  const scale = wireScale(c);
  scaleSent(scale);
  askedMon = c.mon;
  statAsked = wantStats();
  const url = socketUrl(t.url, t.token, c, scale, active(), statAsked, extras, SCREEN_PLUGIN);
  const cacheRequest = /&pcache=([12])(?:&|$)/.exec(url)?.[1] ?? null;
  const pending = !HOSTED && !SCREEN_PLUGIN ? window.peekBoot : undefined;
  if (pending) {
    delete window.peekBoot;
    const initial = new URL(pending.url);
    // A different identity must never inherit a socket. All other changes
    // (including dock size, focus and settings) reconcile over this one.
    if (initial.searchParams.get('token') === t.token && initial.origin + initial.pathname === t.url &&
        initial.searchParams.get('pcache') === cacheRequest) {
      early = pending;
      const showEarly = active() && initial.searchParams.get('mon') === String(cfg.mon);
      if (!showEarly) {
        early.hide();
        early.painted = undefined;
      }
      early.adopt(stage, resizeScreen);
      if (showEarly) early.align(cv);
      statAsked = initial.searchParams.get('stat') === '1';
    } else {
      pending.cancel();
    }
  }
  const reconcile = !!early && early.url !== url;
  firstFrameFrom = active() ? early?.started ?? performance.now() : null;
  fromPageLoad = startup || !!early;
  connState = { kind: 'connecting', url: t.url };
  logEvent('connect', { to: t.name, q: c.quality, scale, auto: c.scale === 'auto', fps: c.fps, soft: c.soft, lossless: c.lossless });
  const sock = ws = early?.socket ?? new WebSocket(url);
  // Start decoding on arrival, but draw and acknowledge frames in socket order.
  let chain = Promise.resolve();
  const jpegTemplates = new Map<number, JpegTemplate>();
  const videoDec = extras && hasVideo() ? new HotVideoDecoder() : null;
  const atlas = wsAtlas = extras && hasCache() ? new TileAtlas(() => recover(sock, 'tile atlas lost')) : null;
  const tiles = wsTiles = cacheRequest ? new PersistentTiles(t.url, t.token, cacheRequest === '2', {
    inventory: bytes => { if (sock === ws) sendBinary(3, bytes); },
    resume: () => { if (sock === ws) send({ t: 'vis', v: active() }); },
    recover: (degrade = true) => {
      if (sock !== ws) return;
      if (degrade) extras = false;
      recover(sock, 'persistent tile cache unavailable');
    },
  }) : undefined;
  sock.binaryType = 'arraybuffer';
  sock.onerror = () => { if (ws === sock) hideEarly(); };
  sock.onopen = () => {
    if (ws !== sock) return;
    connState = { kind: 'open', url: t.url };
    logEvent('open');
    retry = 250;
    failures = 0;
    setMessage('');
    setLive(true);
    // Pausing or resuming while the socket was still connecting (focus often
    // arrives just after a reload) could not be sent; restate where we are now.
    if (SCREEN_PLUGIN || reconcile) sendCfg(cfg);
    if (!tiles?.waiting) send({ t: 'vis', v: active() });
    send({ t: 'clipimg', on: wantImages() });
    // Only if it changed: every `cfg` is a note to the host's core too.
    if (wantStats() !== statAsked) send({ t: 'cfg', stat: (statAsked = wantStats()) });
    // Upgrade video preference to H.264 (vid=2) once asynchronously confirmed, without delaying first frame.
    if (videoDisabled) {
      send({ t: 'cfg', vid: 0 });
    } else if (extras && hasVideo()) {
      void probeH264().then(ok => {
        if (ok && videoPref !== 2 && !videoDisabled) {
          videoPref = 2;
          if (ws === sock && sock.readyState === WebSocket.OPEN) send({ t: 'cfg', vid: 2 });
        }
      });
    }
  };
  sock.onmessage = e => {
    if (ws !== sock) return;
    if (typeof e.data === 'string') {
      countIn(e.data.length);
      const msg: HostMsg = JSON.parse(e.data);
      if (msg.t === 'hello') {
        tiles?.hello(msg.pcache);
        if (msg.mon !== askedMon) { hideEarly(); viewport.unbind(sock); }
        askedMon = msg.mon;
        viewport.bind(sock, hint => sock === ws && send(hint), extras ? msg.viewport ?? 0 : 0, chain);
      }
      if (msg.t === 'blocked' && msg.v) hideEarly();
      onJson(msg);
    } else {
      const buf = e.data as ArrayBuffer;
      countIn(buf.byteLength);
      // The first byte says what it is: a frame (1), or the host's clipboard
      // image (2; a host that predates `clipurl`, or a plugin's screen).
      if (buf.byteLength && new Uint8Array(buf, 0, 1)[0] === BIN_IN_CLIPBOARD_PNG) {
        hooks.clipImage(new Blob([new Uint8Array(buf, 1)], { type: 'image/png' }));
        return;
      }
      const arrived = early && e.timeStamp ? e.timeStamp : performance.now();
      try {
        const preview = early?.preview;
        const frame = decodeFrame(buf, jpegTemplates, videoDec, preview?.buf === buf ? preview.image : undefined);
        if (preview?.buf === buf) early!.preview = undefined;
        chain = chain.then(() => drawFrame(sock, frame, arrived, atlas, tiles)).catch(err => {
          if (frame.hasVideoRect && sock === ws) {
            videoDisabled = true;
            videoDec?.dispose();
            recover(sock, 'video decoder error', err);
            return;
          }
          console.error(err);
        });
      } catch (err) { recover(sock, 'could not read a frame', err); }
    }
  };
  sock.onclose = e => {
    atlas?.dispose();
    videoDec?.dispose();
    if (ws !== sock) return;
    hideEarly();
    logEvent('close', { code: e.code });
    ws = null;
    if (!SCREEN_PLUGIN) void closeTiles(t.url, e.code, tiles);
    wsTiles = undefined;
    viewport.unbind(sock);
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
    if (!tabHidden() && !sleeping()) {
      retryTimer = setTimeout(connect, delay);
    } else {
      pendingReconnect = true;
    }
    retry = Math.min(retry * 2, 3000);
  };
  // All callbacks are installed before replay. No task can interleave a
  // new message between the buffered events and the live handlers.
  if (early) {
    const adopted = early;
    adopted.replay();
    void adopted.preview?.image.then(b => b.close(), () => {});
    if (!active()) hideEarly();
  }
}

type HostMsg =
  | { t: 'hello'; monitors: Monitor[]; mon: number; viewOnly: boolean; clipboard: boolean; version?: string; viewport?: number; pcache?: number }
  // How the host sees its stream to this browser (statlog.ts).
  | HostStat
  | { t: 'cur'; c: string }
  | { t: 'blocked'; v: boolean }
  | { t: 'clip'; s: string }
  // An image copied on the host, to fetch once from /api/clip/{id}.
  | { t: 'clipimg'; id: string }
  | { t: 'pong'; n: number }
  // The answer to a Ctrl+Alt+Del (keyboard.ts, sendSas).
  | { t: 'sas'; ok: boolean; why?: string }
  // From one of the host's other providers, on its channel of this socket.
  | { t: 'from'; p: string; m: Parameters<typeof fromProvider>[1] }
  | ({ t: 'paircode' } & PairOffer);

function onJson(m: HostMsg) {
  switch (m.t) {
    case 'hello':
      setMonitors(m.monitors); setCfg(s => { s.mon = m.mon; }); setViewOnly(m.viewOnly); setClipboardOn(m.clipboard);
      // (Read from the message: the store has not taken it yet.)
      rememberMon(m.monitors[m.mon]);
      checkScale(true, m.monitors[m.mon]);
      setHostInfo({ version: m.version, monitors: m.monitors, mon: m.mon, viewOnly: m.viewOnly });
      logEvent('hello', { version: m.version ?? null, mon: m.mon, monitor: m.monitors[m.mon] ?? null });
      break;
    case 'stat':
      recordHost(m);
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
    case 'clipimg':
      void fetchClipImage(m.id);
      break;
    case 'paircode':
      hooks.paircode(m);
      break;
    case 'from':
      fromProvider(m.p, m.m);
      break;
    case 'sas':
      setSasReply({ ok: !!m.ok, why: typeof m.why === 'string' ? m.why : undefined });
      break;
    case 'pong':
      if (m.n === ping.n) { S.rtt += performance.now() - ping.at; S.pongs++; }
      break;
  }
}

function rememberMon(mon: Monitor | undefined) {
  const url = connState.kind === 'open' ? connState.url : null;
  if (!mon || !url) return;
  rememberedMon = mon;
  const size = `${mon.w}x${mon.h}`;
  if (store.get(MON_KEY + url) !== size) store.set(MON_KEY + url, size);
}

async function fetchClipImage(id: string) {
  const m = machine();
  if (!m) return;
  try {
    const res = await fetch(`${m.base}/api/clip/${encodeURIComponent(id)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    countIn(blob.size);
    hooks.clipImage(blob.type === 'image/png' ? blob : new Blob([blob], { type: 'image/png' }));
  } catch (err) {
    console.warn('Could not fetch the image copied on the host:', err);
  }
}

// Frame: u8 kind, u32 seq, u16 width, u16 height, u16 count, u32 host time
// (µs from capture to send), u8 JPEG quality, u8 flags (1 = full colour
// resolution, 2 = sharp, 4 = encoded at half size, 8 = format bytes, 16 =
// copies), then with flag 16 a u16 count of copies, each u16 source x, y,
// destination x, y, width, height on the canvas, done first, then
// per rectangle u16 x, u16 y, u16 w, u16 h (where on the canvas), with flag 8
// a u8 format (0 JPEG, 1 lossless WebP), u32 length, image bytes. A JPEG
// smaller than its rectangle is stretched to fill it. Rectangles are drawn in
// order: JPEGs over the flat-painted tiles of the lossless pieces before them.
type FramePart =
  | { kind: 'img'; x: number; y: number; w: number; h: number; bm: ImageBitmap }
  | { kind: 'pal'; data: Uint8Array };
type CopyRect = { sx: number; sy: number; dx: number; dy: number; w: number; h: number };

function discardParts(jobs: Promise<FramePart>[]) {
  for (const job of jobs) void job.then(p => { if (p.kind === 'img') p.bm.close(); }, () => {});
}

function closeParts(parts: FramePart[] | null) {
  if (parts) for (const part of parts) if (part.kind === 'img') part.bm.close();
}

function decodeFrame(buf: ArrayBuffer, jpegTemplates: Map<number, JpegTemplate>, videoDec: HotVideoDecoder | null, preview?: Promise<ImageBitmap>) {
  const dv = new DataView(buf);
  const { seq, W, H, n, hostUs, jpegQ, flags, off: start } = frameHeader(dv);
  const tplKey = (jpegQ << 1) | (flags & 1);
  const jobs: Promise<FramePart>[] = [];
  const copies: CopyRect[] = [];
  let cache: CacheDelta | null = null;
  let hasLossless = false;
  let hasWebpMoving = false;
  let hasVideoRect = false;
  let off = start;
  try {
    if (flags & FLAG_COPY) {
      const count = dv.getUint16(off, true);
      off += 2;
      for (let i = 0; i < count; i++, off += 12) {
        const at = (k: number) => dv.getUint16(off + k * 2, true);
        copies.push({ sx: at(0), sy: at(1), dx: at(2), dy: at(3), w: at(4), h: at(5) });
      }
    }
    if (flags & FLAG_CACHE) {
      const parsed = parseCacheDelta(dv, off);
      cache = parsed.delta;
      off = parsed.nextOff;
    }
    for (let i = 0; i < n; i++) {
      const { x, y, w, h, format, len, data } = rectangle(dv, off, flags);
      const slice = new Uint8Array(buf, data, len);
      off = data + len;
      if (preview) {
        // Only the validated, single-JPEG boot packet can have a pending decode.
        jobs.push(preview.then(bm => ({ kind: 'img' as const, x, y, w, h, bm })));
        continue;
      }
      if (format === FMT_PALETTE) {
        hasLossless = true;
        const stream = new Blob([slice]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        jobs.push(new Response(stream).arrayBuffer().then(ab => ({ kind: 'pal' as const, data: new Uint8Array(ab) })));
        continue;
      }
      if (format === FMT_VIDEO) {
        if (!videoDec) throw new Error('video frame without WebCodecs decoder');
        hasVideoRect = true;
        jobs.push(videoDec.decode(slice).then(bm => ({ kind: 'img' as const, x, y, w, h, bm })));
        continue;
      }
      let blob: Blob;
      if (format === FMT_WEBP) {
        if (flags & 2) hasLossless = true;
        else hasWebpMoving = true;
        blob = new Blob([slice], { type: 'image/webp' });
      } else if (format === FMT_JPEG_STRIPPED) {
        blob = spliceStrippedJpeg(jpegTemplates, tplKey, slice);
      } else {
        primeJpegTemplate(jpegTemplates, tplKey, slice);
        blob = new Blob([slice], { type: 'image/jpeg' });
      }
      jobs.push(createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
        .then(bm => ({ kind: 'img' as const, x, y, w, h, bm })));
    }
  } catch (err) {
    // A truncated rectangle header or payload can follow jobs already started.
    discardParts(jobs);
    throw err;
  }
  // Handle failures now, even while this frame is waiting in the draw queue.
  const decoded = Promise.all(jobs).then(parts => ({ parts, at: performance.now() }), err => {
    discardParts(jobs);
    console.error(err);
    return { parts: null, at: performance.now() };
  });
  return { seq, W, H, n, hostUs, jpegQ, flags, hasLossless, hasWebpMoving, hasVideoRect, copies, cache, size: buf.byteLength, decoded };
}

async function drawFrame(
  sock: WebSocket,
  frame: ReturnType<typeof decodeFrame>,
  arrived: number,
  atlas: TileAtlas | null,
  tiles?: PersistentTiles,
) {
  const { seq, W, H, n, hostUs, jpegQ, flags, hasLossless, hasWebpMoving, hasVideoRect, copies, cache, size, decoded } = frame;
  /** How far its images were stretched onto the canvas (statlog.ts). */
  let stretch = 0;
  let parts: FramePart[] | null = null;
  let settled = false;
  let decodedAt = arrived;
  try {
    // A socket since replaced or given up: its frames are not this one's.
    if (sock !== ws) return;
    if (cache?.persistent) {
      if (!tiles) throw new Error('persistent tiles without negotiation');
      atlas?.dispose();
    }
    const hasEarlyOps = copies.length > 0 || (cache != null && cache.hits.length > 0);
    if (hasEarlyOps) {
      resizeScreen(W, H);
      // Apply scroll copies and cached tile recalls immediately on arrival,
      // before awaiting image decodes (still serialized behind prior frames by `chain`).
      for (const c of copies) {
        if (c.w === 0 || c.h === 0 || (c.sx === c.dx && c.sy === c.dy)) continue;
        ctx.drawImage(cv, c.sx, c.sy, c.w, c.h, c.dx, c.dy, c.w, c.h);
      }
      if (cache?.hits.length) {
        if (cache.persistent) {
          const { bitmap, x, y } = await tiles!.recall(cache.hits, W, H);
          try {
            if (sock !== ws) return;
            ctx.drawImage(bitmap, x, y);
          } finally { bitmap.close(); }
        } else {
          if (!atlas) throw new Error('tile recall without a tile cache');
          atlas.applyHits(ctx, W, H, cache.halfTile, cache.hits);
        }
      }
    }
    ({ parts, at: decodedAt } = await decoded);
    settled = true;
    if (sock !== ws) return;
    if (!parts) throw new Error('could not decode a frame');
    if (!hasEarlyOps) resizeScreen(W, H);
    for (const part of parts) {
      if (part.kind === 'pal') {
        if (!palTileImg) {
          palTileImg = ctx.createImageData(64, 64);
          palTileU32 = new Uint32Array(palTileImg.data.buffer);
        }
        drawPaletteBatch(ctx, part.data, palTileImg, palTileU32!, pal32);
      } else {
        ctx.drawImage(part.bm, part.x, part.y, part.w, part.h);
        if (part.bm.width) stretch = Math.max(stretch, Math.round(part.w / part.bm.width));
      }
    }
    if (cache?.puts.length && !cache.persistent) {
      if (!atlas) throw new Error('tile store without a tile cache');
      atlas.applyPuts(cv, W, H, cache.halfTile, cache.puts);
    }
    if (!canvasOk()) throw new Error('canvas lost');
  } catch (err) {
    // Not acknowledged: the host would build its next frames on it.
    recover(sock, 'could not draw a frame', err);
    return;
  } finally {
    if (settled) closeParts(parts);
    else void decoded.then(d => closeParts(d.parts));
  }
  // Acknowledged only once drawn, and never on a socket since replaced.
  const acknowledged = sock === ws && sock.readyState === WebSocket.OPEN;
  if (acknowledged) {
    const ack = JSON.stringify({ t: 'ack', s: seq });
    sock.send(ack);
    countOut(ack.length);
  }
  const drawnAt = performance.now();
  if (firstFrameFrom != null) {
    recordFirst(firstFrameFrom, fromPageLoad, drawnAt, early?.painted ?? earlyPainted);
    firstFrameFrom = null;
    hideEarly(true);
  }
  S.frames++; S.rects += n;
  S.host += hostUs / 1000; S.client += drawnAt - arrived;
  S.lastSize = size;
  S.lastKind = `q${jpegQ} ${flags & 1 ? '4:4:4' : '4:2:0'}, ${flags & 2 ? 'sharp' : 'moving'}` +
    (stretch > 1 ? `, ${stretch === 2 ? 'half' : `1/${stretch}`} size` : '') +
    (hasLossless ? ', lossless text' : '') +
    (hasWebpMoving ? ', webp' : '') +
    (hasVideoRect ? ', video' : '') +
    (flags & FLAG_COPY ? ', copy' : '') +
    (cache?.hits.length ? `, ${cache.hits.length} cached` : '');
  const r1 = (v: number) => Math.round(v * 10) / 10;
  recordFrame({
    at: r1(arrived), seq, bytes: size, w: W, h: H, rects: n, q: jpegQ, flags, copies: copies.length, stretch,
    host: r1(hostUs / 1000), decoded: r1(decodedAt - arrived), drawn: r1(drawnAt - arrived),
  });
  const drawn = firstFrameDrawn;
  if (drawn) { firstFrameDrawn = undefined; drawn(); }
  // Report the first frame before installing any viewport listeners.
  if (acknowledged) {
    viewport.afterAck?.(sock);
    if (sock === ws) tiles?.afterAck(cv, cache?.persistent ? cache.puts : undefined);
  }
}

/** The monitor the host was last asked for on this socket. */
let askedMon = 0;
const pointerOpts = { capture: true, passive: true };
const viewport = createViewport({
  snapshot: viewportNow,
  schedule: f => { requestAnimationFrame(f); },
  now: () => performance.now(),
  watchPointers(on) {
    const down = (e: PointerEvent) => { if (active()) on.down(e.pointerId, e.pointerType, e.isPrimary); };
    stage.addEventListener('pointerdown', down, pointerOpts);
    return () => stage.removeEventListener('pointerdown', down, pointerOpts);
  },
  watchContact(on) {
    const up = (e: PointerEvent) => on.up(e.pointerId);
    const move = (e: PointerEvent) => {
      if (e.buttons === 0 && (e.pointerType === 'mouse' || e.pointerType === 'pen')) up(e);
      else on.move(e.pointerId);
    };
    const reset = () => on.reset();
    addEventListener('pointermove', move, pointerOpts);
    addEventListener('pointerup', up, pointerOpts);
    addEventListener('pointercancel', up, pointerOpts);
    addEventListener('lostpointercapture', up, pointerOpts);
    addEventListener('blur', reset);
    return () => {
      removeEventListener('pointermove', move, pointerOpts);
      removeEventListener('pointerup', up, pointerOpts);
      removeEventListener('pointercancel', up, pointerOpts);
      removeEventListener('lostpointercapture', up, pointerOpts);
      removeEventListener('blur', reset);
    };
  },
});

/** The region shown, only while zoomed in, watching, at full resolution, and
 *  with a canvas that is the whole monitor; otherwise none. */
function viewportNow(): Snapshot {
  const w = cv.width, h = cv.height, mon = monitors()[cfg.mon];
  const r = active() && cfg.lossless && lastScale === 1 && view.z > 1 && mon?.w === w && mon.h === h
    ? gridRect(shownRect(), areaW(), areaH()) : null;
  return { mon: cfg.mon, w, h, r };
}

/** The host's own figures (`stat`) are wanted for the record kept for
 *  Download, or while Stats is open, and not sent otherwise. */
const wantStats = () => keepRecord() || statsMode() !== 'off';

createRoot(() => {
  // For the record kept for Stats' Download (statlog.ts).
  createEffect(keepRecord, setRecording);
  createEffect(active, v => {
    logEvent(v ? 'active' : 'inactive');
    // On resume, let the vis message go out before restating the region.
    if (v) viewport.changed(); else { hideEarly(); viewport.inactive(); }
  });
  createEffect(wantStats, on => { if (live() && on !== statAsked) send({ t: 'cfg', stat: (statAsked = on) }); });
  // Pause offline reconnect attempts while paused or hidden; resume at once on return.
  createEffect(() => !tabHidden() && !sleeping(), awake => {
    if (!awake) {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
        pendingReconnect = true;
      }
    } else if (pendingReconnect) {
      pendingReconnect = false;
      retry = 250;
      connect();
    }
  });
  // Round-trip probe, only while connected, active, and looking at the numbers.
  createEffect(() => live() && statsMode() !== 'off' && active(), run => {
    if (!run) return;
    const id = setInterval(() => {
      ping.n = (ping.n + 1) >>> 0;
      ping.at = performance.now();
      send({ t: 'ping', n: ping.n });
    }, 500);
    return () => clearInterval(id);
  });
  // Per-second stats sampler: only while connected and active, so paused or
  // backgrounded tabs (and the machine list) run no timers.
  createEffect(() => live() && active(), run => {
    if (!run) return;
    resetTick();
    const id = setInterval(tick, 1000);
    return () => { clearInterval(id); resetTick(true); };
  });
});
