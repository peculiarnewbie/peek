import { STREAM_PRESETS } from './screen-protocol';
// Settings, in layers: built-in defaults, then what is set for all machines,
// then what is set for one machine (the hosted site only: a machine's own
// page knows of no other). Each layer holds only what was set in it, so a
// setting shows where its value comes from and can be put back.
import { createSignal, createStore, flush, snapshot } from 'solid-js';
import type { Combo, KeyRule, ShortcutRule } from './keymap';
import { MOD_OF, MODS, type Mod } from './keynames';
import { store } from './util';

/** JPEG quality while changing / once still, per setting (mirrors engine.rs). */
export const QUALITY = { lowest: [30, 65], low: [45, 75], med: [70, 90], high: [85, 95] } as const;
export type Quality = keyof typeof QUALITY;
export const FPS_STEPS = [60, 30, 15, 10];
/** Combinations of the user's own in the Send keys menu, at most. */
export const MAX_SEND_KEYS = 32;

/** Full or half resolution, or 'auto': half where the window shows the
 *  screen much smaller than it is (screen.ts, effectiveScale), plus adaptive
 *  quarter-res motion under congestion on the host (`auto` flag). */
export type Scale = 'auto' | 1 | 2;

/** When Super (Win, Cmd) goes to the host. Outside fullscreen this
 *  computer's own desktop acts on it too. */
export type MetaKey = 'fullscreen' | 'always' | 'never';

/** One of the user's own in the Send keys menu, with what it does there. */
export interface SendKey extends Combo { does?: string }
/** The longest of those descriptions. */
export const MAX_DOES = 40;

export interface Settings {
  quality: Quality;
  scale: Scale;
  /** Changing regions at half resolution. */
  soft: boolean;
  /** Text and flat UI as lossless WebP; photo-like regions stay JPEG. */
  lossless: boolean;
  fps: number;
  /** Images through the clipboard: Ctrl+V with one here puts it on the host's
   *  clipboard, and one copied there comes here (HTTPS only). */
  clipImages: boolean;
  /** In fullscreen, ask the browser for the keys its desktop would take
   *  (Alt+Tab, Super): Keyboard Lock. */
  lockKeys: boolean;
  metaKey: MetaKey;
  keyMap: KeyRule[];
  shortcuts: ShortcutRule[];
  /** Combinations of the user's own in the toolbar's Send keys menu. */
  sendKeys: SendKey[];
  /** Built-in combinations left out of the Send keys menu (sendkeys.ts). */
  hideKeys: Combo[];
}
export type SettingKey = keyof Settings;

export const DEFAULTS: Readonly<Settings> = {
  quality: 'med', scale: 'auto', soft: false, lossless: true, fps: 60, clipImages: true,
  lockKeys: true, metaKey: 'fullscreen', keyMap: [], shortcuts: [], sendKeys: [], hideKeys: [],
};

/** Where settings are being changed: all machines (null), or one, by id. */
export type Scope = string | null;
type Layer = Partial<Settings>;
interface Saved { all: Layer; machines: Record<string, Layer> }

const isCode = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9]{1,24}$/.test(v);
const isMods = (v: unknown): v is Mod[] => Array.isArray(v) && v.every(m => MODS.includes(m));
const isCombo = (v: any) => v && isMods(v.mods) && isCode(v.key);
/** Whether `v` is a value `key` may take; anything else in storage is dropped. */
const VALID: { [K in SettingKey]: (v: unknown) => boolean } = {
  quality: v => typeof v === 'string' && v in QUALITY,
  scale: v => v === 'auto' || v === 1 || v === 2,
  soft: v => typeof v === 'boolean',
  lossless: v => typeof v === 'boolean',
  fps: v => FPS_STEPS.includes(v as number),
  clipImages: v => typeof v === 'boolean',
  lockKeys: v => typeof v === 'boolean',
  metaKey: v => v === 'fullscreen' || v === 'always' || v === 'never',
  keyMap: v => Array.isArray(v) && v.every(r => r && isCode(r.from) && isCode(r.to)),
  shortcuts: v => Array.isArray(v) && v.every(r => r && isCombo(r.from) && isCombo(r.to) && !MOD_OF[r.from.key]),
  sendKeys: v => Array.isArray(v) && v.every(k => isCombo(k)
    && (k.does === undefined || typeof k.does === 'string' && k.does.length <= MAX_DOES)),
  hideKeys: v => Array.isArray(v) && v.length <= 32 && v.every(isCombo),
};

/** What of a saved layer is valid. Past the Send keys menu's limit, the
 *  first ones are kept. */
export function clean(raw: unknown): Layer {
  const layer: Record<string, unknown> = {};
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) if (k in VALID && VALID[k as SettingKey](v)) layer[k] = v;
  }
  if (layer.sendKeys) layer.sendKeys = (layer.sendKeys as SendKey[]).slice(0, MAX_SEND_KEYS);
  return layer as Layer;
}

/** Settings from before the layers: one key each, all saved on every change. */
function migrate(): Layer {
  const old: Layer = {};
  const q = store.get('q');
  if (q && q in QUALITY) old.quality = q as Quality;
  const scale = store.get('scale');
  if (scale === '1' || scale === '2') old.scale = Number(scale) as Scale;
  if (store.get('soft') === '1') old.soft = true;
  if (store.get('lossless') === '0') old.lossless = false;
  const fps = Number(store.get('fps'));
  if (FPS_STEPS.includes(fps)) old.fps = fps;
  if (store.get('clipimg') === '0') old.clipImages = false;
  // Only what differs from the default: the rest was saved, not chosen.
  for (const k of Object.keys(old) as SettingKey[]) if (same(old[k], DEFAULTS[k])) delete old[k];
  return old;
}

function load(): Saved {
  try {
    const raw = JSON.parse(store.get('settings') ?? 'null');
    if (raw) {
      const machines: Record<string, Layer> = {};
      for (const [id, l] of Object.entries(raw.machines ?? {})) machines[id] = clean(l);
      return { all: clean(raw.all), machines };
    }
  } catch { /* a broken entry: start again */ }
  return { all: migrate(), machines: {} };
}

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const [saved, setSaved] = createStore<Saved>(load());
let saving = false;
/** Once what was set can be read: right after a set the store still answers with the old value. */
function save() {
  if (saving) return;
  saving = true;
  queueMicrotask(() => {
    saving = false;
    flush();
    store.set('settings', JSON.stringify(snapshot(saved)));
  });
}

/** The layer `scope` writes to. */
const layerOf = (scope: Scope): Layer => scope === null ? saved.all : saved.machines[scope] ?? {};

/** The settings in effect for machine `id` (null: none in particular). */
export function resolve(id: Scope): Settings {
  return { ...DEFAULTS, ...saved.all, ...(id === null ? {} : saved.machines[id]) } as Settings;
}

/** The value `key` has at `scope`, wherever it comes from. */
export const valueAt = <K extends SettingKey>(scope: Scope, key: K): Settings[K] => resolve(scope)[key];

/** Where the value of `key` at `scope` comes from. */
export type Source = 'default' | 'all' | 'machine';
export function sourceOf(scope: Scope, key: SettingKey): Source {
  if (scope !== null && key in layerOf(scope)) return 'machine';
  return key in saved.all ? 'all' : 'default';
}

/** Machines (by id) with a value of their own for `key`. */
export const overriddenOn = (key: SettingKey): string[] =>
  Object.entries(saved.machines).filter(([, l]) => key in l).map(([id]) => id);

export function setSetting<K extends SettingKey>(scope: Scope, key: K, value: Settings[K]) {
  setSaved(s => {
    if (scope === null) {
      // For all machines, the default itself is no change.
      if (same(value, DEFAULTS[key])) delete s.all[key];
      else s.all[key] = value;
    } else {
      // For one machine, any value is kept, even one the same as the rest:
      // it was chosen for this machine.
      (s.machines[scope] ??= {})[key] = value;
    }
  });
  save();
}

/** For one machine: back to the value for all machines. For all: back to the default. */
export function resetSetting(scope: Scope, key: SettingKey) {
  setSaved(s => {
    const layer = scope === null ? s.all : s.machines[scope];
    if (layer) delete layer[key];
    if (scope !== null && layer && !Object.keys(layer).length) delete s.machines[scope];
  });
  save();
}

/** Forget a machine's own settings (it was removed). */
export function forgetMachine(id: string) {
  if (!saved.machines[id]) return;
  setSaved(s => { delete s.machines[id]; });
  save();
}

// ---- presets ----
// The picture settings together, under a name: three built in, and any this
// browser saved. Picking one sets its values where settings are being changed.

export const STREAM_KEYS = ['quality', 'scale', 'soft', 'lossless', 'fps'] as const;
export type StreamValues = Pick<Settings, typeof STREAM_KEYS[number]>;
export interface Preset { name: string; values: Partial<StreamValues>; own?: boolean }

export const BUILT_IN: readonly Preset[] = STREAM_PRESETS;

function loadPresets(): Preset[] {
  try {
    const raw = JSON.parse(store.get('presets') ?? '[]');
    if (Array.isArray(raw)) {
      return raw.filter(p => p && typeof p.name === 'string' && p.name.trim())
        .map(p => ({ name: p.name.trim().slice(0, 40), values: clean(p.values) as Partial<StreamValues>, own: true }));
    }
  } catch { /* a broken entry: none */ }
  return [];
}
const [ownPresets, setOwnPresets] = createSignal<Preset[]>(loadPresets());
export const presets = (): Preset[] => [...BUILT_IN, ...ownPresets()];

/** Save `values` as `name`, in place of one of this browser's of that name. */
export function savePreset(name: string, values: StreamValues) {
  const p: Preset = { name: name.trim().slice(0, 40), values: { ...values }, own: true };
  const list = [...ownPresets().filter(x => x.name !== p.name), p];
  setOwnPresets(list);
  store.set('presets', JSON.stringify(list.map(({ name, values }) => ({ name, values }))));
}
export function deletePreset(name: string) {
  const list = ownPresets().filter(x => x.name !== name);
  setOwnPresets(list);
  store.set('presets', JSON.stringify(list.map(({ name, values }) => ({ name, values }))));
}
