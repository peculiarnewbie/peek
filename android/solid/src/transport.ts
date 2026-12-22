// The Android backend owns the desktop WebSocket, tile decoding, and retained bitmap.
// Control messages, metadata, clipboard, stats, and viewport geometry cross this interface.
declare const peekHost: any;

import { current } from "../../../client/src/hosted";
import {
  cfg,
  monitors,
  setBlocked,
  setClipboardOn,
  setCfg,
  setLive,
  setMessage,
  setMonitors,
  setSasReply,
  setSentScale,
  setViewOnly,
  statsMode,
} from "../../../client/src/state";
import { areaH, effectiveScale, onViewChange, resizeScreen, setBottomInset, shownRect, view } from "../../../client/src/screen";
import { countIn, countOut, recordFirst, resetTick, S, tick } from "../../../client/src/stats";

export const hooks: { clip?: (text: string) => void; clipImage?: (png: Blob) => void; cursor?: (css: string) => void } = {};
export const BIN_CLIPBOARD_PNG = 1;
export const sendBinary = () => false;

let active = false;
let first: (() => void) | null = null;
let bottomDockObserved = false;
let startedAt = 0;
let firstRecorded = false;
let tickTimer: ReturnType<typeof setInterval> | null = null;

export function machine() {
  const m = current();
  return m ? { base: "https://" + m.host, token: m.token, name: m.name } : null;
}

export function send(m: Record<string, unknown>) {
  if (!active) return false;
  const json = JSON.stringify(m);
  countOut(json.length);
  peekHost.call("send", m);
  return true;
}

function options(c: typeof cfg) {
  const mon = monitors()[c.mon];
  const s = effectiveScale(c.scale, mon, view.z);
  setSentScale(s);
  return {
    t: "cfg",
    q: c.quality,
    scale: s,
    auto: c.scale === "auto",
    fps: c.fps,
    mon: c.mon,
    lossless: c.lossless,
    soft: c.soft,
    copy: true,
    stat: statsMode() !== "off",
  };
}

export function sendCfg(c: typeof cfg) {
  send(options(c));
}

export function onFirstFrame(callback: () => void) {
  first = callback;
  return () => {
    if (first === callback) first = null;
  };
}

export function connect() {
  const m = machine();
  if (!m) return;
  active = true;
  startedAt = performance.now();
  firstRecorded = false;
  resetTick(true);
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = setInterval(tick, 1000);
  peekHost.call("open", { ...m, ...options(cfg) });
}

export function disconnect() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  if (active) peekHost.call("close", {});
  active = false;
  setLive(false);
}

export function place() {
  if (!active) return;
  const insetTop = peekHost.insetTop();
  const insetLeft = peekHost.insetLeft();
  peekHost.call("rect", {
    ...shownRect(),
    viewport: globalThis.innerWidth,
    insetTop,
    insetLeft,
    clipBottom: insetTop + areaH(),
  });
}

onViewChange(place);

export function receive(kind: string, data: any) {
  if (!active) return;
  if (kind === "frame") {
    if (!bottomDockObserved) {
      bottomDockObserved = true;
      setBottomInset(51);
    }
    resizeScreen(data.w, data.h);
    place();
    if (typeof data.bytes === "number") {
      countIn(data.bytes);
      S.frames++;
      S.rects += data.tiles ?? 1;
      S.lastSize = data.bytes;
      S.lastKind = data.kind ?? "tile";
      if (typeof data.decodeMs === "number") S.client += data.decodeMs;
      if (typeof data.captureMs === "number") S.host += data.captureMs;
    }
    if (!firstRecorded) {
      firstRecorded = true;
      recordFirst(startedAt, false, performance.now());
    }
    setMessage("");
    setLive(true);
    first?.();
    first = null;
  } else if (kind === "hello") {
    setViewOnly(!!data.viewOnly);
    setClipboardOn(!!data.clipboard);
    if (Array.isArray(data.monitors)) setMonitors(data.monitors);
    if (typeof data.mon === "number") setCfg((s) => { s.mon = data.mon; });
  } else if (kind === "clip" && typeof data.text === "string") {
    hooks.clip?.(data.text);
  } else if (kind === "cursor" && typeof data.c === "string") {
    hooks.cursor?.(data.c);
  } else if (kind === "blocked") {
    setBlocked(!!data.v);
  } else if (kind === "sas") {
    setSasReply(!!data.ok, data.reason);
  } else if (kind === "error") {
    setMessage(data.message || "Connection lost.");
    setLive(false);
  }
}
