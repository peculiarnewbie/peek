// The hosted client: this page served from its own site (not by a host),
// paired with any number of machines and connecting to whichever is chosen.
// Each machine is reached straight from this browser at its Tailscale HTTPS
// name (Tailscale Serve, which `peek pair` sets up), with a token of this browser's
// own. Nothing about the machines leaves this browser.
import { createSignal } from 'solid-js';
import { createStore } from 'solid-js';
import { clearPendingPlugins, refreshPlugins, type PluginList } from './plugins';
import { dropCards, refreshCards, type ProviderAbout } from './views';
import { cleanHost } from './links';
import { isProvider, isRoute, screenParts } from './app-navigation';
import { forgetToolbar } from './toolbar';
import { forgetMachine } from './settings';
import { siteRouter } from './site-router';
import { NATIVE, store } from './util';
import { clearTiles } from './opfs-cache';

export const HOSTED = import.meta.env.MODE === 'hosted';
export { cleanHost, parseLink } from './links';

export interface Machine {
  /** The host's own id, so a machine keeps its place whatever it is reached at. */
  id: string;
  name: string;
  /** Its Tailscale HTTPS name, e.g. hp-book.tail1234.ts.net, with a port
   *  when Tailscale Serve passes peek on one other than 443 (`:8443`). */
  host: string;
  token: string;
  added: number;
  /** Its providers, as it last said (see views.ts). */
  providers?: ProviderAbout[];
  /** What each of its providers lets the same provider on the other
   *  machines know of it, kept for while it is away. */
  records?: Record<string, unknown>;
  /** The peek version it runs, and a newer one it can update itself to. */
  version?: string;
  update?: string | null;
  /** Its OS (`windows`, `linux`), and on Windows whether it takes
   *  Ctrl+Alt+Del (`ready`; `policy`, `service`: why not). From /api/about. */
  os?: string;
  sas?: string;
  /** Its plugins, as it last listed them (plugins.ts). */
  plugins?: PluginList;
}

function load(): Machine[] {
  try {
    const list = JSON.parse(store.get('machines') ?? '[]');
    return Array.isArray(list) ? list.filter(m => m && m.id && m.host && m.token) : [];
  } catch { return []; }
}
/** The list as last written. Changes are made to this, not to what
 *  `machines()` reads, which lags a write until the update lands: two changes
 *  in a row would otherwise each start from the list before either. */
let list = load();
const [machines, setMachinesRaw] = createSignal<Machine[]>(list);
export { machines };
function setMachines(next: Machine[]) {
  list = next;
  setMachinesRaw(next);
  store.set('machines', JSON.stringify(next));
}

// ---- pages ----
// `/` lists the machines; `/screen/<name>` shows one (its Tailscale name's
// first part, unique in a tailnet). `/plugins` is every machine's plugins side
// by side. The site's own pages (/docs/, /changelog/, /pair) sit beside
// /screen/, so no machine's name can take one of their addresses. The site's
// router (site/) owns the address bar: `navigate` goes through it, and the
// path here follows it.
const SCREEN = '/screen/';
export const PLUGINS_PATH = '/plugins';
const baseSlug = (m: Machine) => m.host.split(/[.:]/)[0].toLowerCase();
const slug = (m: Machine) =>
  list.filter(o => baseSlug(o) === baseSlug(m)).length > 1 ? m.id : baseSlug(m);
const machineAt = (paired: Machine[], name: string) => paired.find(m => slug(m) === name || m.id === name);
export const screenPath = (m: Machine) => SCREEN + slug(m);
// The favorite machine or machine/app: what the app icon's "Favorite" shortcut (long-press
// the icon) opens, at `/?favorite`. Without one, the shortcut opens the list.
const [favorite, setFavoriteRaw] = createSignal(store.get('favorite'));
export { favorite };
export function setFavorite(id: string | null, app?: string, route?: string | null) {
  const key = id && app ? `${id}/${app}${isRoute(route) ? '/' + route : ''}` : id;
  setFavoriteRaw(key);
  if (key) store.set('favorite', key); else localStorage.removeItem('peek-favorite');
}

// The app icon's menu has fixed URLs. Only this browser knows which machine
// and page each one opens. Keep the id, since hosts and their slugs can change.
export const shortcutSlots = ['a', 'b'] as const;
type ShortcutSlot = typeof shortcutSlots[number];
// Ordinary launches and the machine's own client never need to read the slots.
const readShortcuts = () => createStore({ a: store.get('shortcut-a'), b: store.get('shortcut-b') });
let slots: ReturnType<typeof readShortcuts>;
const shortcutState = () => slots ??= readShortcuts();
export const shortcut = (slot: ShortcutSlot) => shortcutState()[0][slot];

/** Pages advertised on the last visit, even while the machine is away. */
export function shortcutApps(m: Machine): string[] {
  if (!Array.isArray(m.providers)) return [];
  const items = m.plugins?.items;
  return m.providers.filter(p => {
    if (p?.frame !== true || !isProvider(p.name) || p.name === 'plugins') return false;
    const item = Array.isArray(items) && items.find(i => i?.name === p.name);
    return !item || (item.on && !item.missing?.length);
  }).map(p => p.name);
}

function shortcutPath(key: string | null, starred = false) {
  if (!key) return '/';
  const [id, app, route, extra] = key.split('/');
  const m = list.find(m => m.id === id);
  if (!m || extra !== undefined || (route !== undefined && (!starred || !isRoute(route)))) return '/';
  // A host name can also be another machine's id. Never open the wrong desktop.
  const name = slug(m);
  if (!isRoute(name) || machineAt(list, name) !== m) return '/';
  if (app === undefined) return screenPath(m);
  if (!isProvider(app) || app === 'plugins') return '/';
  // A page can be starred before its machine has reported its providers.
  if ((!starred || m.providers) && !shortcutApps(m).includes(app)) return '/';
  return pagePath(m, app, route);
}

export function setShortcut(slot: ShortcutSlot, key: string | null) {
  if (key && shortcutPath(key) === '/') return;
  const [, setShortcuts] = shortcutState();
  setShortcuts(s => { s[slot] = key || null; });
  if (key) store.set('shortcut-' + slot, key); else localStorage.removeItem('peek-shortcut-' + slot);
}

export const favoritePath = () => shortcutPath(favorite(), true);

export function launcherPath(search: string): string {
  if (search === '?favorite') return favoritePath();
  if (search === '?shortcut=a') return shortcutPath(shortcut('a'));
  if (search === '?shortcut=b') return shortcutPath(shortcut('b'));
  return '/';
}

function forgetShortcuts(id: string) {
  if (favorite()?.split('/')[0] === id) setFavorite(null);
  for (const slot of shortcutSlots) if (shortcut(slot)?.split('/')[0] === id) setShortcut(slot, null);
}

export const [path, setPath] = createSignal(location.pathname);
siteRouter()?.subscribe('onBeforeLoad', e => setPath(e.toLocation.pathname));
export function navigate(to: string, replace = false) {
  if (to === location.pathname) return;
  const router = siteRouter();
  if (router) { void router.navigate({ to, replace }); return; }
  history[replace ? 'replaceState' : 'pushState'](null, '', to);
  setPath(to);
}
/** Whether the current route is a machine screen route. */
export const onScreenPage = () => path().startsWith(SCREEN);
/** The machine this page shows, or null on the list. */
export const current = () => {
  const name = screenParts(path())[0]?.toLowerCase();
  return (name && machineAt(machines(), name)) || null;
};
/** The provider whose own page is shown in place of the screen, if one is
 *  (`/screen/<machine>/<provider>`: see components/Frame.tsx). */
export const shownPage = () => current() ? screenParts(path())[1] ?? null : null;
export const shownRoute = () => screenParts(path())[2] ?? null;
export const pagePath = (m: Machine, provider: string, route?: string | null) =>
  `${screenPath(m)}/${encodeURIComponent(provider)}${isRoute(route) ? '/' + route : ''}`;
export const openMachine = (m: Machine) => navigate(screenPath(m));
export const home = () => navigate('/');
/** Whether the list shows every machine's plugins instead of the machines. */
export const onPluginsPage = () => path() === PLUGINS_PATH;

/** A host the user was sent back to `/` to pair again (after auth failure). */
export const [repairHost, setRepairHost] = createSignal<string | null>(null);
export function requestRepair(host: string) {
  setRepairHost(host);
  navigate('/');
}

export function forget(id: string) {
  const m = list.find(m => m.id === id);
  if (m) void clearTiles(`wss://${m.host}/ws`);
  setMachines(list.filter(m => m.id !== id));
  forgetMachine(id);
  forgetToolbar(id);
  dropCards(id);
  clearPendingPlugins(id);
  forgetShortcuts(id);
}

export function updateMachine(id: string, patch: Partial<Machine>) {
  setMachines(list.map(m => m.id === id ? { ...m, ...patch } : m));
}

// ---- Chrome's Local Network Access ----
// Chrome asks before a public site may reach addresses like Tailscale's
// 100.x.y.z; once blocked, every request fails without saying why.
export type LocalAccess = 'granted' | 'prompt' | 'denied' | 'unknown';
export const [localAccess, setLocalAccess] = createSignal<LocalAccess>('unknown');
(async () => {
  try {
    const status = await navigator.permissions.query({ name: 'local-network-access' as PermissionName });
    const update = () => setLocalAccess(status.state as LocalAccess);
    update();
    status.addEventListener('change', update);
  } catch {}   // not Chrome, or a Chrome without the prompt: nothing to ask for
})();
export const BLOCKED_HELP = 'This browser is blocking the site from reaching devices on your network. Click the ' +
  'icon left of the address, allow "Local network access", and reload.';

// ---- reachability ----
export type Reach = 'checking' | 'up' | 'down' | 'stopped' | 'changed';
export const [reach, setReach] = createStore<Record<string, Reach>>({});

export type ProbeErrorKind = 'timeout' | 'peek_stopped' | 'wrong_service' | 'http' | 'network';

export class ProbeError extends Error {
  readonly kind: ProbeErrorKind;
  readonly status?: number;
  constructor(kind: ProbeErrorKind, message: string, status?: number) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

export interface About {
  id: string; name: string; protocol: number; providers?: ProviderAbout[];
  version?: string; update?: string | null;
  os?: string; sas?: string;
}

/** A machine's providers and version as it says them now, kept if they changed. */
export function learn(m: Machine, a: About, inventory: 'changed' | 'always' | 'skip' = 'changed'): Machine {
  const providers = (Array.isArray(a.providers) ? a.providers : []).filter(p => p && typeof p.name === 'string');
  if (JSON.stringify(providers) !== JSON.stringify(m.providers ?? [])) {
    updateMachine(m.id, { providers });
    if (inventory === 'changed') inventory = 'always';
  }
  if (inventory === 'always') void refreshPlugins(m, true);
  const version = typeof a.version === 'string' ? a.version : undefined;
  const update = typeof a.update === 'string' ? a.update : null;
  if (version !== m.version || update !== (m.update ?? null)) updateMachine(m.id, { version, update });
  const os = typeof a.os === 'string' ? a.os : undefined;
  const sas = typeof a.sas === 'string' ? a.sas : undefined;
  if (os !== m.os || sas !== m.sas) updateMachine(m.id, { os, sas });
  return list.find(o => o.id === m.id) ?? m;
}

export async function about(host: string, ms = 5000): Promise<About> {
  let r: Response;
  try {
    r = await fetch(`https://${host}/.well-known/peek`, { cache: 'no-store', signal: AbortSignal.timeout(ms) });
  } catch (e) {
    const name = (e as { name?: string })?.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new ProbeError('timeout', `Timed out reaching ${host}`);
    }
    throw new ProbeError('network', `Cannot reach ${host}`);
  }
  if (r.status === 502 || r.status === 503 || r.status === 504) {
    throw new ProbeError('peek_stopped', `HTTP ${r.status}`, r.status);
  }
  if (r.status === 404) {
    throw new ProbeError('wrong_service', `HTTP 404`, 404);
  }
  if (!r.ok) {
    throw new ProbeError('http', `HTTP ${r.status}`, r.status);
  }
  let data: unknown;
  try {
    data = await r.json();
  } catch {
    throw new ProbeError('wrong_service', 'Non-JSON response');
  }
  const info = data as Partial<About>;
  if (!info || typeof info.id !== 'string' || typeof info.protocol !== 'number') {
    throw new ProbeError('wrong_service', 'Unexpected response');
  }
  return info as About;
}

/** Monotonic generation so stale probes never overwrite newer probes or fresh pairings. */
let probeGen = 0;

/** Whether each machine answers, for the dots in the list, and then what
 *  the ones that do have to show on the cards. */
export function probeAll(diagnostics = false) {
  const gen = ++probeGen;
  const probes = machines().map(m => {
    if (!reach[m.id]) setReach(s => { s[m.id] = 'checking'; });
    return about(m.host, 4000)
      .then(a => {
        if (gen !== probeGen || !list.some(o => o.id === m.id && o.token === m.token)) return;
        if (a.id !== m.id) {
          setReach(s => { s[m.id] = 'changed'; });
          dropCards(m.id);
          clearPendingPlugins(m.id);
          return;
        }
        setReach(s => { s[m.id] = 'up'; });
        const fresh = learn(m, a);
        void refreshPlugins(fresh, false, diagnostics ? 0 : 60_000);
        // Providers that do not need peer reachability refresh right away
        // instead of waiting on any offline machine's probe timeout.
        refreshCards(fresh, 'local');
      })
      .catch(e => {
        if (gen !== probeGen || !list.some(o => o.id === m.id && o.token === m.token)) return;
        const kind = e instanceof ProbeError ? e.kind : 'network';
        setReach(s => { s[m.id] = kind === 'peek_stopped' ? 'stopped' : 'down'; });
        dropCards(m.id);
        clearPendingPlugins(m.id);
      });
  });
  // Once it is known of every machine: providers that take `peers` are told
  // which of the others are there, and "not yet known" would read as "away".
  Promise.all(probes).then(() => {
    if (gen !== probeGen) return;
    for (const m of machines()) if (reach[m.id] === 'up') refreshCards(m, 'peers');
  });
}

// ---- pairing ----
/** How this browser is listed on the machine (`peek clients`). */
export function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows'
    : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'unknown';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari' : 'browser';
  return NATIVE ? 'Peek app on Android' : `${browser} on ${os}`;
}

/** Trade a one-time code for this browser's own token, and add the machine. */
export async function pair(hostText: string, code: string): Promise<Machine> {
  const host = cleanHost(hostText);
  if (!host) throw new Error('Enter the machine’s Tailscale name, like my-pc.tail1234.ts.net.');
  // This site reaches a machine over HTTPS, whose certificate names it in
  // full: an address or a short name cannot work, so say what will.
  const ip = /^(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\])(?::(\d+))?$/.exec(host);
  if (ip) {
    throw new Error(`This site reaches a machine by its full Tailscale name, as \`peek pair\` prints it ` +
      `(like my-pc.tail1234.ts.net), not by its address. On your own network, open the machine’s own page ` +
      `instead: http://${ip[1]}:${ip[2] ?? 9182}/`);
  }
  if (!/^[^.:]+\./.test(host)) {
    throw new Error(`Enter the machine’s full Tailscale name, as \`peek pair\` prints it, like ` +
      `${host.replace(/:.*/, '')}.tail1234.ts.net.`);
  }
  let info: About;
  try {
    // Long enough for Tailscale to fetch the machine's certificate on its first HTTPS request.
    info = await about(host, 20000);
  } catch (e) {
    if (e instanceof ProbeError) {
      if (e.kind === 'peek_stopped') {
        throw new Error(`Tailscale reached ${host}, but peek is not running there (HTTP ${e.status}). ` +
          'Start peek on that machine (or run `peek install`) and try again.');
      }
      if (e.kind === 'wrong_service') {
        throw new Error(`${host} answered, but peek is not running on that address. ` +
          'Check which port `peek pair` set up on the machine.');
      }
      if (e.kind === 'timeout') {
        throw new Error(`Timed out reaching ${host}. Check that Tailscale is connected on this device ` +
          'and that no VPN or DNS setting is blocking *.ts.net.');
      }
      if (e.kind === 'http') {
        throw new Error(`${host} answered with HTTP ${e.status}.`);
      }
    }
    if (localAccess() === 'denied') throw new Error(BLOCKED_HELP);
    throw new Error(`Cannot reach ${host}. Check that Tailscale is connected on this device (and no VPN ` +
      'or ad-blocker is blocking *.ts.net), that peek is running there, and that `peek pair` worked. ' +
      'If the browser asks to access devices on your local network, allow it.');
  }
  let r: Response;
  try {
    r = await fetch(`https://${host}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, label: deviceLabel() }),
      cache: 'no-store',
    });
  } catch {
    throw new Error(`${info.name} did not answer. Try again.`);
  }
  if (r.status === 403) {
    const why = await r.json().catch(() => ({}));
    throw new Error(why.error === 'origin'
      ? `${info.name} does not accept this site. Start peek there with --web ${location.origin}.`
      : 'That code is wrong, used or expired. Run `peek pair` on the machine for a new one.');
  }
  if (r.status === 429) throw new Error('Too many wrong codes. Wait a minute and try again.');
  if (!r.ok) throw new Error(`${info.name} refused to pair (HTTP ${r.status}).`);
  const res = await r.json();
  const machine: Machine = { id: res.id, name: res.name || info.name, host, token: res.token, added: Date.now() };
  // Also whatever was paired at this address before: a machine whose id has
  // changed since (reinstalled, or now run as the service) would otherwise
  // stay listed, and its page would keep using the old token.
  for (const old of list) if (old.host === host || old.id === machine.id) {
    void clearTiles(`wss://${old.host}/ws`);
    dropCards(old.id);
    clearPendingPlugins(old.id);
    if (old.id !== machine.id) forgetShortcuts(old.id);
  }
  setMachines([...list.filter(m => m.id !== machine.id && m.host !== host), machine]);
  probeGen++;
  setReach(s => { s[machine.id] = 'up'; });
  return machine;
}
