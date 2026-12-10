// Mouse, wheel, keyboard and clipboard, from this browser to the host.
import { createEffect, createRoot } from 'solid-js';
import { release, setSleep, showSettings } from './actions';
import { BIN_CLIPBOARD_PNG, hooks, send, sendBinary } from './connection';
import { cv, focusScreen, shownRect } from './screen';
import {
  active, autoSlept, cfg, clipboardOn, isTouch, live, MAX_CLIP_IMAGE, onPage, recordingKeys, settingsOpen, sleeping, viewOnly,
} from './state';
import { clamp01 } from './util';
import { current, HOSTED } from './hosted';
import { createKeymap } from './keymap';
import { CLIENT_OS, type Mod } from './keynames';

// ---- mouse ----
function pos(e: PointerEvent): [number, number] {
  const r = shownRect();
  return [clamp01((e.clientX - r.left) / r.width), clamp01((e.clientY - r.top) / r.height)];
}
/** MouseEvent.buttons bit -> button index understood by the host. */
const BUTTON_BITS = [[1, 0], [2, 2], [4, 1], [8, 3], [16, 4]];
let held = 0;
let pendingMove: [number, number] | null = null, moveQueued: number | null = null;
/** A click that only closed the settings panel. */
let swallowing = false;

function flushMove() {
  if (onPage()) { clearPointerInput(); return; }
  if (!pendingMove) { moveQueued = null; return; }
  const [x, y] = pendingMove;
  pendingMove = null;
  send({ t: 'm', x, y });
  // The trailing packet used this frame's slot. Reopen it after an idle frame.
  moveQueued = requestAnimationFrame(flushMove);
}
/** Pointer moves go out at most once per animation frame. Positions are 0..1 of the screen. */
export function sendMove(x: number, y: number) {
  if (onPage()) return;
  if (moveQueued !== null) { pendingMove = [x, y]; return; }
  send({ t: 'm', x, y });
  moveQueued = requestAnimationFrame(flushMove);
}
/** b: 0 left, 1 middle, 2 right. A press or release also places the pointer, so a pending move is dropped. */
export function sendButton(b: number, down: boolean, x: number, y: number) {
  pendingMove = null;
  if (down) keys.flush();
  send({ t: 'b', b, d: down ? 1 : 0, x, y });
}
// Diffing `buttons` (rather than trusting pointerdown/up) handles chorded
// clicks, where the second button only shows up as a pointermove.
function pointer(e: PointerEvent) {
  // A page covers the screen, which is frozen behind it: a click there would
  // land on the machine unseen.
  if (onPage()) {
    clearPointerInput();
    if (held) { held = 0; send({ t: 'rel' }); }
    return;
  }
  syncMods(e);
  const [x, y] = pos(e);
  const now = e.type === 'pointerup' || e.type === 'pointercancel' ? e.buttons & held : e.buttons;
  if (now !== held) {
    pendingMove = null;
    if (now & ~held) keys.flush();
    for (const [bit, b] of BUTTON_BITS) {
      if ((now ^ held) & bit) send({ t: 'b', b, d: now & bit ? 1 : 0, x, y });
    }
    held = now;
  } else if (e.type === 'pointermove') {
    sendMove(x, y);
  }
}
// Fingers are handled in touch.ts; these are for the mouse and pen.
cv.addEventListener('pointerdown', e => {
  if (e.pointerType === 'touch') return;
  focusScreen();
  e.preventDefault();
  if (settingsOpen()) { swallowing = true; showSettings(false); return; }
  try { cv.setPointerCapture(e.pointerId); } catch {}
  pointer(e);
});
cv.addEventListener('pointermove', e => { if (e.pointerType !== 'touch' && !swallowing) pointer(e); });
cv.addEventListener('pointerup', e => {
  if (e.pointerType === 'touch') return;
  e.preventDefault();
  if (swallowing) { if (!e.buttons) swallowing = false; return; }
  pointer(e);
});
cv.addEventListener('pointercancel', e => {
  if (e.pointerType === 'touch') return;
  clearPointerInput();
  held = 0; swallowing = false; send({ t: 'rel' });
});
for (const type of ['contextmenu', 'mousedown', 'mouseup', 'auxclick', 'dragstart']) {
  cv.addEventListener(type, e => e.preventDefault());
}

let wheelX = 0, wheelY = 0, wheelQueued: number | null = null;
function sendWheel() {
  const dx = Math.trunc(wheelX), dy = Math.trunc(wheelY);
  if (!dx && !dy) return false;
  wheelX -= dx; wheelY -= dy;
  keys.flush();
  send({ t: 'w', dx, dy });
  return true;
}
function flushWheel() {
  if (onPage()) { clearPointerInput(); return; }
  wheelQueued = sendWheel() ? requestAnimationFrame(flushWheel) : null;
}
cv.addEventListener('wheel', e => {
  e.preventDefault();
  if (onPage()) { clearPointerInput(); return; }
  syncMods(e);
  // Normalise to Windows wheel units (120 per notch).
  const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 480 : 1.2;
  wheelX += e.deltaX * unit; wheelY -= e.deltaY * unit;
  if (wheelQueued === null && sendWheel()) wheelQueued = requestAnimationFrame(flushWheel);
}, { passive: false });

function clearPointerInput() {
  if (moveQueued !== null) cancelAnimationFrame(moveQueued);
  if (wheelQueued !== null) cancelAnimationFrame(wheelQueued);
  moveQueued = wheelQueued = null;
  pendingMove = null;
  wheelX = wheelY = 0;
}
createRoot(() => createEffect(onPage, page => { if (page) clearPointerInput(); }));

// ---- clipboard ----
// Host -> client: the host tells us when its clipboard text changes.
// Client -> host: on Ctrl+V we let the browser raise its own `paste` event,
// which is the one way to read the local clipboard on a plain-HTTP page,
// send that text (or image) to the host, and only then press V there.
// Every paste is sent: the host skips text its clipboard already holds, and
// only it knows whether setting its clipboard worked.
const clipbuf = document.createElement('textarea');
clipbuf.id = 'clipbuf';
clipbuf.tabIndex = -1;
clipbuf.setAttribute('aria-hidden', 'true');
document.body.append(clipbuf);

hooks.clip = text => {
  if (window.isSecureContext && navigator.clipboard) {
    navigator.clipboard.writeText(text).catch(() => copyViaSelection(text));
  } else if (!isTouch()) copyViaSelection(text);
  // (On a touch screen, selecting text in a box would bring up the phone's keyboard.)
};
// Only sent when this page may take it (wantImages): HTTPS, the setting on,
// and the screen showing. Chrome also wants the page focused; Firefox, a key
// press or click shortly before, which a copy on the remote always is.
hooks.clipImage = png => {
  navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
    .catch(err => console.warn('could not put the host\'s image on this clipboard', err));
};
// Works on plain HTTP, but only shortly after a key press or click, which a
// copy on the remote always is.
function copyViaSelection(text: string) {
  clipbuf.value = text;
  clipbuf.select();
  try { document.execCommand('copy'); } catch {}
  clipbuf.value = '';
  focusScreen();
}

/** ms to wait for the browser's paste event. Only a browser that never
 *  raises one (Safari, outside a text field) waits this long. */
const PASTE_WAIT = 300;
/** As the host's limits (server.rs): anything larger is not sent. */
const MAX_CLIP_TEXT = 1 << 20;
let pasteTimer: ReturnType<typeof setTimeout> | null = null;
/** The V of a paste, pressed on the host when the paste comes: its key-up stays here. */
let swallowV = false;
const MAC = CLIENT_OS === 'mac' || CLIENT_OS === 'ios';
/** The paste awaited came from Cmd+V with Cmd kept in this browser (not
 *  remapped, and no shortcut remap for Cmd+V): the host, which pastes on
 *  Ctrl+V, gets Ctrl pressed around the V. Not tried on a Mac yet. */
let cmdPaste = false;
function pressV() {
  if (cmdPaste) {
    send({ t: 'k', c: 'ControlLeft', d: 1 });
    send({ t: 'k', c: 'KeyV', d: 1 }); send({ t: 'k', c: 'KeyV', d: 0 });
    send({ t: 'k', c: 'ControlLeft', d: 0 });
  } else {
    // As any other key: through remaps, with the modifiers held on the host.
    keys.down('KeyV', false, metaStaysHere);
    keys.up('KeyV');
  }
}
/** The browser fires `paste` for the key just pressed; if it does not (empty
 *  or non-text clipboard), the timer presses V anyway. */
function awaitPaste(cmd: boolean) {
  cmdPaste = cmd;
  if (!pasteTimer) pasteTimer = setTimeout(() => { pasteTimer = null; pressV(); }, PASTE_WAIT);
}
/** Typing in this page's own text fields (the keyboard bar's, the machine
 *  list's) is not for the host. */
const ownField = (e: Event) => {
  const t = e.target as Element | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') && t.id !== 'clipbuf';
};
document.addEventListener('paste', e => {
  if (ownField(e)) return;
  e.preventDefault();
  if (!pasteTimer) return;                       // not a paste we are waiting for
  clearTimeout(pasteTimer); pasteTimer = null;
  const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
  // Text wins when there is both: copied spreadsheet cells come with a
  // picture of themselves.
  const image = !text && cfg.clipImages ? pastedImage(e.clipboardData) : null;
  if (image) {
    // Pressed even if the image could not be sent: the host pastes what it has.
    void sendImage(image).finally(pressV);
    return;
  }
  if (text && text.length <= MAX_CLIP_TEXT) send({ t: 'clip', s: text });
  pressV();
});

function pastedImage(data: DataTransfer | null): File | null {
  for (const file of data?.files ?? []) if (file.type.startsWith('image/')) return file;
  return null;
}

/** The host's clipboard takes PNG; anything else is redrawn as PNG here. */
async function sendImage(file: File) {
  let png: Blob | null = file;
  if (file.type !== 'image/png') {
    try {
      const bitmap = await createImageBitmap(file);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width; canvas.height = bitmap.height;
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
      bitmap.close();
      png = await new Promise<Blob | null>(done => canvas.toBlob(done, 'image/png'));
    } catch { png = null; }
  }
  if (!png || png.size > MAX_CLIP_IMAGE) {
    console.warn(png ? `pasted image too large (${png.size} bytes)` : 'pasted image could not be read');
    return;
  }
  sendBinary(BIN_CLIPBOARD_PNG, new Uint8Array(await png.arrayBuffer()));
}

// ---- keyboard ----
// Keys go by where they are on the keyboard (`code`): the host's layout
// decides what they type. Remaps (Settings, Keyboard) apply on the way:
// keymap.ts.
const META = new Set(['MetaLeft', 'MetaRight']);
const keys = createKeymap((c, d) => { send({ t: 'k', c, d: d ? 1 : 0 }); }, MAC, CLIENT_OS === 'windows');
/** Modifier keys let go of while this page was not told (the desktop took
 *  the key-up): every key and mouse event says which are down. AltGr on
 *  Linux is not Alt to the browser, but it is Right Alt. */
function syncMods(e: KeyboardEvent | MouseEvent, except?: string) {
  if (!keys.holdsModifier()) return;
  keys.sync((code: string, mod: Mod) =>
    mod === 'ctrl' ? e.ctrlKey : mod === 'shift' ? e.shiftKey : mod === 'meta' ? e.metaKey
      : e.altKey || (code === 'AltRight' && e.getModifierState('AltGraph')), except);
}
createRoot(() => createEffect(() => JSON.stringify([cfg.keyMap, cfg.shortcuts]), () => {
  // Keys held under the old remaps would be let go as the new ones say.
  release.all();
  keys.configure(cfg.keyMap, cfg.shortcuts);
}));
/** Super (Win, Cmd) stays in this browser unless set to go: by default it
 *  goes only in fullscreen, where the desktop here does not also act on it.
 *  Keys pressed with it held stay here too (Cmd+R, Cmd+W on a Mac). */
function metaStaysHere(code: string) {
  return META.has(code) && (cfg.metaKey === 'never' || (cfg.metaKey === 'fullscreen' && !document.fullscreenElement));
}
/** A key handled here (wake, close settings); its release stays here too. */
let swallowKey: string | null = null;
/** Whether this is the browser's paste shortcut, so the paste can bring this
 *  computer's clipboard along. */
function pasteKeys(e: KeyboardEvent) {
  if (e.code !== 'KeyV' || e.altKey || e.shiftKey || !clipboardOn() || viewOnly()) return false;
  return MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}
function key(e: KeyboardEvent, down: boolean) {
  if (!e.code || e.code === 'Unidentified' || ownField(e) || (HOSTED && !current()) || onPage()) return;
  if (!down && e.code === swallowKey) { swallowKey = null; e.preventDefault(); return; }
  if (settingsOpen()) {
    // Keys are for the settings (recording a remap), not the host.
    if (down && e.code === 'Escape' && !recordingKeys()) { e.preventDefault(); swallowKey = e.code; showSettings(false); }
    return;
  }
  if (sleeping()) {
    // Nothing goes to the host while asleep; browser shortcuts keep working.
    if (down && (e.code === 'Space' || e.code === 'Enter')) {
      e.preventDefault(); swallowKey = e.code; setSleep(false);
    }
    return;
  }
  // Nothing to send to, so leave every key to the browser (F5, Ctrl+R).
  if (!live()) { swallowV = false; keys.reset(); return; }
  if (down && !e.repeat && pasteKeys(e)) {
    // Not prevented, so the browser fires `paste`; V is pressed on the host
    // then. Held-back modifiers wait for that V: a shortcut remap may take them.
    swallowV = true;
    // A Cmd held since before this page saw it (Cmd+Tab back here) is
    // unknown to the keymap: kept here or not as the setting says.
    awaitPaste(MAC && (keys.keptHere('KeyV') || !keys.holdsModifier() && metaStaysHere('MetaLeft')));
    return;
  }
  if (e.code === 'KeyV' && swallowV) {
    if (!down) swallowV = false;
    e.preventDefault();
    return;
  }
  syncMods(e, e.code);
  const outcome = down ? keys.down(e.code, e.repeat, metaStaysHere, e.key, e.timeStamp) : keys.up(e.code);
  if (outcome === 'host') e.preventDefault();
}
addEventListener('keydown', e => key(e, true), true);
addEventListener('keyup', e => key(e, false), true);
// ---- focus ----
release.all = () => { clearPointerInput(); held = 0; swallowV = false; keys.reset(); send({ t: 'rel' }); };
addEventListener('blur', () => {
  release.all();
  // Into a provider's page (Frame.tsx): still this window, so no pause.
  if (document.activeElement instanceof HTMLIFrameElement) return;
  if (cfg.autoSleep && !sleeping()) setSleep(true, true);
});
// Only an automatic pause ends on its own; one the user chose stays.
addEventListener('focus', () => { if (sleeping() && autoSlept()) setSleep(false); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) release.all();
  send({ t: 'vis', v: active() });
});
