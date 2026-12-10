import { describe, expect, test } from 'bun:test';
import { CLIENT_OS, KEYS, MOD_OF, MODS, comboLabel, keyLabel, modLabel } from '../src/keynames';

describe('CLIENT_OS', () => {
  test('is a known OS, detected without throwing', () => {
    expect(['mac', 'windows', 'linux', 'chromeos', 'ios', 'android', 'other']).toContain(CLIENT_OS);
  });
});

describe('modLabel', () => {
  test('ctrl and shift are the same everywhere', () => {
    for (const os of ['mac', 'windows', 'linux', 'chromeos', 'ios', 'android', 'other'] as const) {
      expect(modLabel('ctrl', os)).toBe('Ctrl');
      expect(modLabel('shift', os)).toBe('Shift');
    }
  });

  test('alt is Option on mac/ios, Alt elsewhere', () => {
    expect(modLabel('alt', 'mac')).toBe('Option');
    expect(modLabel('alt', 'ios')).toBe('Option');
    expect(modLabel('alt', 'windows')).toBe('Alt');
    expect(modLabel('alt', 'linux')).toBe('Alt');
    expect(modLabel('alt', 'chromeos')).toBe('Alt');
    expect(modLabel('alt', 'android')).toBe('Alt');
    expect(modLabel('alt', 'other')).toBe('Alt');
  });

  test('meta is Cmd / Win / Super by OS', () => {
    expect(modLabel('meta', 'mac')).toBe('Cmd');
    expect(modLabel('meta', 'ios')).toBe('Cmd');
    expect(modLabel('meta', 'windows')).toBe('Win');
    expect(modLabel('meta', 'linux')).toBe('Super');
    expect(modLabel('meta', 'chromeos')).toBe('Super');
    expect(modLabel('meta', 'android')).toBe('Super');
    expect(modLabel('meta', 'other')).toBe('Super');
  });
});

describe('keyLabel', () => {
  test('sided modifiers get Left/Right with the OS name', () => {
    expect(keyLabel('ControlLeft')).toBe('Left Ctrl');
    expect(keyLabel('ControlRight', 'linux')).toBe('Right Ctrl');
    expect(keyLabel('ShiftLeft')).toBe('Left Shift');
    expect(keyLabel('ShiftRight')).toBe('Right Shift');
    expect(keyLabel('AltLeft', 'windows')).toBe('Left Alt');
    expect(keyLabel('AltRight', 'windows')).toBe('Right Alt');
    expect(keyLabel('AltRight', 'mac')).toBe('Right Option');
    expect(keyLabel('MetaLeft', 'mac')).toBe('Left Cmd');
    expect(keyLabel('MetaRight', 'mac')).toBe('Right Cmd');
    expect(keyLabel('MetaLeft', 'ios')).toBe('Left Cmd');
    expect(keyLabel('MetaLeft', 'windows')).toBe('Left Win');
    expect(keyLabel('MetaRight', 'windows')).toBe('Right Win');
    expect(keyLabel('MetaLeft', 'linux')).toBe('Left Super');
    expect(keyLabel('MetaLeft', 'chromeos')).toBe('Left Super');
    expect(keyLabel('MetaLeft', 'android')).toBe('Left Super');
    expect(keyLabel('MetaLeft', 'other')).toBe('Left Super');
    // Old Firefox names are meta too.
    expect(keyLabel('OSLeft', 'mac')).toBe('Left Cmd');
    expect(keyLabel('OSRight', 'windows')).toBe('Right Win');
  });

  test('letters, digits and function keys', () => {
    expect(keyLabel('KeyA')).toBe('A');
    expect(keyLabel('KeyZ')).toBe('Z');
    expect(keyLabel('Digit1')).toBe('1');
    expect(keyLabel('Digit0')).toBe('0');
    expect(keyLabel('F1')).toBe('F1');
    expect(keyLabel('F13')).toBe('F13');
    expect(keyLabel('F24')).toBe('F24');
  });

  test('named keys are readable', () => {
    expect(keyLabel('Escape')).toBe('Escape');
    expect(keyLabel('Backspace')).toBe('Backspace');
    expect(keyLabel('Tab')).toBe('Tab');
    expect(keyLabel('Enter')).toBe('Enter');
    expect(keyLabel('Space')).toBe('Space');
    expect(keyLabel('CapsLock')).toBe('Caps Lock');
    expect(keyLabel('PageUp')).toBe('Page Up');
    expect(keyLabel('PageDown')).toBe('Page Down');
    expect(keyLabel('Home')).toBe('Home');
    expect(keyLabel('End')).toBe('End');
    expect(keyLabel('Insert')).toBe('Insert');
    expect(keyLabel('Delete')).toBe('Delete');
    expect(keyLabel('PrintScreen')).toBe('Print Screen');
    expect(keyLabel('Pause')).toBe('Pause');
  });

  test('arrows are symbols', () => {
    expect(keyLabel('ArrowLeft')).toBe('←');
    expect(keyLabel('ArrowRight')).toBe('→');
    expect(keyLabel('ArrowUp')).toBe('↑');
    expect(keyLabel('ArrowDown')).toBe('↓');
  });

  test('symbols, numpad and menu', () => {
    expect(keyLabel('Backquote')).toBe('`');
    expect(keyLabel('Minus')).toBe('-');
    expect(keyLabel('Equal')).toBe('=');
    expect(keyLabel('BracketLeft')).toBe('[');
    expect(keyLabel('BracketRight')).toBe(']');
    expect(keyLabel('Semicolon')).toBe(';');
    expect(keyLabel('Quote')).toBe("'");
    expect(keyLabel('Backslash')).toBe('\\');
    expect(keyLabel('Comma')).toBe(',');
    expect(keyLabel('Period')).toBe('.');
    expect(keyLabel('Slash')).toBe('/');
    expect(keyLabel('Numpad7')).toBe('Numpad 7');
    expect(keyLabel('Numpad0')).toBe('Numpad 0');
    expect(keyLabel('NumpadEnter')).toBe('Numpad Enter');
    expect(keyLabel('ContextMenu')).toBe('Menu');
  });

  test('international keys', () => {
    expect(keyLabel('IntlBackslash')).toBe('ISO \\');
    expect(keyLabel('IntlRo')).toBe('Ro');
    expect(keyLabel('IntlYen')).toBe('Yen');
    expect(keyLabel('Lang1')).toBe('Hangul / Kana');
    expect(keyLabel('Lang2')).toBe('Hanja / Eisu');
  });

  test('media keys are readable', () => {
    expect(keyLabel('AudioVolumeUp')).toBe('Volume Up');
    expect(keyLabel('AudioVolumeDown')).toBe('Volume Down');
    expect(keyLabel('AudioVolumeMute')).toBe('Volume Mute');
    expect(keyLabel('MediaPlayPause')).toBe('Play/Pause');
    expect(keyLabel('MediaStop')).toBe('Stop');
    expect(keyLabel('MediaTrackNext')).toBe('Next Track');
    expect(keyLabel('MediaTrackPrevious')).toBe('Previous Track');
  });

  test('unknown codes come back unchanged', () => {
    expect(keyLabel('NoSuchKey')).toBe('NoSuchKey');
    expect(keyLabel('FooBar')).toBe('FooBar');
    expect(keyLabel('')).toBe('');
  });

  test('os defaults to CLIENT_OS', () => {
    expect(keyLabel('MetaLeft')).toBe(keyLabel('MetaLeft', CLIENT_OS));
    expect(modLabel('meta')).toBe(modLabel('meta', CLIENT_OS));
    expect(comboLabel([], 'AltLeft')).toBe(keyLabel('AltLeft', CLIENT_OS));
  });
});

describe('comboLabel', () => {
  test('mods come out in MODS order, whatever order they were given', () => {
    expect(comboLabel(['meta', 'shift', 'ctrl', 'alt'], 'KeyZ', 'windows')).toBe('Ctrl+Alt+Shift+Win+Z');
    expect(comboLabel(['shift', 'ctrl'], 'KeyZ')).toBe('Ctrl+Shift+Z');
    expect(comboLabel(['meta', 'ctrl'], 'KeyC', 'mac')).toBe('Ctrl+Cmd+C');
    expect(comboLabel(['meta'], 'KeyC', 'mac')).toBe('Cmd+C');
    expect(comboLabel(['ctrl'], 'KeyC', 'mac')).toBe('Ctrl+C');
    expect(comboLabel(['alt'], 'Tab', 'mac')).toBe('Option+Tab');
    expect(comboLabel(['alt'], 'Tab', 'windows')).toBe('Alt+Tab');
  });

  test('duplicate mods collapse', () => {
    expect(comboLabel(['ctrl', 'ctrl', 'shift'], 'KeyZ')).toBe('Ctrl+Shift+Z');
  });

  test('no mods, and a bare modifier key', () => {
    expect(comboLabel([], 'KeyA')).toBe('A');
    expect(comboLabel([], 'ControlLeft')).toBe('Left Ctrl');
    expect(comboLabel([], 'MetaLeft', 'mac')).toBe('Left Cmd');
    expect(comboLabel([], 'NoSuchKey')).toBe('NoSuchKey');
  });
});

describe('MODS and MOD_OF', () => {
  test('MODS is in display order', () => {
    expect([...MODS]).toEqual(['ctrl', 'alt', 'shift', 'meta']);
  });

  test('MOD_OF covers both sides and the old OS names', () => {
    expect(MOD_OF).toEqual({
      ControlLeft: 'ctrl', ControlRight: 'ctrl',
      AltLeft: 'alt', AltRight: 'alt',
      ShiftLeft: 'shift', ShiftRight: 'shift',
      MetaLeft: 'meta', MetaRight: 'meta',
      OSLeft: 'meta', OSRight: 'meta',
    });
  });
});

describe('KEYS', () => {
  const expected = new Set([
    'Escape',
    ...[...'0123456789'].map(d => `Digit${d}`),
    'Minus', 'Equal', 'Backspace', 'Tab',
    ...[...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(c => `Key${c}`),
    'BracketLeft', 'BracketRight', 'Enter',
    'ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
    'Semicolon', 'Quote', 'Backquote', 'Backslash', 'Comma', 'Period', 'Slash', 'NumpadMultiply', 'Space', 'CapsLock',
    ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
    'NumLock', 'ScrollLock',
    ...[...'0123456789'].map(d => `Numpad${d}`),
    'NumpadSubtract', 'NumpadAdd', 'NumpadDecimal', 'NumpadEnter', 'NumpadDivide', 'NumpadEqual', 'NumpadComma',
    'IntlBackslash', 'IntlRo', 'IntlYen', 'Lang1', 'Lang2', 'KanaMode', 'Convert', 'NonConvert',
    'PrintScreen', 'Pause', 'Home', 'End', 'PageUp', 'PageDown',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Insert', 'Delete', 'ContextMenu',
    'AudioVolumeMute', 'AudioVolumeDown', 'AudioVolumeUp', 'MediaPlayPause', 'MediaStop', 'MediaTrackNext', 'MediaTrackPrevious',
    'BrowserBack', 'BrowserForward', 'BrowserRefresh', 'BrowserHome', 'BrowserSearch',
  ]);

  test('has no duplicates', () => {
    const codes = KEYS.map(k => k.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  test('is exactly the set the host supports', () => {
    expect(KEYS.length).toBe(expected.size);
    expect(new Set(KEYS.map(k => k.code))).toEqual(expected);
  });

  test('groups are valid, and the obvious assignments hold', () => {
    const groups = new Set(['Modifiers', 'Letters', 'Digits', 'Function', 'Navigation', 'Editing', 'Symbols', 'Numpad', 'Locks', 'International', 'Media', 'System']);
    const byCode = new Map(KEYS.map(k => [k.code, k.group]));
    for (const k of KEYS) expect(groups.has(k.group)).toBe(true);
    expect(byCode.get('KeyA')).toBe('Letters');
    expect(byCode.get('Digit1')).toBe('Digits');
    expect(byCode.get('F13')).toBe('Function');
    expect(byCode.get('MetaLeft')).toBe('Modifiers');
    expect(byCode.get('ArrowLeft')).toBe('Navigation');
    expect(byCode.get('Backspace')).toBe('Editing');
    expect(byCode.get('Backquote')).toBe('Symbols');
    expect(byCode.get('NumpadEnter')).toBe('Numpad');
    expect(byCode.get('CapsLock')).toBe('Locks');
    expect(byCode.get('IntlYen')).toBe('International');
    expect(byCode.get('AudioVolumeUp')).toBe('Media');
    expect(byCode.get('Escape')).toBe('System');
  });

  test('every key has a non-empty label on every OS', () => {
    for (const k of KEYS) {
      for (const os of ['mac', 'windows', 'linux', 'chromeos', 'ios', 'android', 'other'] as const) {
        expect(keyLabel(k.code, os)).not.toBe('');
      }
    }
  });
});
