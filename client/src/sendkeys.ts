// The Send keys menu's own combinations: those this computer's desktop keeps
// for itself, so the browser never sees them. Each can be left out of the
// menu (Settings, Keyboard: `hideKeys`).
import type { Combo } from './keymap';
import type { Mod } from './keynames';

export interface BuiltInKey { combo: Combo; does?: string }
const c = (key: string, ...mods: Mod[]): Combo => ({ mods, key });

/** Ctrl+Alt+Del: sent another way (sendSas), and only to Windows. */
export const SAS: Combo = c('Delete', 'ctrl', 'alt');

/** For a Windows machine. */
export const WINDOWS_KEYS: BuiltInKey[] = [
  { combo: c('Escape', 'ctrl', 'shift'), does: 'Task Manager' },
  { combo: c('Tab', 'alt'), does: 'The last window' },
  { combo: c('MetaLeft'), does: 'Start' },
  { combo: c('KeyR', 'meta'), does: 'Run' },
  { combo: c('KeyD', 'meta'), does: 'The desktop' },
  { combo: c('F4', 'alt'), does: 'Close the window' },
  { combo: c('PrintScreen'), does: 'Screenshot' },
];
/** For any other. */
export const OTHER_KEYS: BuiltInKey[] = [
  { combo: c('MetaLeft') },
  { combo: c('Tab', 'alt'), does: 'Switch windows' },
  { combo: c('F4', 'alt'), does: 'Close the window' },
  { combo: c('PrintScreen'), does: 'Screenshot' },
];

/** Every built-in combination, once, as Settings lists them, with whether
 *  it is offered only for Windows. */
export const ALL_BUILT_IN: { combo: Combo; windows: boolean }[] = [
  { combo: SAS, windows: true },
  ...WINDOWS_KEYS.map(k => ({ combo: k.combo, windows: !OTHER_KEYS.some(o => sameCombo(o.combo, k.combo)) })),
];

export function sameCombo(a: Combo, b: Combo): boolean {
  return a.key === b.key && a.mods.length === b.mods.length && a.mods.every(m => b.mods.includes(m));
}
