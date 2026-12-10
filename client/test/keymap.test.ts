import { describe, expect, test } from 'bun:test';
import { createKeymap, type ShortcutRule } from '../src/keymap';

type Sent = [string, boolean][];

/** A keymap plus the record of every `out(code, down)` call it makes. */
function rig(mac = false) {
  const sent: Sent = [];
  const km = createKeymap((code, down) => {
    sent.push([code, down]);
  }, mac);
  const neverLocal = () => false;
  return {
    km,
    sent,
    down: (code: string, local: (code: string) => boolean = neverLocal) => km.down(code, false, local),
    repeat: (code: string, local: (code: string) => boolean = neverLocal) => km.down(code, true, local),
    up: (code: string) => km.up(code),
    clear: () => {
      sent.length = 0;
    },
  };
}

const META_C_TO_CTRL_C: ShortcutRule = {
  from: { mods: ['meta'], key: 'KeyC' },
  to: { mods: ['ctrl'], key: 'KeyC' },
};

describe('no rules configured', () => {
  test('every key down and up passes through unchanged, outcome host', () => {
    const r = rig();
    expect(r.down('KeyA')).toBe('host');
    expect(r.down('Digit1')).toBe('host');
    expect(r.down('F5')).toBe('host');
    expect(r.sent).toEqual([
      ['KeyA', true],
      ['Digit1', true],
      ['F5', true],
    ]);
    expect(r.up('Digit1')).toBe('host');
    expect(r.up('KeyA')).toBe('host');
    expect(r.up('F5')).toBe('host');
    expect(r.sent).toEqual([
      ['KeyA', true],
      ['Digit1', true],
      ['F5', true],
      ['Digit1', false],
      ['KeyA', false],
      ['F5', false],
    ]);
  });

  test('modifiers are sent immediately on down, both sides and OS names', () => {
    const r = rig();
    const mods = [
      'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
      'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight',
    ];
    for (const code of mods) expect(r.down(code)).toBe('host');
    expect(r.sent).toEqual(mods.map(code => [code, true] as [string, boolean]));
    for (const code of [...mods].reverse()) expect(r.up(code)).toBe('host');
    expect(r.sent).toEqual([
      ...mods.map(code => [code, true] as [string, boolean]),
      ...[...mods].reverse().map(code => [code, false] as [string, boolean]),
    ]);
  });

  test('keys pressed around a modifier keep their order on the host', () => {
    const r = rig();
    r.down('ShiftLeft');
    r.down('KeyA');
    r.down('KeyB');
    r.up('KeyA');
    r.up('ShiftLeft');
    r.up('KeyB');
    expect(r.sent).toEqual([
      ['ShiftLeft', true],
      ['KeyA', true],
      ['KeyB', true],
      ['KeyA', false],
      ['ShiftLeft', false],
      ['KeyB', false],
    ]);
  });
});

describe('key remaps', () => {
  test('AltRight for MetaLeft: the physical key never reaches the host', () => {
    const r = rig();
    r.km.configure([{ from: 'AltRight', to: 'MetaLeft' }], []);
    expect(r.down('AltRight')).toBe('host');
    expect(r.down('KeyT')).toBe('host');
    expect(r.up('KeyT')).toBe('host');
    expect(r.up('AltRight')).toBe('host');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['KeyT', true],
      ['KeyT', false],
      ['MetaLeft', false],
    ]);
  });

  test('a plain key can be remapped to another plain key', () => {
    const r = rig();
    r.km.configure([{ from: 'KeyA', to: 'KeyB' }], []);
    r.down('KeyA');
    r.up('KeyA');
    expect(r.sent).toEqual([
      ['KeyB', true],
      ['KeyB', false],
    ]);
  });

  test('remaps are not chained: A becomes B, and B (pressed itself) becomes C', () => {
    const r = rig();
    r.km.configure(
      [
        { from: 'KeyA', to: 'KeyB' },
        { from: 'KeyB', to: 'KeyC' },
      ],
      [],
    );
    r.down('KeyA');
    r.up('KeyA');
    r.down('KeyB');
    r.up('KeyB');
    expect(r.sent).toEqual([
      ['KeyB', true],
      ['KeyB', false],
      ['KeyC', true],
      ['KeyC', false],
    ]);
  });

  test('a modifier can be remapped to a non-modifier', () => {
    const r = rig();
    r.km.configure([{ from: 'MetaLeft', to: 'KeyX' }], []);
    expect(r.down('MetaLeft')).toBe('host');
    expect(r.up('MetaLeft')).toBe('host');
    expect(r.sent).toEqual([
      ['KeyX', true],
      ['KeyX', false],
    ]);
  });

  test('configure replaces the previous rules', () => {
    const r = rig();
    r.km.configure([{ from: 'AltRight', to: 'MetaLeft' }], [META_C_TO_CTRL_C]);
    r.km.configure([], []);
    // AltRight is itself again, and Meta no longer waits for a shortcut.
    r.down('AltRight');
    r.down('MetaLeft');
    expect(r.sent).toEqual([
      ['AltRight', true],
      ['MetaLeft', true],
    ]);
  });
});

describe('local modifiers', () => {
  const metaLeftLocal = (code: string) => code === 'MetaLeft';

  test('a local Meta is not sent, and keys under it stay in the browser', () => {
    const r = rig();
    expect(r.down('MetaLeft', metaLeftLocal)).toBe('host');
    expect(r.sent).toEqual([]);
    expect(r.down('KeyC', metaLeftLocal)).toBe('browser');
    expect(r.down('KeyR', metaLeftLocal)).toBe('browser');
    expect(r.sent).toEqual([]);
    expect(r.up('KeyC')).toBe('browser');
    expect(r.up('KeyR')).toBe('browser');
    expect(r.up('MetaLeft')).toBe('host');
    expect(r.sent).toEqual([]);
  });

  test('local is asked per code: MetaRight is sent when only MetaLeft is local', () => {
    const r = rig();
    r.down('MetaLeft', metaLeftLocal);
    r.down('MetaRight', metaLeftLocal);
    expect(r.sent).toEqual([['MetaRight', true]]);
    r.up('MetaLeft');
    r.up('MetaRight');
    expect(r.sent).toEqual([
      ['MetaRight', true],
      ['MetaRight', false],
    ]);
  });

  test('local is not only about Meta: any modifier the callback claims stays here', () => {
    const r = rig();
    const local = (code: string) => code === 'ControlLeft';
    expect(r.down('ControlLeft', local)).toBe('host');
    expect(r.down('KeyC', local)).toBe('browser');
    expect(r.up('KeyC')).toBe('browser');
    expect(r.up('ControlLeft')).toBe('host');
    expect(r.sent).toEqual([]);
  });

  test('local() is not consulted for plain keys', () => {
    const r = rig();
    const asked: string[] = [];
    const local = (code: string) => {
      asked.push(code);
      return true;
    };
    expect(r.down('KeyA', local)).toBe('host');
    expect(r.sent).toEqual([['KeyA', true]]);
    expect(asked).toEqual([]);
  });

  test('local() is not consulted for a remapped modifier key', () => {
    const r = rig();
    r.km.configure([{ from: 'AltRight', to: 'MetaLeft' }], []);
    const asked: string[] = [];
    const local = (code: string) => {
      asked.push(code);
      return true; // would make it local, if asked
    };
    expect(r.down('AltRight', local)).toBe('host');
    expect(r.sent).toEqual([['MetaLeft', true]]);
    expect(asked).toEqual([]);
    r.up('AltRight');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['MetaLeft', false],
    ]);
  });

  test('local() is not consulted when MetaLeft is remapped away to ControlLeft', () => {
    const r = rig();
    r.km.configure([{ from: 'MetaLeft', to: 'ControlLeft' }], []);
    expect(r.down('MetaLeft', () => true)).toBe('host');
    r.down('KeyC');
    r.up('KeyC');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
  });

  test('a modifier pressed after a local one is still sent normally', () => {
    const r = rig();
    r.down('MetaLeft', metaLeftLocal);
    // Shift is not local, so it goes down on the host even under local Meta.
    expect(r.down('ShiftLeft', metaLeftLocal)).toBe('host');
    expect(r.sent).toEqual([['ShiftLeft', true]]);
    // And a plain key under both is still the browser's.
    expect(r.down('KeyC', metaLeftLocal)).toBe('browser');
    expect(r.up('KeyC')).toBe('browser');
    expect(r.up('ShiftLeft')).toBe('host');
    expect(r.up('MetaLeft')).toBe('host');
    expect(r.sent).toEqual([
      ['ShiftLeft', true],
      ['ShiftLeft', false],
    ]);
  });
});

describe('shortcut remaps', () => {
  test('Meta+C becomes exactly Ctrl+C; Meta itself never reaches the host', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    // Meta starts a rule, so it is held back: nothing sent yet.
    expect(r.down('MetaLeft')).toBe('host');
    expect(r.sent).toEqual([]);
    expect(r.down('KeyC')).toBe('host');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
    ]);
    expect(r.up('KeyC')).toBe('host');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
    // Releasing Meta sends nothing: the host never saw it go down.
    expect(r.up('MetaLeft')).toBe('host');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
  });

  test('the same, with Meta local: the shortcut still fires and Meta is never sent', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    const local = (code: string) => code === 'MetaLeft';
    expect(r.down('MetaLeft', local)).toBe('host');
    expect(r.sent).toEqual([]);
    expect(r.down('KeyC', local)).toBe('host');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
    ]);
    expect(r.up('KeyC')).toBe('host');
    expect(r.up('MetaLeft', local)).toBe('host');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
  });

  test('holding Meta and pressing C twice gives two full Ctrl+C', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft');
    for (let i = 0; i < 2; i++) {
      r.down('KeyC');
      r.up('KeyC');
    }
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
  });

  test('Meta pressed and released alone (not local) is sent as a tap', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft');
    expect(r.sent).toEqual([]);
    expect(r.up('MetaLeft')).toBe('host');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['MetaLeft', false],
    ]);
  });

  test('Meta held, then a key with no rule: Meta flushes down first, then the key', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft');
    expect(r.down('KeyX')).toBe('host');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['KeyX', true],
    ]);
    r.up('KeyX');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['KeyX', true],
      ['KeyX', false],
      ['MetaLeft', false],
    ]);
  });

  test('Meta can be released before the plain key it flushed', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft');
    r.down('KeyX');
    r.up('MetaLeft');
    r.up('KeyX');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['KeyX', true],
      ['MetaLeft', false],
      ['KeyX', false],
    ]);
  });

  test('the rule does not fire without its modifier', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    // Ctrl does not start any rule here, so it is simply sent.
    r.down('ControlLeft');
    expect(r.sent).toEqual([['ControlLeft', true]]);
    r.down('KeyC');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
    ]);
    r.up('KeyC');
    r.up('ControlLeft');
  });

  test('the rule does not fire with an extra modifier held', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft'); // waiting
    r.down('ShiftLeft'); // not in any from: sent at once
    expect(r.sent).toEqual([['ShiftLeft', true]]);
    // Meta+Shift+C is not Meta+C, so C goes out under Meta+Shift as-is.
    r.down('KeyC');
    expect(r.sent).toEqual([
      ['ShiftLeft', true],
      ['MetaLeft', true],
      ['KeyC', true],
    ]);
    r.up('KeyC');
    r.up('MetaLeft');
    r.up('ShiftLeft');
    expect(r.sent).toEqual([
      ['ShiftLeft', true],
      ['MetaLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['MetaLeft', false],
      ['ShiftLeft', false],
    ]);
  });

  test('a rule can strip all modifiers', () => {
    const r = rig();
    r.km.configure([], [{ from: { mods: ['meta'], key: 'KeyC' }, to: { mods: [], key: 'KeyC' } }]);
    r.down('MetaLeft');
    r.down('KeyC');
    r.up('KeyC');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['KeyC', true],
      ['KeyC', false],
    ]);
  });

  test('a rule can change the key', () => {
    const r = rig();
    r.km.configure([], [{ from: { mods: ['meta'], key: 'KeyC' }, to: { mods: ['ctrl'], key: 'KeyV' } }]);
    r.down('MetaLeft');
    r.down('KeyC');
    r.up('KeyC');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyV', true],
      ['KeyV', false],
      ['ControlLeft', false],
    ]);
  });

  test('added modifiers go down in to.mods order and up in reverse', () => {
    const r = rig();
    r.km.configure([], [{ from: { mods: ['meta'], key: 'KeyC' }, to: { mods: ['shift', 'ctrl'], key: 'KeyC' } }]);
    r.down('MetaLeft');
    r.down('KeyC');
    expect(r.sent).toEqual([
      ['ShiftLeft', true],
      ['ControlLeft', true],
      ['KeyC', true],
    ]);
    r.up('KeyC');
    expect(r.sent).toEqual([
      ['ShiftLeft', true],
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
      ['ShiftLeft', false],
    ]);
  });

  test('several from-modifiers: all must be held, and all are replaced', () => {
    const r = rig();
    r.km.configure(
      [],
      [{ from: { mods: ['meta', 'shift'], key: 'KeyC' }, to: { mods: ['ctrl', 'shift'], key: 'KeyC' } }],
    );
    r.down('MetaLeft');
    r.down('ShiftLeft');
    expect(r.sent).toEqual([]); // both held back
    r.down('KeyC');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['ShiftLeft', true],
      ['KeyC', true],
    ]);
    r.up('KeyC');
    r.up('MetaLeft');
    r.up('ShiftLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['ShiftLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ShiftLeft', false],
      ['ControlLeft', false],
    ]);
  });

  test('a rule with no from-modifiers fires on the bare key', () => {
    const r = rig();
    r.km.configure([], [{ from: { mods: [], key: 'KeyA' }, to: { mods: ['ctrl'], key: 'KeyB' } }]);
    r.down('KeyA');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyB', true],
    ]);
    r.up('KeyA');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyB', true],
      ['KeyB', false],
      ['ControlLeft', false],
    ]);
  });

  test('the first matching rule wins', () => {
    const r = rig();
    r.km.configure(
      [],
      [
        META_C_TO_CTRL_C,
        { from: { mods: ['meta'], key: 'KeyC' }, to: { mods: ['shift'], key: 'KeyC' } },
      ],
    );
    r.down('MetaLeft');
    r.down('KeyC');
    r.up('KeyC');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
  });

  test('the rule’s key is matched after key remaps', () => {
    const r = rig();
    r.km.configure(
      [{ from: 'KeyC', to: 'KeyV' }],
      [{ from: { mods: ['ctrl'], key: 'KeyV' }, to: { mods: ['ctrl', 'shift'], key: 'KeyV' } }],
    );
    r.down('ControlLeft'); // Ctrl starts this rule: held back
    expect(r.sent).toEqual([]);
    r.down('KeyC'); // remapped to KeyV, which the rule matches
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['ShiftLeft', true],
      ['KeyV', true],
    ]);
    r.up('KeyC');
    r.up('ControlLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['ShiftLeft', true],
      ['KeyV', true],
      ['KeyV', false],
      ['ShiftLeft', false],
      ['ControlLeft', false],
    ]);
  });

  test('a remapped modifier counts as the modifier it maps to', () => {
    const r = rig();
    r.km.configure([{ from: 'AltRight', to: 'MetaLeft' }], [META_C_TO_CTRL_C]);
    r.down('AltRight'); // becomes Meta, which waits
    expect(r.sent).toEqual([]);
    r.down('KeyC');
    r.up('KeyC');
    r.up('AltRight');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
  });

  test('the to.key of a rule is not itself remapped by key rules', () => {
    const r = rig();
    r.km.configure(
      [{ from: 'KeyV', to: 'KeyZ' }],
      [{ from: { mods: ['meta'], key: 'KeyC' }, to: { mods: ['ctrl'], key: 'KeyV' } }],
    );
    r.down('MetaLeft');
    r.down('KeyC');
    r.up('KeyC');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyV', true],
      ['KeyV', false],
      ['ControlLeft', false],
    ]);
  });
});

describe('flush()', () => {
  test('sends waiting modifiers down; a second flush and the release add nothing extra', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft');
    r.km.flush();
    expect(r.sent).toEqual([['MetaLeft', true]]);
    r.km.flush();
    expect(r.sent).toEqual([['MetaLeft', true]]);
    r.up('MetaLeft'); // sent, not waiting: a plain up, no tap pair
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['MetaLeft', false],
    ]);
  });

  test('flushes several waiting modifiers in the order they were pressed', () => {
    const r = rig();
    r.km.configure(
      [],
      [{ from: { mods: ['meta', 'ctrl'], key: 'KeyX' }, to: { mods: [], key: 'KeyX' } }],
    );
    r.down('ControlLeft');
    r.down('MetaLeft');
    expect(r.sent).toEqual([]);
    r.km.flush();
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['MetaLeft', true],
    ]);
  });

  test('after a shortcut, flush sends the used modifier down (Super+drag)', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft');
    r.down('KeyC');
    r.up('KeyC');
    r.clear();
    // The click: Meta, replaced by the shortcut moments ago, goes down now.
    r.km.flush();
    expect(r.sent).toEqual([['MetaLeft', true]]);
    r.down('KeyX');
    r.up('KeyX');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['KeyX', true],
      ['KeyX', false],
      ['MetaLeft', false],
    ]);
  });

  test('flush is a no-op for local and already-sent modifiers, and with nothing held', () => {
    const r = rig();
    r.km.flush();
    r.down('ControlLeft'); // sent immediately (no rules)
    const local = (code: string) => code === 'MetaLeft';
    r.down('MetaLeft', local); // local
    r.km.flush();
    expect(r.sent).toEqual([['ControlLeft', true]]);
  });
});

describe('modifiers already sent when a rule fires', () => {
  test('a wanted modifier already down stays down and is not pressed again', () => {
    const r = rig();
    r.km.configure(
      [],
      [{ from: { mods: ['meta'], key: 'KeyC' }, to: { mods: ['meta', 'shift'], key: 'KeyC' } }],
    );
    r.down('MetaLeft'); // waiting
    r.km.flush(); // a click sends Meta down for real
    expect(r.sent).toEqual([['MetaLeft', true]]);
    r.down('KeyC');
    // Meta is not pressed a second time; only the added Shift goes down.
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['ShiftLeft', true],
      ['KeyC', true],
    ]);
    r.up('KeyC'); // releases C and the added Shift, but Meta is still held here
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['ShiftLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ShiftLeft', false],
      ['MetaLeft', false],
    ]);
  });

  test('Shift kept down by a rule after flush; unwanted Meta is released first', () => {
    const r = rig();
    r.km.configure(
      [],
      [
        META_C_TO_CTRL_C,
        { from: { mods: ['meta', 'shift'], key: 'KeyX' }, to: { mods: ['shift'], key: 'KeyX' } },
      ],
    );
    r.down('MetaLeft'); // waiting (starts both rules)
    r.down('ShiftLeft'); // waiting (starts the second)
    r.km.flush(); // both go down on the host, in press order
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['ShiftLeft', true],
    ]);
    r.down('KeyX');
    // Meta is not wanted: released before the key. Shift is wanted and
    // already down: neither released nor pressed again.
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['ShiftLeft', true],
      ['MetaLeft', false],
      ['KeyX', true],
    ]);
    r.up('KeyX');
    r.up('ShiftLeft');
    r.up('MetaLeft'); // already released by the rule: nothing more
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['ShiftLeft', true],
      ['MetaLeft', false],
      ['KeyX', true],
      ['KeyX', false],
      ['ShiftLeft', false],
    ]);
  });

  test('several unwanted sent modifiers are released in press order, before the key', () => {
    const r = rig();
    r.km.configure(
      [],
      [{ from: { mods: ['meta', 'shift'], key: 'KeyX' }, to: { mods: ['ctrl'], key: 'KeyX' } }],
    );
    r.down('ShiftLeft');
    r.down('MetaLeft');
    r.km.flush();
    r.down('KeyX');
    expect(r.sent).toEqual([
      ['ShiftLeft', true],
      ['MetaLeft', true],
      ['ShiftLeft', false],
      ['MetaLeft', false],
      ['ControlLeft', true],
      ['KeyX', true],
    ]);
    r.up('KeyX');
    expect(r.sent).toEqual([
      ['ShiftLeft', true],
      ['MetaLeft', true],
      ['ShiftLeft', false],
      ['MetaLeft', false],
      ['ControlLeft', true],
      ['KeyX', true],
      ['KeyX', false],
      ['ControlLeft', false],
    ]);
  });

  test('an unwanted sent modifier is re-pressed only when a non-rule key comes later', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft'); // waiting
    r.km.flush(); // Meta down on the host
    r.down('KeyC'); // rule wants Ctrl only: Meta up, then Ctrl and C down
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['MetaLeft', false],
      ['ControlLeft', true],
      ['KeyC', true],
    ]);
    r.up('KeyC');
    r.clear();
    // Meta is still held here but up on the host. A rule key does not
    // re-press it...
    r.down('KeyC');
    r.up('KeyC');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
    // ...but the next plain key flushes it down again first.
    r.down('KeyX');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
      ['MetaLeft', true],
      ['KeyX', true],
    ]);
    r.up('KeyX');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
      ['MetaLeft', true],
      ['KeyX', true],
      ['KeyX', false],
      ['MetaLeft', false],
    ]);
  });
});

describe('repeat', () => {
  test('repeat of a held sent key re-sends its key down', () => {
    const r = rig();
    r.down('KeyA');
    expect(r.repeat('KeyA')).toBe('host');
    expect(r.sent).toEqual([
      ['KeyA', true],
      ['KeyA', true],
    ]);
    r.up('KeyA');
  });

  test('repeat of a remapped key re-sends the mapped key down', () => {
    const r = rig();
    r.km.configure([{ from: 'AltRight', to: 'MetaLeft' }], []);
    r.down('AltRight');
    r.repeat('AltRight'); // a modifier repeat: nothing (see below)
    r.down('KeyT');
    r.repeat('KeyT');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['KeyT', true],
      ['KeyT', true],
    ]);
  });

  test('repeat of a modifier sends nothing, sent or waiting', () => {
    const r = rig();
    r.down('ControlLeft');
    expect(r.repeat('ControlLeft')).toBe('host');
    expect(r.sent).toEqual([['ControlLeft', true]]);
    r.up('ControlLeft');

    const r2 = rig();
    r2.km.configure([], [META_C_TO_CTRL_C]);
    r2.down('MetaLeft'); // waiting
    expect(r2.repeat('MetaLeft')).toBe('host');
    expect(r2.sent).toEqual([]);
    // Still waiting afterwards: releasing alone still taps.
    r2.up('MetaLeft');
    expect(r2.sent).toEqual([
      ['MetaLeft', true],
      ['MetaLeft', false],
    ]);
  });

  test('repeat of a rule key re-sends only the rule key down', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft');
    r.down('KeyC');
    r.clear();
    expect(r.repeat('KeyC')).toBe('host');
    // No second ControlLeft down: the added modifier is not repeated.
    expect(r.sent).toEqual([['KeyC', true]]);
    r.up('KeyC');
    r.up('MetaLeft');
  });

  test('repeat of a browser-held key stays in the browser', () => {
    const r = rig();
    const local = (code: string) => code === 'MetaLeft';
    r.down('MetaLeft', local);
    expect(r.down('KeyC', local)).toBe('browser');
    expect(r.repeat('KeyC', local)).toBe('browser');
    expect(r.sent).toEqual([]);
    expect(r.up('KeyC')).toBe('browser');
    r.up('MetaLeft');
  });

  test('repeat of a key never seen is treated as a fresh press', () => {
    const r = rig();
    expect(r.repeat('KeyA')).toBe('host');
    expect(r.sent).toEqual([['KeyA', true]]);
    r.up('KeyA');
    expect(r.sent).toEqual([
      ['KeyA', true],
      ['KeyA', false],
    ]);
  });
});

describe('a key pressed again without its key-up (lost key-up)', () => {
  test('a held plain key is released, then pressed again', () => {
    const r = rig();
    r.down('KeyA');
    expect(r.down('KeyA')).toBe('host');
    expect(r.sent).toEqual([
      ['KeyA', true],
      ['KeyA', false],
      ['KeyA', true],
    ]);
    r.up('KeyA');
  });

  test('a held sent modifier pressed again stays as it is (no tap)', () => {
    const r = rig();
    r.down('ControlLeft');
    r.down('ControlLeft');
    expect(r.sent).toEqual([['ControlLeft', true]]);
    r.up('ControlLeft');
  });

  test('a held remapped modifier pressed again stays as it is (no tap)', () => {
    const r = rig();
    r.km.configure([{ from: 'AltRight', to: 'MetaLeft' }], []);
    r.down('AltRight');
    r.down('AltRight');
    expect(r.sent).toEqual([['MetaLeft', true]]);
    r.up('AltRight');
  });

  test('a held rule key is fully released and the rule fires again', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft');
    r.down('KeyC');
    r.down('KeyC'); // no key-up in between
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
      ['ControlLeft', true],
      ['KeyC', true],
    ]);
    r.up('KeyC');
    r.up('MetaLeft');
  });

  test('a held browser key pressed again stays in the browser, nothing sent', () => {
    const r = rig();
    const local = (code: string) => code === 'MetaLeft';
    r.down('MetaLeft', local);
    expect(r.down('KeyC', local)).toBe('browser');
    expect(r.down('KeyC', local)).toBe('browser');
    expect(r.sent).toEqual([]);
    expect(r.up('KeyC')).toBe('browser');
    r.up('MetaLeft');
    expect(r.sent).toEqual([]);
  });
});

describe('mac: releasing Meta releases held keys', () => {
  test('held keys are let go when Meta goes up, in press order', () => {
    const r = rig(true);
    r.down('KeyX');
    r.down('KeyY');
    r.down('MetaLeft');
    expect(r.up('MetaLeft')).toBe('host');
    expect(r.sent).toEqual([
      ['KeyX', true],
      ['KeyY', true],
      ['MetaLeft', true],
      ['MetaLeft', false],
      ['KeyX', false],
      ['KeyY', false],
    ]);
    // A late real key-up for X (if the browser ever sends one) is unseen:
    // a stray key-up goes out anyway.
    expect(r.up('KeyX')).toBe('host');
    expect(r.sent).toEqual([
      ['KeyX', true],
      ['KeyY', true],
      ['MetaLeft', true],
      ['MetaLeft', false],
      ['KeyX', false],
      ['KeyY', false],
      ['KeyX', false],
    ]);
  });

  test('MetaRight releases them too', () => {
    const r = rig(true);
    r.down('MetaRight');
    r.down('KeyX');
    r.up('MetaRight');
    expect(r.sent).toEqual([
      ['MetaRight', true],
      ['KeyX', true],
      ['MetaRight', false],
      ['KeyX', false],
    ]);
  });

  test('with mac=false, releasing Meta leaves held keys held', () => {
    const r = rig(false);
    r.down('MetaLeft');
    r.down('KeyX');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['KeyX', true],
      ['MetaLeft', false],
    ]);
    r.up('KeyX');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['KeyX', true],
      ['MetaLeft', false],
      ['KeyX', false],
    ]);
  });

  test('releasing Ctrl does not release held keys, even on a Mac', () => {
    const r = rig(true);
    r.down('ControlLeft');
    r.down('KeyX');
    r.up('ControlLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyX', true],
      ['ControlLeft', false],
    ]);
    r.up('KeyX');
  });

  test('a flushed waiting Meta: releasing it lets the plain key go too', () => {
    const r = rig(true);
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft'); // waiting
    r.down('KeyX'); // flushes Meta down, then KeyX
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['KeyX', true],
      ['MetaLeft', false],
      ['KeyX', false],
    ]);
  });

  test('a shortcut-held key is let go (with its added modifiers) when Meta goes up', () => {
    const r = rig(true);
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft');
    r.down('KeyC'); // Ctrl+C on the host, Meta used
    expect(r.up('MetaLeft')).toBe('host');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
  });

  test('local Meta: browser-held keys are forgotten silently on release', () => {
    const r = rig(true);
    const local = (code: string) => code === 'MetaLeft';
    r.down('MetaLeft', local);
    r.down('KeyC', local);
    r.down('KeyV', local);
    expect(r.up('MetaLeft')).toBe('host');
    expect(r.sent).toEqual([]);
  });

  test('AltRight remapped to MetaLeft does not trigger the Mac cleanup', () => {
    // The cleanup is about key-ups this (Mac) browser drops, which happens
    // while the physical Cmd key is down here — not while AltRight is.
    const r = rig(true);
    r.km.configure([{ from: 'AltRight', to: 'MetaLeft' }], []);
    r.down('AltRight');
    r.down('KeyX');
    r.up('AltRight');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['KeyX', true],
      ['MetaLeft', false],
    ]);
    r.up('KeyX');
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['KeyX', true],
      ['MetaLeft', false],
      ['KeyX', false],
    ]);
  });

  test('MetaLeft remapped to ControlLeft still triggers the Mac cleanup', () => {
    const r = rig(true);
    r.km.configure([{ from: 'MetaLeft', to: 'ControlLeft' }], []);
    r.down('MetaLeft');
    r.down('KeyX');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyX', true],
      ['ControlLeft', false],
      ['KeyX', false],
    ]);
  });
});

describe('key-up for a key never seen, and reset()', () => {
  test('up() of an unseen key sends a key-up for its code', () => {
    const r = rig();
    expect(r.up('KeyQ')).toBe('host');
    expect(r.sent).toEqual([['KeyQ', false]]);
  });

  test('up() of an unseen key sends the remapped code', () => {
    const r = rig();
    r.km.configure([{ from: 'AltRight', to: 'MetaLeft' }], []);
    expect(r.up('AltRight')).toBe('host');
    expect(r.sent).toEqual([['MetaLeft', false]]);
  });

  test('reset() sends nothing itself and forgets held keys', () => {
    const r = rig();
    r.down('KeyA');
    r.down('ControlLeft');
    r.clear();
    r.km.reset();
    expect(r.sent).toEqual([]);
    // Their later key-ups are now "never seen" key-ups.
    expect(r.up('KeyA')).toBe('host');
    expect(r.up('ControlLeft')).toBe('host');
    expect(r.sent).toEqual([
      ['KeyA', false],
      ['ControlLeft', false],
    ]);
  });

  test('after reset, a shortcut key’s up uses the physical code, not the rule’s', () => {
    const r = rig();
    r.km.configure([], [{ from: { mods: ['meta'], key: 'KeyC' }, to: { mods: ['ctrl'], key: 'KeyV' } }]);
    r.down('MetaLeft');
    r.down('KeyC'); // Ctrl+KeyV on the host
    r.km.reset(); // the caller has told the host to let go of everything
    r.clear();
    expect(r.up('KeyC')).toBe('host');
    expect(r.sent).toEqual([['KeyC', false]]);
    expect(r.up('MetaLeft')).toBe('host');
    expect(r.sent).toEqual([
      ['KeyC', false],
      ['MetaLeft', false],
    ]);
  });

  test('after reset, keys press normally again', () => {
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft'); // waiting
    r.km.reset();
    r.clear();
    r.down('MetaLeft'); // waiting again, still nothing sent
    expect(r.sent).toEqual([]);
    r.down('KeyC');
    r.up('KeyC');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
  });
});

describe('suspected bugs (not yet fixed in keymap.ts)', () => {
  test('re-pressing a waiting modifier without a key-up does not tap it on the host', () => {
    // A waiting modifier re-pressed (lost key-up) currently goes through
    // up(), which sends it as a tap (down+up) — exactly what waiting exists
    // to avoid (a Super tap opens the launcher on release). It should stay
    // waiting, with nothing sent.
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft'); // waiting, nothing sent
    r.down('MetaLeft'); // lost key-up: pressed again
    expect(r.sent).toEqual([]);
    r.up('MetaLeft'); // released alone afterwards: one tap, then
    expect(r.sent).toEqual([
      ['MetaLeft', true],
      ['MetaLeft', false],
    ]);
  });

  test('duplicate mods in a shortcut rule are treated as one modifier', () => {
    // to.mods ['ctrl', 'ctrl'] currently presses ControlLeft twice (and
    // releases it twice); a duplicated from-mod never matches at all.
    const r = rig();
    r.km.configure(
      [],
      [{ from: { mods: ['meta'], key: 'KeyC' }, to: { mods: ['ctrl', 'ctrl'], key: 'KeyC' } }],
    );
    r.down('MetaLeft');
    r.down('KeyC');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
    ]);
    r.up('KeyC');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
  });

  test('a shortcut’s added modifier is not released while its physical key is held', () => {
    // Meta+C adds a synthetic ControlLeft. If the user then presses the
    // physical ControlLeft, it is sent down a second time, and releasing C
    // sends ControlLeft up even though the physical Ctrl is still held.
    const r = rig();
    r.km.configure([], [META_C_TO_CTRL_C]);
    r.down('MetaLeft');
    r.down('KeyC'); // synthetic ControlLeft down, KeyC down
    r.down('ControlLeft'); // physical Ctrl: already down on the host
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
    ]);
    r.up('KeyC'); // must not release Ctrl: it is still held physically
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
    ]);
    r.up('ControlLeft');
    r.up('MetaLeft');
    expect(r.sent).toEqual([
      ['ControlLeft', true],
      ['KeyC', true],
      ['KeyC', false],
      ['ControlLeft', false],
    ]);
  });
});
