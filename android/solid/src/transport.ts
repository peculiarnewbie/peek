// The desktop's connection in the Android app, in place of client/src/connection.ts. Android owns the
// socket, decodes the frames and draws them (StreamTransport.java, Pixels.java). Everything decided about
// the connection is here, and does what connection.ts does: keep the two alike.
declare const peekHost: any;

import { createEffect, createRoot } from "solid-js";
import { current, requestRepair } from "../../../client/src/hosted";
import { CLOSE_BAD_ORIGIN, CLOSE_BAD_TOKEN, CLOSE_OUTDATED } from "../../../client/src/screen-protocol";
import {
  active, cfg, clipboardOn, keepRecord, live, monitors, setBlocked, setCfg, setClipboardOn, setLive, setMessage, setMonitors,
  setSasReply, setSentScale, setViewOnly, sleeping, statsMode, tabHidden, viewOnly, wantImages, type Cfg, type Monitor,
} from "../../../client/src/state";
import { shownId } from "../../../client/src/actions";
import { resolve } from "../../../client/src/settings";
import { areaH, areaW, effectiveScale, onViewChange, resizeScreen, setBottomInset, shownRect, view } from "../../../client/src/screen";
import { countIn, countOut, ping, recordFirst, resetTick, S, tick } from "../../../client/src/stats";
import { logEvent, recordFrame, recordHost, setHostInfo, setRecording } from "../../../client/src/statlog";
import { store } from "../../../client/src/util";
import { dropPages, fromProvider } from "../../../client/src/views";
import { createViewport, gridRect } from "../../../client/src/viewport";
import { MON_KEY, remembered } from "../../../client/boot-script";

export const hooks: {
  clip: (text: string) => void; clipImage: (png: Blob) => void;
  cursor: (css: string) => void; paircode: (offer: any) => void;
} = { clip() {}, clipImage() {}, cursor() {}, paircode() {} };
export const BIN_CLIPBOARD_PNG = 1;
export const sendBinary = () => false;

/** The connection Android's `screen` events are about. Those of an earlier one are dropped. */
let n = 0;
let connected = false;
let open = false;
let extras = true;
let videoOk = true;
let retry = 250;
let failures = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
/** A reconnect was put off while the app is in the background or the screen paused. */
let pendingReconnect = false;
let recoveredAt = -Infinity;
let recoverDelay = 0;
let statAsked = false;
let lastScale: 1 | 2 = 1;
let askedMon = 0;
let rememberedMon: Monitor | undefined;
let firstFrameFrom: number | null = null;
/** The next connection replaces one whose first frame never came. */
let recoverAgain = false;
let firstFrameDrawn: (() => void) | undefined;
let bottomDockObserved = false;

const RETRY = { label: "Retry", run: () => { setMessage("Reconnecting…"); connect(); } };
const wantStats = () => keepRecord() || statsMode() !== "off";

export function machine() {
  const m = current();
  return m ? { base: "https://" + m.host, token: m.token, name: m.name } : null;
}
const monKey = () => `wss://${current()?.host}/ws`;

export function send(m: object) {
  if (!open) return false;
  countOut(JSON.stringify(m).length);
  peekHost.call("send", m);
  return true;
}

/** Frame.java's limit. An 8K monitor is only shown at half resolution. */
const MAX_PIXELS = 25_000_000;
const wireScale = (c: Pick<Cfg, "scale" | "mon"> = cfg, mon = monitors()[c.mon] ?? rememberedMon): 1 | 2 =>
  mon && mon.w * mon.h > MAX_PIXELS ? 2 : effectiveScale(c.scale, mon, view.z);
function scaleSent(scale: 1 | 2) {
  lastScale = scale;
  setSentScale(scale);
}

/** The stream's settings, for the socket's address and for `cfg`. */
const values = (c: Cfg, scale: 1 | 2) => ({
  q: c.quality, scale, auto: c.scale === "auto", mon: c.mon, fps: c.fps,
  soft: c.soft, lossless: c.lossless, copy: extras, strip: extras, pal: extras, cache: extras,
  webp: extras, vid: extras && videoOk ? 2 : 0,
});

export function sendCfg(c: Cfg) {
  // A region of the old monitor means nothing on the new one.
  if (c.mon !== askedMon) viewport.monitor();
  const scale = wireScale(c), v = values(c, scale);
  if (!send({ t: "cfg", ...v })) return;
  scaleSent(scale);
  logEvent("cfg", v);
  askedMon = c.mon;
  viewport.changed(true);
}

/** The size of the last frame drawn. */
let drawnW = 0, drawnH = 0;
/** Which part of a zoomed-in screen the host should sharpen first. Level 2 also tells of dragging, from
 *  the page's own pointer events: left out. */
const viewport = createViewport({
  snapshot() {
    const mon = monitors()[cfg.mon];
    const r = active() && cfg.lossless && lastScale === 1 && view.z > 1 && mon?.w === drawnW && mon.h === drawnH
      ? gridRect(shownRect(), areaW(), areaH()) : null;
    return { mon: cfg.mon, w: drawnW, h: drawnH, r };
  },
  schedule: (f) => { setTimeout(f, 16); },
  now: () => performance.now(),
  watchPointers: () => () => {},
  watchContact: () => () => {},
});
/** The connection as viewport.ts knows it: a new one for each. */
let sock = {};

// With Auto, ask again once the zoom or the size of the window settles on another answer.
let scaleTimer: ReturnType<typeof setTimeout> | undefined;
function checkScale(now = false, mon?: Monitor) {
  clearTimeout(scaleTimer);
  scaleTimer = undefined;
  if (cfg.scale !== "auto" || !live()) return;
  const want = wireScale(cfg, mon);
  if (want === lastScale) return;
  if (!now) scaleTimer = setTimeout(() => checkScale(true), 250);
  else if (send({ t: "cfg", scale: want, auto: true })) {
    scaleSent(want);
    logEvent("cfg", { scale: want, auto: true });
    viewport.changed(true);
  }
}

export function onFirstFrame(callback: () => void) {
  firstFrameDrawn = callback;
  return () => { if (firstFrameDrawn === callback) firstFrameDrawn = undefined; };
}

function stopRetrying() {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  pendingReconnect = false;
}

export function connect() {
  stopRetrying();
  viewport.unbind();
  sock = {};
  open = false;
  const m = machine();
  if (!m) return disconnect();
  connected = true;
  rememberedMon = remembered(monKey());
  // Opening a machine sets cfg to its own settings just before this, when cfg still reads as it was.
  const c = { ...cfg, ...resolve(shownId()) };
  const scale = wireScale(c);
  scaleSent(scale);
  askedMon = c.mon;
  statAsked = wantStats();
  if (!active()) firstFrameFrom = null;
  else if (!recoverAgain) firstFrameFrom = performance.now(); // Starting over goes on with the same wait.
  recoverAgain = false;
  logEvent("connect", { to: m.name, q: c.quality, scale, auto: c.scale === "auto", fps: c.fps, soft: c.soft, lossless: c.lossless });
  peekHost.call("open", { n: ++n, base: m.base, token: m.token, ...values(c, scale), vis: active(), stat: statAsked });
}

export function disconnect() {
  stopRetrying();
  viewport.unbind();
  if (connected) peekHost.call("close", {});
  connected = open = false;
  n++;
  retry = 250;
  failures = 0;
  recoveredAt = -Infinity;
  extras = true;
  videoOk = true;
  firstFrameFrom = null;
  firstFrameDrawn = undefined;
  setLive(false);
  setBlocked(false);
  dropPages();
  setMonitors([]);
}

function lost() {
  viewport.unbind();
  open = false;
  setLive(false);
  setBlocked(false);
  dropPages();
}

function again(delay: number, run: () => void) {
  if (!tabHidden() && !sleeping()) retryTimer = setTimeout(run, delay);
  else pendingReconnect = true;
}

/** A frame could not be read, and later ones build on it: start over. */
function recover(why: string) {
  const now = performance.now();
  if (why.startsWith("video:") && videoOk) {
    videoOk = false;
    recoverDelay = 0;
  } else {
    recoverDelay = now - recoveredAt > 10000 ? 0 : Math.min(Math.max(recoverDelay * 2, 250), 3000);
    if (recoverDelay) extras = false;
  }
  recoveredAt = now;
  recoverAgain = firstFrameFrom != null;
  console.error(`peek could not keep the picture up to date (${why}). Reconnecting…`);
  logEvent("recover", { why, delay: recoverDelay });
  lost();
  if (recoverDelay) setMessage("Reconnecting…");
  again(recoverDelay, connect);
}

function closed(code: number, why: string) {
  lost();
  logEvent("close", { code });
  const m = current();
  if (!m) return;
  if (code === CLOSE_BAD_TOKEN) {
    setMessage(`This app is no longer paired with ${m.name}. Run \`peek pair\` there to pair it again.`,
      { label: "Pair again", run: () => { disconnect(); requestRepair(m.host); } });
  } else if (code === CLOSE_BAD_ORIGIN) {
    setMessage(`${m.name} does not accept this app. Start peek there with --web https://peek.peculiarnewbie.com.`, RETRY);
  } else if (code === CLOSE_OUTDATED) {
    setMessage(`${m.name} runs a version of peek that this app does not match. Update peek there, and this app.`, RETRY);
  } else if (why === "address") {
    setMessage(`This app cannot connect to “${m.host}”. Pair ${m.name} again by the full name that \`peek pair\` prints.`);
  } else {
    failures++;
    setMessage(why === "certificate" ? `Could not verify the HTTPS certificate of ${m.name}. Retrying…`
      : failures <= 2 ? "Reconnecting…"
      : `Cannot reach ${m.name}. Retrying… (Is Tailscale connected on this device?)`);
    again(retry, connect);
    retry = Math.min(retry * 2, 3000);
  }
}

function message(m: any) {
  switch (m.t) {
    case "hello": {
      const mon: Monitor | undefined = m.monitors[m.mon];
      logEvent("hello", { version: m.version ?? null, mon: m.mon, monitor: mon ?? null });
      if (m.mon !== askedMon) viewport.unbind();
      viewport.bind(sock, send, extras ? Math.min(1, m.viewport ?? 0) : 0);
      setMonitors(m.monitors);
      setCfg((s) => { s.mon = m.mon; });
      setViewOnly(!!m.viewOnly);
      setClipboardOn(!!m.clipboard);
      askedMon = m.mon;
      if (mon) {
        rememberedMon = mon;
        const size = `${mon.w}x${mon.h}`;
        if (store.get(MON_KEY + monKey()) !== size) store.set(MON_KEY + monKey(), size);
      }
      checkScale(true, mon);
      setHostInfo({ version: m.version, monitors: m.monitors, mon: m.mon, viewOnly: m.viewOnly });
      break;
    }
    case "stat": recordHost(m); break;
    case "cur": hooks.cursor(m.c); break;
    case "blocked": setBlocked(m.v && !viewOnly()); break;
    case "clip": hooks.clip(m.s); break;
    case "clipimg": {
      const from = machine();
      if (from) peekHost.call("copyImage", { base: from.base, id: String(m.id) });
      break;
    }
    case "paircode": hooks.paircode(m); break;
    case "from": fromProvider(m.p, m.m); break;
    case "sas": setSasReply({ ok: !!m.ok, why: typeof m.why === "string" ? m.why : undefined }); break;
    case "pong": if (m.n === ping.n) { S.rtt += performance.now() - ping.at; S.pongs++; } break;
  }
}

/** Frames drawn since the last time Android told, each as listed in Pixels.java. */
function framesDrawn(w: number, h: number, list: number[][]) {
  if (!bottomDockObserved) {
    bottomDockObserved = true;
    setBottomInset(51);
  }
  drawnW = w;
  drawnH = h;
  resizeScreen(w, h);
  place();
  const at = performance.now(), r1 = (v: number) => Math.round(v * 10) / 10;
  for (const [seq, bytes, rects, hostUs, q, flags, copies, stretch, decodeUs] of list) {
    const host = hostUs / 1000, decode = decodeUs / 1000;
    countIn(bytes);
    S.frames++;
    S.rects += rects;
    S.host += host;
    S.client += decode;
    S.lastSize = bytes;
    S.lastKind = `q${q} ${flags & 1 ? "4:4:4" : "4:2:0"}, ${flags & 2 ? "sharp" : "moving"}` +
      (stretch > 1 ? `, ${stretch === 2 ? "half" : `1/${stretch}`} size` : "") +
      (flags & 8 ? (flags & 2 ? ", lossless text" : ", webp") : "") + (copies ? ", copy" : "");
    recordFrame({
      at: r1(at - decode), seq, bytes, w, h, rects, q, flags, copies, stretch,
      host: r1(host), decoded: r1(decode), drawn: r1(decode),
    });
  }
  if (firstFrameFrom != null) {
    recordFirst(firstFrameFrom, false, at);
    firstFrameFrom = null;
  }
  const drawn = firstFrameDrawn;
  firstFrameDrawn = undefined;
  drawn?.();
  viewport.afterAck?.(sock);
}

/** Android lost its side of the connection. */
export function reconnect() {
  if (!connected) return;
  lost();
  again(0, connect);
}

/** An image pasted on this phone, which Android holds: it goes to the machine as text there does. */
function pasteImage() {
  if (!open || viewOnly() || !clipboardOn() || !cfg.clipImages || (document.activeElement as any)?.id !== "kbd-text") return;
  peekHost.call("sendImage", {});
  for (const [c, d] of [["ControlLeft", 1], ["KeyV", 1], ["KeyV", 0], ["ControlLeft", 0]]) send({ t: "k", c, d });
}

/** Android's `screen` events. */
export function receive(kind: string, data: any) {
  if (kind === "image") return pasteImage();
  if (kind !== "screen" || !connected || data.n !== n) return;
  switch (data.t) {
    case "open":
      open = true;
      logEvent("open");
      retry = 250;
      failures = 0;
      setMessage("");
      setLive(true);
      // What changed while the socket was still connecting could not be sent.
      send({ t: "vis", v: active() });
      send({ t: "clipimg", on: wantImages() });
      if (wantStats() !== statAsked) send({ t: "cfg", stat: (statAsked = wantStats()) });
      if (cfg.mon !== askedMon) sendCfg(cfg);
      break;
    case "message": countIn(data.bytes); message(data.m); break;
    case "frames": framesDrawn(data.w, data.h, data.list); break;
    case "bad": recover(data.why); break;
    case "closed": closed(data.code, data.why); break;
  }
}

export function place() {
  if (!connected) return;
  const insetTop = peekHost.insetTop();
  peekHost.call("rect", {
    ...shownRect(),
    viewport: globalThis.innerWidth,
    insetTop,
    insetLeft: peekHost.insetLeft(),
    clipBottom: insetTop + areaH(),
  });
}
onViewChange(() => { place(); checkScale(); viewport.changed(); });
addEventListener("resize", () => checkScale());

createRoot(() => {
  createEffect(keepRecord, setRecording);
  createEffect(active, (v) => {
    logEvent(v ? "active" : "inactive");
    if (!v) viewport.inactive();
    send({ t: "vis", v });
    if (v) viewport.changed();
  });
  createEffect(wantStats, (on) => { if (live() && on !== statAsked) send({ t: "cfg", stat: (statAsked = on) }); });
  createEffect(() => !tabHidden() && !sleeping(), (awake) => {
    if (!awake) {
      if (retryTimer !== undefined) {
        stopRetrying();
        pendingReconnect = true;
      }
    } else if (pendingReconnect) {
      retry = 250;
      connect();
    }
  });
  createEffect(() => live() && statsMode() !== "off" && active(), (run) => {
    if (!run) return;
    const id = setInterval(() => {
      ping.n = (ping.n + 1) >>> 0;
      ping.at = performance.now();
      send({ t: "ping", n: ping.n });
    }, 500);
    return () => clearInterval(id);
  });
  createEffect(() => live() && active(), (run) => {
    if (!run) return;
    resetTick();
    const id = setInterval(tick, 1000);
    return () => { clearInterval(id); resetTick(true); };
  });
});
