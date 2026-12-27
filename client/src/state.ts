// State shared by the UI and the connection. Plain signals, so imperative
// code (input, the socket) and components read and write the same values.
import { createMemo, createRoot, createSignal, createStore, flush } from 'solid-js';
import { current, HOSTED, shownPage } from './hosted';
import { resolve, type Settings } from './settings';
import { NATIVE, store } from './util';

export { FPS_STEPS, QUALITY, type Quality, type Scale } from './settings';

/** The settings in effect for the machine shown (settings.ts), its monitor,
 *  and this browser's own: whether to pause while in the background. */
export type Cfg = Settings & { mon: number; autoSleep: boolean };
export const [cfg, setCfg] = createStore<Cfg>({
  ...resolve(HOSTED ? current()?.id ?? null : null),
  mon: parseInt(store.get('mon') ?? '', 10) || 0,
  autoSleep: store.get('pause') !== '0',
});

/** The largest image sent either way, as PNG (MAX_CLIPBOARD_IMAGE in server.rs). */
export const MAX_CLIP_IMAGE = 8 << 20;
/** This page may put an image on the clipboard: only an HTTPS page may, or the Android app. */
export const COPY_IMAGES = NATIVE || window.isSecureContext && typeof ClipboardItem !== 'undefined' && !!navigator.clipboard?.write;
/** Whether the host should send images copied there. */
export const wantImages = () => cfg.clipImages && COPY_IMAGES;

export interface Monitor { w: number; h: number }

// From the host.
export const [monitors, setMonitors] = createSignal<Monitor[]>([]);
export const [viewOnly, setViewOnly] = createSignal(false);
export const [clipboardOn, setClipboardOn] = createSignal(false);
/** The window in front on the host is elevated and ignores our input. */
export const [blocked, setBlocked] = createSignal(false);
/** The resolution the host was last asked for on this connection: 1 full, 2 half. */
export const [sentScale, setSentScale] = createSignal<1 | 2>(1);

// Connection.
export const [live, setLive] = createSignal(false);
/** Optional hosted desktop controls may fetch data after the first draw. */
export const [desktopReady, setDesktopReady] = createSignal(false);
/** A button on the status card: a link, or something to do. */
export interface MessageAction { label: string; href?: string; run?: () => void }
const [messageText, setMessageText] = createSignal('');
const [messageAction, setMessageAction] = createSignal<MessageAction | null>(null);
/** Centred status card; empty hides it. */
export const message = messageText;
export { messageAction };
/** Shows `text` on the status card, with a button if given; a new message
 *  without one drops the old button. */
export function setMessage(text: string, action: MessageAction | null = null) {
  setMessageText(text);
  setMessageAction(action);
}

// Sleep: the connection stays open but the host sends nothing.
export const [sleeping, setSleeping] = createSignal(false);
/** Paused by "Pause when unfocused" rather than by the user. */
export const [autoSlept, setAutoSlept] = createSignal(false);
/** The provider in the machine client's panel, if any. */
export const [framed, setFramed] = createSignal<string | null>(null);
/** The socket handshake needs the new route's visibility immediately, even
 *  before effects run to unmount the previous page. */
export const onPage = createRoot(() => createMemo(() => !!framed() || (HOSTED && !!shownPage())));
/** Whether this browser tab is hidden (backgrounded or minimized). */
export const [tabHidden, setTabHidden] = createSignal(document.hidden);
document.addEventListener('visibilitychange', () => { setTabHidden(document.hidden); flush(); });
/** The host only sends the screen while this is true. */
export const active = () => !tabHidden() && !sleeping() && !onPage();

// Panels.
export const [settingsOpen, setSettingsOpen] = createSignal(false);
/** Settings is waiting for a key to be pressed (a remap being set up). */
export const [recordingKeys, setRecordingKeys] = createSignal(false);
export const [pinned, setPinned] = createSignal(store.get('pin') === '1');
export type StatsMode = 'off' | 'open';
// An older 'folded' (from before hover) counts as open.
export const [statsMode, setStatsMode] = createSignal<StatsMode>(
  ['open', 'folded'].includes(store.get('stats') ?? '') ? 'open' : 'off');
export const [statsPinned, setStatsPinned] = createSignal(store.get('stats-pin') === '1');
export const [fullscreen, setFullscreen] = createSignal(false);
/** On-screen keyboard dock shown on a non-touch browser, as a fallback. */
export const [kbdOpen, setKbdOpen] = createSignal(false);

// Touch screens.
export type TouchMode = 'trackpad' | 'direct';
/** Trackpad: a finger moves a cursor, as on a laptop. Direct: the finger is the cursor. */
export const [touchMode, setTouchMode] = createSignal<TouchMode>(
  store.get('touch') === 'direct' ? 'direct' : 'trackpad');
/** Keep the last few minutes of the stream for Stats' Download (statlog.ts). */
export const [keepRecord, setKeepRecord] = createSignal(store.get('stats-record') !== '0');
/** A strip at the right edge that one finger scrolls on (components/ScrollStrip.tsx). */
export const [scrollStrip, setScrollStrip] = createSignal(store.get('scroll-strip') === '1');
/** This browser has been used with a finger (or has no fine pointer at all). */
export const [isTouch, setIsTouch] = createSignal(matchMedia('(pointer: coarse)').matches);
/** The toolbar, opened by a tap; there is no hover to open it on a touch screen. */
export const [barOpen, setBarOpen] = createSignal(false);
/** The toolbar's Send keys menu (components/SendKeys.tsx). */
export const [keysMenu, setKeysMenu] = createSignal(false);
/** What the machine said of the last Ctrl+Alt+Del: sent, or why not. */
export const [sasReply, setSasReply] = createSignal<{ ok: boolean; why?: string } | null>(null);
