// Every paired machine's plugins, side by side (hosted client). Each machine
// is asked what its Plugins page would list, at /api/plugins with this
// browser's token, and the answer is kept with the machine so one that is
// away still shows what it last said. Changes go to the same place, under
// the same rules as on the page: a view-only machine only answers `list`,
// and one with `peek plugin remote-install off` refuses installs and updates.
import { createSignal, createStore } from 'solid-js';
import { about, learn, machines, reach, updateMachine, type Machine } from './hosted';
import { askConfirm, store } from './util';
import { dropProviderCard, refreshCard } from './views';

export interface PluginItem {
  name: string;
  /** "peek's own", "a plugin" or "a command" (`peek provider add`). */
  kind: string;
  description: string;
  on: boolean;
  version?: string;
  /** Where a plugin was installed from: a folder there, an https git address, or npm. */
  from?: string | null;
  missing?: string[];
  linked?: boolean;
}

export interface PluginList {
  items: PluginItem[];
  remoteInstall: boolean;
  viewOnly: boolean;
  /** When the machine said it. */
  at: number;
}

export const OWN = "peek's own";
export const PLUGIN = 'a plugin';

// Runtime details belong to this session. Never save logs, settings or
// process errors in the paired machine list, even on older hosts.
interface Runtime { running: boolean; ready?: boolean; ended?: string; starts?: number }
type RuntimeList = Record<string, Runtime | null | undefined>;
const [runtimes, setRuntimes] = createStore<Record<string, RuntimeList>>({});
function runtime(value: unknown): Runtime | null | undefined {
  if (value === null) return null; // enabled, but no supervisor
  const s = value as Partial<Runtime> | undefined;
  if (typeof s?.running !== 'boolean') return undefined;
  return {
    running: s.running,
    ready: typeof s.ready === 'boolean' ? s.ready : undefined,
    ended: typeof s.ended === 'string' ? s.ended.slice(0, 240) : undefined,
    starts: typeof s.starts === 'number' ? s.starts : undefined,
  };
}

type ListState = 'loading' | 'failed' | 'denied';
export const [pluginState, setPluginState] = createStore<Record<string, ListState | undefined>>({});
export const listFailed = (m: Machine) => pluginState[m.id] === 'failed' || pluginState[m.id] === 'denied';

export function health(m: Machine, item: PluginItem) {
  const status = runtimes[m.id]?.[item.name];
  const label = !item.on ? 'Off' : item.missing?.length ? 'Missing dependencies'
    : status === null ? 'Unavailable' : !status ? 'On'
    : !status.running ? 'Restarting' : status.ready === false ? 'Starting'
    : status.ready ? 'Ready' : 'Running';
  return { label, ended: status?.ended, starts: status?.starts };
}

export const hasPage = (m: Machine, name: string) =>
  reach[m.id] === 'up' && !!m.providers?.some(p => p.name === name && p.frame);

export function canOpen(m: Machine, item: PluginItem) {
  const status = runtimes[m.id]?.[item.name];
  return item.on && !item.missing?.length && !listFailed(m) && hasPage(m, item.name)
    && status !== null && status?.running !== false && status?.ready !== false && !changing[`${m.id}/${item.name}`];
}

export function canRestart(m: Machine, item: PluginItem) {
  return !!m.plugins && !m.plugins.viewOnly && reach[m.id] === 'up' && !listFailed(m)
    && item.on && !item.missing?.length && !!runtimes[m.id]?.[item.name];
}

/** A change under way, by `<machine id>/<plugin>`. */
export const [changing, setChanging] = createStore<Record<string, boolean | undefined>>({});
/** What went wrong with the last change, and where. */
export const [pluginError, setPluginError] = createSignal('');

/** The overview's layout: a grid of machines by plugins, or one row per plugin. */
export type Layout = 'grid' | 'plugin';
const [layout, setLayoutRaw] = createSignal<Layout>(store.get('plugins-layout') === 'grid' ? 'grid' : 'plugin');
export { layout };
export function setLayout(l: Layout) { setLayoutRaw(l); store.set('plugins-layout', l); }

/** The plugin picked on the list of machines, to compare their cards by. */
const [picked, setPickedRaw] = createSignal<string | null>(store.get('plugins-picked'));
export { picked };
export function setPicked(name: string | null) {
  setPickedRaw(name);
  if (name) store.set('plugins-picked', name); else localStorage.removeItem('peek-plugins-picked');
}

async function post(m: Machine, body: object, ms = 15000): Promise<Record<string, unknown>> {
  const r = await fetch(`https://${m.host}/api/plugins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, token: m.token }),
    cache: 'no-store',
    signal: AbortSignal.timeout(ms),
  });
  const answer = await r.json().catch(() => ({ t: 'error', why: `HTTP ${r.status}` }));
  if (!r.ok || answer.t === 'error') throw new Error(answer.why ?? `HTTP ${r.status}`);
  return answer;
}

/** Refresh once a minute on Machines, on every diagnostics probe and after changes. */
export async function refreshPlugins(m: Machine, force = false, maxAge = 60_000) {
  const current = machines().find(o => o.id === m.id) ?? m;
  // Coalesce ordinary probes. A forced read after a mutation supersedes a
  // list already in flight, even when the older response arrives last.
  if (asking.has(current.id) && !force) return;
  if (!force && current.plugins && runtimes[m.id] && Date.now() - current.plugins.at < maxAge) return;
  const request = Symbol();
  asking.set(current.id, request);
  if (!listFailed(current)) setPluginState(s => { s[current.id] = 'loading'; });
  try {
    const a = await post(current, { t: 'list', summary: true }, 8000);
    if (asking.get(current.id) !== request) return;
    if (a.t !== 'list' || !Array.isArray(a.items)) throw new Error('Invalid plugin list');
    const statuses: RuntimeList = {};
    const items = a.items
      .filter((i): i is PluginItem & { status?: unknown } => !!i && typeof i.name === 'string' && i.name !== 'screen');
    for (const i of items) statuses[i.name] = runtime(i.status);
    const inventory = items.map(i => ({
      name: i.name, kind: String(i.kind ?? ''), description: String(i.description ?? ''), on: !!i.on,
      version: typeof i.version === 'string' && i.version ? i.version : undefined,
      from: typeof i.from === 'string' && portable(i.from) ? i.from : null,
      linked: i.linked === true,
      missing: Array.isArray(i.missing) ? i.missing.map(String) : [],
    }));
    const fresh = machines().find(o => o.id === current.id);
    if (fresh?.token !== current.token) return;
    setRuntimes(s => { s[current.id] = statuses; });
    updateMachine(current.id, { plugins: { items: inventory, remoteInstall: !!a.remote_install, viewOnly: !!a.view_only, at: Date.now() } });
    setPluginState(s => { delete s[current.id]; });
  } catch (e) {
    if (asking.get(current.id) !== request) return;
    setRuntimes(s => { delete s[current.id]; });
    setPluginState(s => { s[current.id] = e instanceof Error && e.message === 'token' ? 'denied' : 'failed'; });
  } finally {
    if (asking.get(current.id) === request) asking.delete(current.id);
  }
}
const asking = new Map<string, symbol>();
export function clearPendingPlugins(id: string) {
  asking.delete(id);
  setRuntimes(s => { delete s[id]; });
  setPluginState(s => { delete s[id]; });
}

/** The supervisor can return before its new provider announces its page. */
async function after(m: Machine, name: string) {
  const paired = () => machines().find(o => o.id === m.id && o.token === m.token);
  const refresh = async () => {
    const target = paired();
    if (!target) return;
    const [a] = await Promise.all([about(target.host).catch(() => null), refreshPlugins(target, true)]);
    const current = paired();
    if (!current || a?.id !== m.id) return;
    refreshCard(learn(current, a, 'skip'), name);
  };
  await refresh();
  if (!document.hidden) setTimeout(() => { if (!document.hidden) void refresh(); }, 1500);
}

async function change(m: Machine, name: string, run: () => Promise<string | null>) {
  const key = `${m.id}/${name}`;
  if (changing[key]) return;
  setChanging(s => { s[key] = true; });
  setPluginError('');
  try {
    const changed = await run();
    if (changed && machines().some(o => o.id === m.id && o.token === m.token)) {
      dropProviderCard(m.id, changed);
      await after(m, changed);
    }
  } catch (e) {
    setPluginError(`${m.name}: ${(e as Error).message}`);
    if (machines().some(o => o.id === m.id && o.token === m.token)) await refreshPlugins(m, true);
  } finally {
    setChanging(s => { delete s[key]; });
  }
}

export const turn = (m: Machine, name: string, on: boolean) =>
  change(m, name, async () => { await post(m, { t: 'on', name, on }); return name; });

export const restart = (m: Machine, name: string) =>
  change(m, name, async () => { await post(m, { t: 'restart', name }); return name; });

/** First install or a fleet offer. Confirm what this machine actually staged. */
export const fetchTo = (m: Machine, source: string, expected?: string, update?: string) =>
  change(m, expected ?? '', async () => {
    const d = await post(m, { t: 'inspect', source }, 120_000);
    if (d.t !== 'inspected' || !d.id || typeof d.name !== 'string') throw new Error('could not inspect that plugin');
    const name = d.name;
    if (expected && name !== expected) throw new Error(`that source is now ${name}, not ${expected}`);
    const stagedFrom = typeof d.from === 'string' ? d.from : source;
    if (expected && stagedFrom !== source) throw new Error('the machine resolved a different plugin source');
    if (!update && d.taken) throw new Error(`${name} is already installed`);
    if (update && d.version !== update) throw new Error(`expected ${name} ${update}, found ${String(d.version)}`);
    const missing = Array.isArray(d.missing) ? d.missing.map(String) : [];
    if (missing.length) throw new Error(`${name} needs ${missing.join(', ')}, which ${m.name} does not have`);
    const version = d.version ? ` ${String(d.version)}` : '';
    const dependencies = d.dependencies ? 'It also installs npm dependencies. ' : '';
    const ok = await askConfirm(`${update ? 'Update' : 'Install'} ${name}${version} on ${m.name}?\n\n` +
      `${dependencies}It runs "${String(d.runs)}" there, with peek's rights on that machine (SYSTEM under the Windows ` +
      `service), so install only what you trust.\n\nFrom: ${stagedFrom}`);
    if (!ok || !machines().some(o => o.id === m.id && o.token === m.token)) return null;
    await post(m, { t: update ? 'update' : 'install', id: d.id }, 120_000);
    return name;
  });

// ---- what the overview shows ----

// Manifests allow arbitrary version labels. Only suggest an upgrade when
// both are dotted numbers. A prerelease or a label is shown as written.
const numbered = (version: string) => /^\d+(?:\.\d+)*$/.test(version);
function compareVersions(a: string, b: string) {
  const pa = a.split('.'), pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = BigInt(pa[i] ?? 0), y = BigInt(pb[i] ?? 0);
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/** A source another machine can fetch too: an https git address or an npm
 *  name, not a folder or a .tgz on the machine it came from. */
export function portable(from?: string | null): from is string {
  if (!from) return false;
  if (from.startsWith('https://')) {
    try {
      const url = new URL(from);
      return !url.username && !url.password && !url.search && !url.hash;
    } catch { return false; }
  }
  return !from.endsWith('.tgz') && /^(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+(@[^\s/\\]+)?$/i.test(from);
}

export interface Column {
  name: string;
  kind: string;
  description: string;
  /** The newest version a machine has of a plugin, and where it came from. */
  latest?: { version: string; from: string | null };
}

/** Every plugin any machine has: peek's own first, then the rest by name. */
export function columns(): Column[] {
  const all = new Map<string, Column>();
  for (const m of machines()) for (const i of m.plugins?.items ?? []) {
    const c = all.get(i.name) ?? { name: i.name, kind: i.kind, description: i.description };
    if (i.kind === PLUGIN && i.version && numbered(i.version) && !i.linked) {
      const newer = !c.latest || compareVersions(i.version, c.latest.version) > 0;
      // The same version from a source others can fetch beats one they cannot.
      const better = c.latest && compareVersions(i.version, c.latest.version) === 0 && !portable(c.latest.from) && portable(i.from);
      if (newer || better) c.latest = { version: i.version, from: i.from ?? null };
    }
    if (!c.description && i.description) c.description = i.description;
    all.set(i.name, c);
  }
  const own = (c: Column) => c.kind === OWN ? 0 : 1;
  // The same object for an unchanged column, so lists keyed by it keep their rows.
  return [...all.values()].sort((a, b) => own(a) - own(b) || a.name.localeCompare(b.name)).map(c => {
    const was = seen.get(c.name);
    if (was && JSON.stringify(was) === JSON.stringify(c)) return was;
    seen.set(c.name, c);
    return c;
  });
}
const seen = new Map<string, Column>();

/** Where `source` can come from for this plugin, if any machine has one. */
export function sourceOf(name: string): string | null {
  for (const m of machines()) {
    const i = m.plugins?.items.find(i => i.name === name && i.kind === PLUGIN);
    if (i && !i.linked && portable(i.from)) return i.from;
  }
  return null;
}

/** What can be done with a plugin on a machine from here, if anything. */
export type Offer =
  | { t: 'toggle' }
  | { t: 'install'; source: string }
  | { t: 'update'; source: string; version: string };

export function offers(m: Machine, c: Column): Offer[] {
  const list = m.plugins;
  if (!list || list.viewOnly || reach[m.id] !== 'up' || listFailed(m)) return [];
  const item = list.items.find(i => i.name === c.name);
  const out: Offer[] = [];
  if (item) out.push({ t: 'toggle' });
  if (!list.remoteInstall || c.kind !== PLUGIN) return out;
  const source = c.latest && portable(c.latest.from) ? c.latest.from : sourceOf(c.name);
  if (!source) return out;
  if (!item) out.push({ t: 'install', source });
  else if (item.kind === PLUGIN && !item.linked && item.version && numbered(item.version)
    && c.latest && c.latest.from === source && item.from === source && compareVersions(c.latest.version, item.version) > 0) {
    out.push({ t: 'update', source, version: c.latest.version });
  }
  return out;
}

/** "2 h ago", for what a machine that is away last said. */
export function ago(at: number) {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 90) return 'just now';
  const min = Math.round(s / 60);
  if (min < 90) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 36 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}
