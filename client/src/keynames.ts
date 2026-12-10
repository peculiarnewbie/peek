// Key names for the remapping settings: the KeyboardEvent.code strings the
// host can press, grouped for display, with a human name for each.

export type KeyOS = 'mac' | 'windows' | 'linux' | 'chromeos' | 'ios' | 'android' | 'other';

/** This browser's OS: navigator.userAgentData?.platform when present, else
 *  navigator.platform / userAgent. iPadOS that reports MacIntel with touch
 *  points > 1 counts as 'ios'. */
export const CLIENT_OS: KeyOS = detectOS();

function detectOS(): KeyOS {
  if (typeof navigator === 'undefined') return 'other';
  const uaData = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform;
  const platform = navigator.platform ?? '';
  const ua = navigator.userAgent ?? '';
  const raw = (uaData || platform || ua).toLowerCase();
  const all = `${platform} ${ua}`.toLowerCase();
  // iPadOS in desktop mode reports MacIntel / Macintosh, but has touch.
  if (raw.includes('macintel') || platform.toLowerCase().includes('macintel')) {
    if ((navigator.maxTouchPoints ?? 0) > 1) return 'ios';
  }
  if (/iphone|ipad|ipod/.test(raw) || /iphone|ipad|ipod/.test(all)) return 'ios';
  if (raw.includes('android') || all.includes('android')) return 'android';
  if (raw.includes('cros') || all.includes('cros')) return 'chromeos';
  if (raw.includes('mac')) return 'mac';
  if (raw.includes('win')) return 'windows';
  if (raw.includes('linux')) return 'linux';
  if (all.includes('win')) return 'windows';
  if (all.includes('mac')) return 'mac';
  if (all.includes('linux')) return 'linux';
  return 'other';
}

export type Mod = 'ctrl' | 'alt' | 'shift' | 'meta';

/** Modifier codes and which modifier each is: ControlLeft/Right -> ctrl,
 *  AltLeft/Right -> alt, ShiftLeft/Right -> shift, MetaLeft/Right -> meta
 *  (also 'OSLeft'/'OSRight', old Firefox names, -> meta). */
export const MOD_OF: Readonly<Record<string, Mod>> = {
  ControlLeft: 'ctrl', ControlRight: 'ctrl',
  AltLeft: 'alt', AltRight: 'alt',
  ShiftLeft: 'shift', ShiftRight: 'shift',
  MetaLeft: 'meta', MetaRight: 'meta',
  OSLeft: 'meta', OSRight: 'meta',
};

/** Display order for modifiers (the same on mac: ctrl, alt, shift, meta). */
export const MODS: readonly Mod[] = ['ctrl', 'alt', 'shift', 'meta'];

export type KeyGroup = 'Modifiers' | 'Letters' | 'Digits' | 'Function' | 'Navigation' | 'Editing' | 'Symbols' | 'Numpad' | 'Locks' | 'International' | 'Media' | 'System';
export interface KeyInfo { code: string; group: KeyGroup }

const inGroup = (group: KeyGroup, codes: readonly string[]): KeyInfo[] =>
  codes.map(code => ({ code, group }));

/** Every code the host can press, in display order, grouped. */
export const KEYS: readonly KeyInfo[] = [
  ...inGroup('Modifiers', ['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight']),
  ...inGroup('Letters', [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(c => `Key${c}`)),
  ...inGroup('Digits', [...'0123456789'].map(d => `Digit${d}`)),
  ...inGroup('Function', Array.from({ length: 24 }, (_, i) => `F${i + 1}`)),
  ...inGroup('Navigation', ['Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']),
  ...inGroup('Editing', ['Backspace', 'Tab', 'Enter', 'Space', 'Insert', 'Delete']),
  ...inGroup('Symbols', ['Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Semicolon', 'Quote', 'Backquote', 'Backslash', 'Comma', 'Period', 'Slash']),
  ...inGroup('Numpad', [
    ...[...'0123456789'].map(d => `Numpad${d}`),
    'NumpadSubtract', 'NumpadAdd', 'NumpadDecimal', 'NumpadEnter', 'NumpadDivide', 'NumpadEqual', 'NumpadComma', 'NumpadMultiply',
  ]),
  ...inGroup('Locks', ['CapsLock', 'NumLock', 'ScrollLock']),
  ...inGroup('International', ['IntlBackslash', 'IntlRo', 'IntlYen', 'Lang1', 'Lang2', 'KanaMode', 'Convert', 'NonConvert']),
  ...inGroup('Media', [
    'AudioVolumeMute', 'AudioVolumeDown', 'AudioVolumeUp',
    'MediaPlayPause', 'MediaStop', 'MediaTrackNext', 'MediaTrackPrevious',
    'BrowserBack', 'BrowserForward', 'BrowserRefresh', 'BrowserHome', 'BrowserSearch',
  ]),
  ...inGroup('System', ['Escape', 'PrintScreen', 'Pause', 'ContextMenu']),
];

const KNOWN = new Set(KEYS.map(k => k.code));

/** Names that are not just the code with the capitals split apart. */
const LABELS: Readonly<Record<string, string>> = {
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Backquote: '`', Backslash: '\\', Comma: ',', Period: '.', Slash: '/',
  PageUp: 'Page Up', PageDown: 'Page Down',
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  ContextMenu: 'Menu',
  IntlBackslash: 'ISO \\', IntlRo: 'Ro', IntlYen: 'Yen', Lang1: 'Hangul / Kana', Lang2: 'Hanja / Eisu',
  NumpadMultiply: 'Numpad *', NumpadDivide: 'Numpad /', NumpadSubtract: 'Numpad -', NumpadAdd: 'Numpad +',
  NumpadDecimal: 'Numpad .', NumpadComma: 'Numpad ,', NumpadEqual: 'Numpad =', NumpadEnter: 'Numpad Enter',
  AudioVolumeMute: 'Volume Mute', AudioVolumeDown: 'Volume Down', AudioVolumeUp: 'Volume Up',
  MediaPlayPause: 'Play/Pause', MediaStop: 'Stop', MediaTrackNext: 'Next Track', MediaTrackPrevious: 'Previous Track',
  BrowserBack: 'Browser Back', BrowserForward: 'Browser Forward', BrowserRefresh: 'Browser Refresh', BrowserHome: 'Browser Home', BrowserSearch: 'Browser Search',
};

/** Name of a modifier on its own, unsided: 'Ctrl', 'Alt'/'Option', 'Shift',
 *  'Cmd'/'Win'/'Super'. */
export function modLabel(mod: Mod, os: KeyOS = CLIENT_OS): string {
  switch (mod) {
    case 'ctrl': return 'Ctrl';
    case 'shift': return 'Shift';
    case 'alt': return os === 'mac' || os === 'ios' ? 'Option' : 'Alt';
    case 'meta': return os === 'mac' || os === 'ios' ? 'Cmd' : os === 'windows' ? 'Win' : 'Super';
  }
}

/** Human name of a key. Unknown codes return the code unchanged. */
export function keyLabel(code: string, os: KeyOS = CLIENT_OS): string {
  const mod = MOD_OF[code];
  if (mod) {
    const side = code.endsWith('Left') ? 'Left ' : code.endsWith('Right') ? 'Right ' : '';
    return side + modLabel(mod, os);
  }
  const label = LABELS[code];
  if (label !== undefined) return label;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return `Numpad ${code.slice(6)}`;
  if (/^F[0-9]+$/.test(code)) return code;
  if (!KNOWN.has(code)) return code;
  return code.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
}

/** A combination for display: mods in MODS order joined with '+', then the
 *  key, e.g. 'Ctrl+Shift+Z', 'Cmd+C' on mac. A modifier key as `code` with no
 *  mods gives just its label. */
export function comboLabel(mods: readonly Mod[], code: string, os: KeyOS = CLIENT_OS): string {
  const key = keyLabel(code, os);
  const ordered = MODS.filter(m => mods.includes(m));
  return ordered.length ? [...ordered.map(m => modLabel(m, os)), key].join('+') : key;
}
