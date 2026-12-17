// Settings kept in this browser (settings.ts): what survives a reload.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Combo } from '../src/keymap';

/** localStorage, as settings.ts reads it on load. */
const saved = new Map<string, string>();
let originalLocalStorage: unknown;

const combos = (n: number): Combo[] =>
  Array.from({ length: n }, (_, i) => ({ mods: ['ctrl'], key: `F${i + 1}` }));

let settings: typeof import('../src/settings');
beforeAll(async () => {
  originalLocalStorage = globalThis.localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => { saved.set(k, v); },
  };
  // Saved by a build that let the Send keys menu grow past its limit.
  saved.set('peek-settings', JSON.stringify({ all: { sendKeys: combos(40), quality: 'high' }, machines: { m1: { sendKeys: combos(3) } } }));
  const fresh = '../src/settings.ts?send-keys-limit';
  settings = await import(fresh);
});
afterAll(() => {
  (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
});

describe('the Send keys menu\'s limit', () => {
  test('is 32', () => {
    expect(settings.MAX_SEND_KEYS).toBe(32);
  });

  test('a saved menu past it keeps its first ones on load, not none', () => {
    const keys = settings.valueAt(null, 'sendKeys');
    expect(keys).toEqual(combos(40).slice(0, settings.MAX_SEND_KEYS));
    expect(settings.valueAt(null, 'quality')).toBe('high');
    expect(settings.valueAt('m1', 'sendKeys')).toEqual(combos(3));
  });

  test('clean: up to the limit kept as is', () => {
    expect(settings.clean({ sendKeys: combos(32) }).sendKeys).toEqual(combos(32));
    expect(settings.clean({ sendKeys: [] }).sendKeys).toEqual([]);
  });

  test('clean: past it, cut to it', () => {
    expect(settings.clean({ sendKeys: combos(33) }).sendKeys).toHaveLength(32);
  });

  test('clean: a menu with something broken in it is dropped, as before', () => {
    expect(settings.clean({ sendKeys: [...combos(2), { mods: ['hyper'], key: 'KeyA' }] })).toEqual({});
    expect(settings.clean({ sendKeys: 'F1' })).toEqual({});
  });
});
