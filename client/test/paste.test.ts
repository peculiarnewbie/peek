// Cmd+V and Ctrl+V with the clipboard on: what input.ts does with them,
// through the keymap, and what reaches the host.
import { describe, expect, test } from 'bun:test';
import { createKeymap, type KeyRule, type ShortcutRule } from '../src/keymap';
import type { Mod } from '../src/keynames';

type Sent = [string, boolean][];
const META = new Set(['MetaLeft', 'MetaRight']);

/** Settings, Keyboard's Mac presets (SettingsKeyboard.tsx). */
const SWAP: KeyRule[] = [
  { from: 'MetaLeft', to: 'ControlLeft' }, { from: 'MetaRight', to: 'ControlRight' },
  { from: 'ControlLeft', to: 'MetaLeft' }, { from: 'ControlRight', to: 'MetaRight' },
];
const combo = (mods: Mod[], key: string) => ({ mods, key });
const MAC_EDITING: ShortcutRule[] = ['KeyC', 'KeyV', 'KeyX', 'KeyZ']
  .map(key => ({ from: combo(['meta'], key), to: combo(['ctrl'], key) }));

/** A browser as input.ts drives the keymap. `metaHere`: Super stays in this
 *  browser (the setting, and fullscreen), as metaStaysHere says. */
function browser(opts: { mac?: boolean; altGr?: boolean; metaHere: boolean; keyMap?: KeyRule[]; shortcuts?: ShortcutRule[] }) {
  const sent: Sent = [];
  const out = (code: string, down: boolean) => { sent.push([code, down]); };
  const km = createKeymap(out, opts.mac ?? true, opts.altGr ?? false);
  km.configure(opts.keyMap ?? [], opts.shortcuts ?? []);
  const local = (code: string) => META.has(code) && opts.metaHere;
  let cmdPaste = false;
  return {
    km,
    sent,
    down: (code: string, key = '', at = 0) => km.down(code, false, local, key, at),
    up: (code: string) => km.up(code),
    /** The paste key's keydown: input.ts's paste branch. */
    pasteDown() {
      cmdPaste = (opts.mac ?? true) && (km.keptHere('KeyV') || !km.holdsModifier() && local('MetaLeft'));
    },
    /** The browser's paste event (or the timer): pressV. */
    pressV() {
      if (cmdPaste) {
        out('ControlLeft', true); out('KeyV', true); out('KeyV', false); out('ControlLeft', false);
      } else {
        km.down('KeyV', false, local);
        km.up('KeyV');
      }
    },
  };
}

/** Cmd (or Ctrl) held, V pressed, paste comes, both let go. */
function paste(b: ReturnType<typeof browser>, mod = 'MetaLeft') {
  b.down(mod);
  b.pasteDown();
  b.pressV();
  b.up(mod);
  return b.sent;
}

const CTRL_V: Sent = [['ControlLeft', true], ['KeyV', true], ['KeyV', false], ['ControlLeft', false]];

describe('Cmd+V on a Mac', () => {
  test('Cmd kept here: Ctrl+V on the host, and no Super', () => {
    expect(paste(browser({ metaHere: true }))).toEqual(CTRL_V);
  });

  test('Cmd sent to the machine (fullscreen, or Always): Super+V, as set', () => {
    expect(paste(browser({ metaHere: false }))).toEqual([
      ['MetaLeft', true], ['KeyV', true], ['KeyV', false], ['MetaLeft', false],
    ]);
  });

  test('Cmd+letter as Ctrl+letter, Cmd kept here: Ctrl+V', () => {
    expect(paste(browser({ metaHere: true, shortcuts: MAC_EDITING }))).toEqual(CTRL_V);
  });

  test('Cmd+letter as Ctrl+letter, Cmd sent: Ctrl+V with no Super tap', () => {
    const sent = paste(browser({ metaHere: false, shortcuts: MAC_EDITING }));
    expect(sent).toEqual(CTRL_V);
    expect(sent.some(([c]) => c === 'MetaLeft')).toBe(false);
  });

  test('Cmd+letter as Ctrl+letter, held across two pastes: Super never reaches the host', () => {
    const b = browser({ metaHere: false, shortcuts: MAC_EDITING });
    b.down('MetaLeft');
    b.pasteDown(); b.pressV();
    b.pasteDown(); b.pressV();
    b.up('MetaLeft');
    expect(b.sent).toEqual([...CTRL_V, ...CTRL_V]);
  });

  test('a shortcut remap of Cmd+V of the user\'s own wins over Ctrl+V', () => {
    const shortcuts = [{ from: combo(['meta'], 'KeyV'), to: combo(['ctrl', 'shift'], 'KeyV') }];
    expect(paste(browser({ metaHere: true, shortcuts }))).toEqual([
      ['ControlLeft', true], ['ShiftLeft', true], ['KeyV', true], ['KeyV', false], ['ShiftLeft', false], ['ControlLeft', false],
    ]);
  });

  for (const metaHere of [true, false]) {
    test(`Swap Cmd and Ctrl (Cmd ${metaHere ? 'kept here' : 'sent'}): one Ctrl, down until Cmd is let go`, () => {
      const b = browser({ metaHere, keyMap: SWAP });
      b.down('MetaLeft');
      b.pasteDown();
      b.pressV();
      // Cmd still held: so is Ctrl on the host.
      expect(b.sent).toEqual([['ControlLeft', true], ['KeyV', true], ['KeyV', false]]);
      b.up('MetaLeft');
      expect(b.sent).toEqual(CTRL_V);
    });
  }

  test('Swap Cmd and Ctrl with Cmd+letter as Ctrl+letter: Ctrl+V', () => {
    expect(paste(browser({ metaHere: false, keyMap: SWAP, shortcuts: MAC_EDITING }))).toEqual(CTRL_V);
  });

  test('Right Cmd kept here: Ctrl+V too', () => {
    expect(paste(browser({ metaHere: true }), 'MetaRight')).toEqual(CTRL_V);
  });

  test('a Cmd held since before this page saw it (Cmd+Tab back): as the setting says', () => {
    const here = browser({ metaHere: true });
    here.pasteDown(); here.pressV();
    expect(here.sent).toEqual(CTRL_V);
    const sent = browser({ metaHere: false });
    sent.pasteDown(); sent.pressV();
    expect(sent.sent).toEqual([['KeyV', true], ['KeyV', false]]);
  });
});

describe('Ctrl+V elsewhere', () => {
  test('plain Ctrl+V', () => {
    expect(paste(browser({ mac: false, metaHere: true }), 'ControlLeft')).toEqual(CTRL_V);
  });

  test('Windows: the Ctrl waiting to see if it is AltGr\'s goes down before the V', () => {
    const b = browser({ mac: false, altGr: true, metaHere: true });
    b.down('ControlLeft', 'Control', 0);
    b.pasteDown();
    expect(b.sent).toEqual([]);
    b.pressV();
    b.up('ControlLeft');
    expect(b.sent).toEqual(CTRL_V);
  });

  test('a shortcut remap of Ctrl+V takes the held-back Ctrl', () => {
    const shortcuts = [{ from: combo(['ctrl'], 'KeyV'), to: combo(['ctrl', 'shift'], 'KeyV') }];
    expect(paste(browser({ mac: false, metaHere: true, shortcuts }), 'ControlLeft')).toEqual([
      ['ControlLeft', true], ['ShiftLeft', true], ['KeyV', true], ['KeyV', false], ['ShiftLeft', false], ['ControlLeft', false],
    ]);
  });
});

describe('keptHere', () => {
  test('a key with Cmd kept here stays here (Cmd+R)', () => {
    const b = browser({ metaHere: true });
    b.down('MetaLeft');
    expect(b.km.keptHere('KeyR')).toBe(true);
    expect(b.down('KeyR')).toBe('browser');
  });

  test('not with Cmd sent, nor with nothing held', () => {
    const b = browser({ metaHere: false });
    expect(b.km.keptHere('KeyR')).toBe(false);
    b.down('MetaLeft');
    expect(b.km.keptHere('KeyR')).toBe(false);
  });

  test('not when a shortcut remap takes the combination', () => {
    const b = browser({ metaHere: true, shortcuts: MAC_EDITING });
    b.down('MetaLeft');
    expect(b.km.keptHere('KeyV')).toBe(false);
    expect(b.km.keptHere('KeyR')).toBe(true);
  });

  test('not when Cmd is remapped', () => {
    const b = browser({ metaHere: true, keyMap: SWAP });
    b.down('MetaLeft');
    expect(b.km.keptHere('KeyV')).toBe(false);
  });

  test('a modifier is never kept here', () => {
    const b = browser({ metaHere: true });
    b.down('MetaLeft');
    expect(b.km.keptHere('ShiftLeft')).toBe(false);
  });
});
