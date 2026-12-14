// The desktop reads only pinned actions. Settings can discover the rest
// without replacing the state of an unrelated shortcut.
import { createSignal } from 'solid-js';
import { isProvider } from './app-navigation';
import type { IconName } from './components/Icons';
import type { Machine } from './hosted';
import { ask } from './provider-request';
import { store } from './util';

interface ToolbarItem {
  label: string;
  do: unknown;
  note?: string;
  confirm?: string;
  active?: boolean;
  disabled?: string;
  icon?: IconName;
}

export interface ToolbarShortcut {
  machineId: string;
  machineName: string;
  provider: string;
  item: ToolbarItem;
}

interface Snapshot {
  host: string;
  token: string;
  item: ToolbarItem | null;
  error?: string;
}

const PIN_KEY = 'toolbar-pins';
type Pins = Record<string, string[]>;
function readPins(): Pins {
  try {
    const value = JSON.parse(store.get(PIN_KEY) ?? '{}');
    return Object.fromEntries(Object.entries(value).flatMap(([id, names]) =>
      Array.isArray(names) ? [[id, names.filter(isProvider)]] : []));
  } catch { return {}; }
}

const [pins, setPins] = createSignal(readPins());
const [catalog, setCatalog] = createSignal<Record<string, Snapshot>>({});
const reads = new Map<string, AbortController>();
const pending = new Set<string>();
const [busy, setBusy] = createSignal(new Set<string>());
const key = (machineId: string, provider: string) => `${machineId}/${provider}`;

export function isToolbarPinned(id: string, provider: string) {
  return pins()[id]?.includes(provider) ?? false;
}

function savePins(id: string, names: string[]) {
  const next = { ...pins() };
  if (names.length) next[id] = names;
  else delete next[id];
  setPins(next);
  store.set(PIN_KEY, JSON.stringify(next));
}

export function setToolbarPinned(id: string, provider: string, value: boolean) {
  const names = new Set(pins()[id]);
  if (value) names.add(provider); else names.delete(provider);
  savePins(id, [...names]);
}

export function forgetToolbar(id: string) {
  savePins(id, []);
  for (const [k, read] of reads) {
    if (k.startsWith(id + '/')) { read.abort(); reads.delete(k); }
  }
  setCatalog(prev => Object.fromEntries(Object.entries(prev).filter(([k]) => !k.startsWith(id + '/'))));
}

export function toolbarProviders(machine: Machine) {
  return (machine.providers ?? [])
    .filter(p => isProvider(p?.name) && Array.isArray(p.places) && p.places.includes('toolbar'))
    .map(p => p.name);
}

const ICONS = new Set<IconName>([
  'check', 'download', 'gear', 'grid', 'list', 'monitor', 'pause', 'play', 'plus', 'puzzle', 'star',
]);

function item(value: unknown): ToolbarItem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.kind !== 'button' || typeof v.label !== 'string' || !v.label.trim() ||
      v.do == null || 'first' in v || 'about' in v) return null;
  if (v.disabled !== undefined && typeof v.disabled !== 'string') return null;
  if (v.confirm !== undefined && typeof v.confirm !== 'string') return null;
  const out: ToolbarItem = { label: v.label.slice(0, 120), do: v.do };
  if (typeof v.note === 'string') out.note = v.note.slice(0, 240);
  if (typeof v.confirm === 'string') out.confirm = v.confirm.slice(0, 240);
  if (typeof v.disabled === 'string') out.disabled = v.disabled.slice(0, 160);
  if (typeof v.active === 'boolean') out.active = v.active;
  if (typeof v.icon === 'string' && ICONS.has(v.icon as IconName)) out.icon = v.icon as IconName;
  return out;
}

export function toolbarView(machine: Machine, provider: string) {
  const view = catalog()[key(machine.id, provider)];
  return view?.host === machine.host && view.token === machine.token ? view : undefined;
}

async function refresh(machine: Machine, provider: string) {
  const k = key(machine.id, provider);
  reads.get(k)?.abort();
  const request = new AbortController();
  reads.set(k, request);
  const view: Snapshot = { host: machine.host, token: machine.token, item: null };
  try {
    const answer = await ask(machine, provider, { t: 'view', place: 'toolbar' }, 8000, request.signal);
    if (answer.t === 'view' && answer.place === 'toolbar' && Array.isArray(answer.view?.items)) {
      for (const raw of answer.view.items) {
        view.item = item(raw);
        if (view.item) break;
      }
    }
  } catch (error) {
    view.error = error instanceof Error ? error.message : 'Could not load shortcut.';
  }
  if (reads.get(k) !== request) return;
  reads.delete(k);
  setCatalog(prev => ({ ...prev, [k]: view }));
}

export function pinnedProviders(machine: Machine) {
  return toolbarProviders(machine).filter(name => isToolbarPinned(machine.id, name));
}

export function loadToolbar(machine: Machine, providers = toolbarProviders(machine)) {
  return Promise.all(providers.map(provider => refresh(machine, provider)));
}

export function toolbarShortcuts(machine: Machine): ToolbarShortcut[] {
  return pinnedProviders(machine).flatMap(provider => {
    const item = toolbarView(machine, provider)?.item;
    return item ? [{ item, machineId: machine.id, machineName: machine.name, provider }] : [];
  });
}

export const toolbarBusy = (shortcut: ToolbarShortcut) => busy().has(key(shortcut.machineId, shortcut.provider));

export async function invokeToolbar(shortcut: ToolbarShortcut, machine: Machine | null) {
  if (!machine || machine.id !== shortcut.machineId) throw new Error('This machine is no longer shown.');
  const { provider, item } = shortcut;
  if (item.disabled || !pinnedProviders(machine).includes(provider) || toolbarView(machine, provider)?.item !== item) {
    throw new Error('This shortcut is no longer available.');
  }
  const k = key(machine.id, provider);
  if (pending.has(k)) return;
  pending.add(k);
  setBusy(new Set(pending));
  try {
    await ask(machine, provider, { t: 'do', do: item.do });
    // A toolbar opened during the write may have just returned the old state.
    // Refresh even if that read replaced the item, but never after forgetting it.
    if (toolbarView(machine, provider) && isToolbarPinned(machine.id, provider)) await refresh(machine, provider);
  } finally {
    pending.delete(k);
    setBusy(new Set(pending));
  }
}
