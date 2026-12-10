// AltGr from Windows, and modifiers whose key-up was lost (keymap.ts).
import { describe, expect, test } from 'bun:test';
import { createKeymap, type ShortcutRule } from '../src/keymap';
import type { Mod } from '../src/keynames';

type Sent = [string, boolean][];
const neverLocal = () => false;

/** A Windows keymap (AltGr handling on), recording what reaches the host. */
function windows(wait = 100) {
  const sent: Sent = [];
  const km = createKeymap((code, down) => { sent.push([code, down]); }, false, true, wait);
  return {
    km,
    sent,
    down: (code: string, at = 0, key = '', repeat = false) => km.down(code, repeat, neverLocal, key, at),
    up: (code: string) => km.up(code),
  };
}

describe('AltGr from Windows', () => {
  test('the fake Left Ctrl before AltGr never reaches the host', () => {
    const r = windows();
    r.down('ControlLeft', 1000, 'Control');
    r.down('AltRight', 1000, 'AltGraph');
    r.down('KeyQ', 1100, '@');
    r.up('KeyQ');
    r.up('ControlLeft'); // Windows' fake one, on release
    r.up('AltRight');
    expect(r.sent).toEqual([
      ['AltRight', true], ['KeyQ', true], ['KeyQ', false], ['AltRight', false],
    ]);
  });

  test('the fake Ctrl repeating while AltGr is held is dropped too', () => {
    const r = windows();
    r.down('ControlLeft', 0, 'Control');
    r.down('AltRight', 5, 'AltGraph');
    r.down('ControlLeft', 500, 'Control', true);
    r.down('AltRight', 500, 'AltGraph', true);
    expect(r.sent).toEqual([['AltRight', true]]);
  });

  test('a real Ctrl goes down before the next key, in order', () => {
    const r = windows();
    r.down('ControlLeft', 0, 'Control');
    expect(r.sent).toEqual([]);
    r.down('KeyC', 30, 'c');
    r.up('KeyC');
    r.up('ControlLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true], ['KeyC', true], ['KeyC', false], ['ControlLeft', false],
    ]);
  });

  test('Ctrl then Right Alt that is plain Alt (US layout) keeps both', () => {
    const r = windows();
    r.down('ControlLeft', 0, 'Control');
    r.down('AltRight', 1, 'Alt');
    expect(r.sent).toEqual([['ControlLeft', true], ['AltRight', true]]);
  });

  test('Ctrl, then AltGr pressed later on purpose, keeps the Ctrl', () => {
    const r = windows();
    r.down('ControlLeft', 0, 'Control');
    r.down('AltRight', 80, 'AltGraph');
    expect(r.sent).toEqual([['ControlLeft', true], ['AltRight', true]]);
  });

  test('a quick Ctrl tap is still a tap', () => {
    const r = windows();
    r.down('ControlLeft', 0, 'Control');
    r.up('ControlLeft');
    expect(r.sent).toEqual([['ControlLeft', true], ['ControlLeft', false]]);
  });

  test('a Ctrl held alone goes down after the wait', async () => {
    const r = windows(5);
    r.down('ControlLeft', 0, 'Control');
    expect(r.sent).toEqual([]);
    await Bun.sleep(20);
    expect(r.sent).toEqual([['ControlLeft', true]]);
  });

  test('a click (flush) sends a waiting Ctrl first: Ctrl+click', () => {
    const r = windows();
    r.down('ControlLeft', 0, 'Control');
    r.km.flush();
    expect(r.sent).toEqual([['ControlLeft', true]]);
  });

  test('AltGr remapped to Super becomes Super alone', () => {
    const r = windows();
    r.km.configure([{ from: 'AltRight', to: 'MetaLeft' }], []);
    r.down('ControlLeft', 0, 'Control');
    r.down('AltRight', 0, 'AltGraph');
    r.down('KeyT', 50, 't');
    r.up('KeyT');
    r.up('ControlLeft');
    r.up('AltRight');
    expect(r.sent).toEqual([
      ['MetaLeft', true], ['KeyT', true], ['KeyT', false], ['MetaLeft', false],
    ]);
  });

  test('reset forgets a waiting Ctrl', async () => {
    const r = windows(5);
    r.down('ControlLeft', 0, 'Control');
    r.km.reset();
    await Bun.sleep(20);
    expect(r.sent).toEqual([]);
  });

  test('off on other systems: Ctrl goes down at once', () => {
    const sent: Sent = [];
    const km = createKeymap((c, d) => { sent.push([c, d]); });
    km.down('ControlLeft', false, neverLocal, 'Control', 0);
    km.down('AltRight', false, neverLocal, 'AltGraph', 0);
    expect(sent).toEqual([['ControlLeft', true], ['AltRight', true]]);
  });
});

/** Which modifiers an event says are down. */
const flags = (...down: Mod[]) => (_code: string, mod: Mod) => down.includes(mod);

function rig(mac = false) {
  const sent: Sent = [];
  const km = createKeymap((code, down) => { sent.push([code, down]); }, mac);
  return { km, sent, clear: () => { sent.length = 0; } };
}

describe('sync: modifiers whose key-up was lost', () => {
  test('a Ctrl the desktop kept the key-up of is let go of on the next event', () => {
    const r = rig();
    r.km.down('ControlLeft', false, neverLocal);
    r.clear();
    r.km.sync(flags());
    expect(r.sent).toEqual([['ControlLeft', false]]);
    expect(r.km.holdsModifier()).toBe(false);
  });

  test('modifiers still down stay down', () => {
    const r = rig();
    r.km.down('ShiftLeft', false, neverLocal);
    r.km.down('ControlLeft', false, neverLocal);
    r.clear();
    r.km.sync(flags('ctrl', 'shift'));
    expect(r.sent).toEqual([]);
    r.km.sync(flags('shift'));
    expect(r.sent).toEqual([['ControlLeft', false]]);
  });

  test('the event\'s own key is left to the event', () => {
    const r = rig();
    r.km.down('ShiftLeft', false, neverLocal);
    r.clear();
    // Some browsers report a modifier's own key-down before its flag is set.
    r.km.sync(flags(), 'ShiftLeft');
    expect(r.sent).toEqual([]);
  });

  test('a held-back modifier is dropped, not tapped', () => {
    const r = rig();
    const rule: ShortcutRule = { from: { mods: ['meta'], key: 'KeyC' }, to: { mods: ['ctrl'], key: 'KeyC' } };
    r.km.configure([], [rule]);
    r.km.down('MetaLeft', false, neverLocal);
    expect(r.sent).toEqual([]);
    r.km.sync(flags());
    expect(r.sent).toEqual([]);
    expect(r.km.holdsModifier()).toBe(false);
  });

  test('a remapped modifier is checked by the key pressed here', () => {
    const r = rig();
    r.km.configure([{ from: 'AltRight', to: 'MetaLeft' }], []);
    r.km.down('AltRight', false, neverLocal);
    r.clear();
    r.km.sync(flags('alt'));
    expect(r.sent).toEqual([]);
    r.km.sync(flags('meta')); // Super on the host is not Alt here
    expect(r.sent).toEqual([['MetaLeft', false]]);
  });

  test('keys remapped to a modifier are not checked (no flag for them)', () => {
    const r = rig();
    r.km.configure([{ from: 'CapsLock', to: 'ControlLeft' }], []);
    r.km.down('CapsLock', false, neverLocal);
    r.clear();
    r.km.sync(flags());
    expect(r.sent).toEqual([]);
  });

  test('a modifier that a shortcut remap took off the host is just forgotten', () => {
    const r = rig();
    const rule: ShortcutRule = { from: { mods: ['ctrl'], key: 'KeyA' }, to: { mods: ['meta'], key: 'KeyA' } };
    r.km.configure([], [rule]);
    r.km.down('ControlLeft', false, neverLocal);
    r.km.down('KeyA', false, neverLocal);
    r.km.up('KeyA');
    r.clear();
    r.km.sync(flags());
    expect(r.sent).toEqual([]);
    expect(r.km.holdsModifier()).toBe(false);
  });

  test('Super kept in this browser is forgotten without reaching the host', () => {
    const r = rig();
    r.km.down('MetaLeft', false, () => true);
    r.km.sync(flags());
    expect(r.sent).toEqual([]);
    expect(r.km.holdsModifier()).toBe(false);
  });

  test('on a Mac, a lost Cmd key-up also lets go of keys pressed with it', () => {
    const r = rig(true);
    r.km.down('MetaLeft', false, neverLocal);
    r.km.down('KeyV', false, neverLocal);
    r.clear();
    r.km.sync(flags());
    expect(r.sent).toEqual([['MetaLeft', false], ['KeyV', false]]);
  });
});
