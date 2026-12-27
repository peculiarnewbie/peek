// Things the UI and input handling both do.
import { createEffect, createRoot, flush, untrack } from 'solid-js';
import { send, sendCfg } from './connection';
import { current, HOSTED } from './hosted';
import { field, keyUp, releaseModifiers, setDock } from './keyboard';
import { resolve, same, setSetting, type Scope, type SettingKey, type Settings } from './settings';
import {
  active, cfg, COPY_IMAGES, kbdOpen, pinned, setAutoSlept, setCfg, setKbdOpen, setPinned, setSettingsOpen, setSleeping,
  setKeepRecord, setScrollStrip, setStatsMode, setStatsPinned, setTouchMode, sleeping, statsPinned, touchMode, type StatsMode,
} from './state';
import { focusScreen } from './screen';
import { store } from './util';

/** Losing focus means we may never see the key-up; have the host let go of everything. */
export const release = { all: () => {} };

// The connection stays open, so resuming is instant, but the host stops
// capturing and sending (and frees the capture after a few seconds).
export function setSleep(v: boolean, auto = false) {
  if (sleeping() === v) return;
  setSleeping(v); setAutoSlept(v && auto);
  flush();   // so active() below sees it
  if (v) release.all();
  send({ t: 'vis', v: active() });
  if (!v) focusScreen();
}

/** The machine shown, whose own settings apply (null on a machine's own page,
 *  which knows of no other machine). */
export const shownId = (): Scope => HOSTED ? current()?.id ?? null : null;

const STREAM: SettingKey[] = ['quality', 'scale', 'soft', 'lossless', 'fps'];

/** Make `cfg` what the settings say for the machine shown, and tell the host
 *  what changed. Called before connecting, and whenever a setting changes. */
export function syncCfg() {
  const next = resolve(shownId());
  const streamChanged = STREAM.some(k => !same(cfg[k], next[k]));
  const clipChanged = cfg.clipImages !== next.clipImages;
  setCfg(s => { Object.assign(s, next); });
  if (streamChanged) sendCfg({ ...next, mon: cfg.mon, autoSleep: cfg.autoSleep });
  if (clipChanged) send({ t: 'clipimg', on: next.clipImages && COPY_IMAGES });
}
createRoot(() => {
  createEffect(() => JSON.stringify(resolve(shownId())), () => untrack(syncCfg));
  createEffect(() => cfg.lockKeys, () => lockKeys());
});

/** Set several settings at once, at `scope`. */
export function change(scope: Scope, values: Partial<Settings>) {
  for (const [k, v] of Object.entries(values)) setSetting(scope, k as SettingKey, v as never);
}

/** Pause while this window is in the background: this browser's choice, for every machine. */
export function setAutoSleep(v: boolean) {
  setCfg(s => { s.autoSleep = v; });
  store.set('pause', v ? 1 : 0);
}

/** The monitor shown: this browser's choice, remembered per machine by the connection. */
export function pickMonitor(mon: number) {
  setCfg(s => { s.mon = mon; });
  store.set('mon', mon);
  sendCfg({ ...cfg, mon });   // cfg itself still has the one before
}

export function showSettings(open: boolean) {
  // Keys typed while it is open are for it, not the host.
  if (open) release.all();
  setSettingsOpen(open);
  focusScreen();
}

export function setStats(mode: StatsMode) {
  setStatsMode(mode);
  store.set('stats', mode);
}

export function togglePin() {
  const v = !pinned();
  setPinned(v);
  store.set('pin', v ? 1 : 0);
  focusScreen();
}

export function toggleTouchMode() {
  const v = touchMode() === 'trackpad' ? 'direct' : 'trackpad';
  setTouchMode(v);
  store.set('touch', v);
}

export function keepStatsRecord(v: boolean) {
  setKeepRecord(v);
  store.set('stats-record', v ? 1 : 0);
}

export function showScrollStrip(v: boolean) {
  setScrollStrip(v);
  store.set('scroll-strip', v ? 1 : 0);
}

export function toggleKeyboard() {
  const v = !kbdOpen();
  setKbdOpen(v);
  if (v) setDock('keys');
  else {
    keyUp();
    releaseModifiers();
    field.el?.blur();
  }
  focusScreen();
}

export function toggleStatsPin() {
  const v = !statsPinned();
  setStatsPinned(v);
  store.set('stats-pin', v ? 1 : 0);
  focusScreen();
}

export async function toggleFullscreen() {
  if (document.fullscreenElement) await document.exitFullscreen();
  else {
    // Firefox and Safari: Escape and the browser's own shortcuts (Ctrl+W)
    // come to the page; Esc held down leaves. Chromium ignores the option.
    await document.documentElement.requestFullscreen({ keyboardLock: cfg.lockKeys ? 'browser' : 'none' } as FullscreenOptions);
    lockKeys();
  }
  focusScreen();
}

type KeyboardLock = { lock?: () => Promise<void>; unlock?: () => void };
const keyboardApi = () => (navigator as Navigator & { keyboard?: KeyboardLock }).keyboard;
/** Chromium: the keys this computer's desktop would take (Alt+Tab, Super)
 *  come to the page while it is fullscreen. Asked for once, it applies
 *  every time the page goes fullscreen, until let go. */
export function lockKeys() {
  if (cfg.lockKeys) keyboardApi()?.lock?.().catch(() => {});
  else keyboardApi()?.unlock?.();
}
