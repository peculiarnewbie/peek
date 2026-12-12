import { createSignal } from 'solid-js';
// What a machine's providers ask to be shown, and asking them.
//
// A provider is a program on a machine, beside its screen: peek's own
// (vitals, power) or one added there. It says what to show and this page
// draws it, from a few stock pieces: a line of text, a button, tiles,
// meters. No code of a provider's runs here, and this page knows nothing of
// what any of them is for. docs/providers.md has the whole of it.
//
// Views have a place: `card`, on a machine's card in the list (asked for by
// request, every so often), and `page`, on the machine's own page (sent on
// its socket for as long as it is watched), and `toolbar` (see toolbar.ts).
//
// Two things are provisional, and may change with the second provider to
// use them:
// - Records. A view can come with a record: what its provider lets the same
//   provider on the other paired machines know of this one. This browser
//   is the only thing paired with them all, so it carries the records, and
//   keeps them for while a machine is away.
// - Items about another machine. A view's item can name another machine,
//   and is shown on that one's card. Pressing its button still asks the
//   machine that sent it.
import { createStore, reconcile } from 'solid-js';
import { machines, reach, updateMachine, type Machine } from './hosted';
import { store } from './util';
import { ask, type Answer } from './provider-request';
import { isRoute } from './app-navigation';

/** A line of text: plain, quieter (`hint`), or something that went wrong. */
export interface TextItem { kind: 'text'; text: string; tone?: 'hint' | 'error'; busy?: boolean; about?: string }
/** A button. Pressed, its `do` goes back to the provider that sent it. */
export interface ButtonItem {
  kind: 'button';
  label: string;
  /** Said beside it, quietly. */
  note?: string;
  style?: 'primary';
  disabled?: string;
  /** Asked before anything happens. */
  confirm?: string;
  do: unknown;
  /** Asked of the same provider on another machine first; if that one
   *  refuses, `do` is not sent. (Provisional.) */
  first?: { peer: string; do: unknown };
  about?: string;
}
/** Navigation is always relative to this provider on this machine. */
export interface OpenItem { kind: 'open'; label: string; route?: string; about?: never }
/** Large figures, each with a label: "12 %". */
export interface TilesItem { kind: 'tiles'; tiles: { label: string; value: string }[]; about?: string }
/** Bars from 0 to 1, each with a label and what it stands for. */
export interface MetersItem { kind: 'meters'; meters: { label: string; fraction: number; text: string }[]; about?: string }
export type Item = TextItem | ButtonItem | OpenItem | TilesItem | MetersItem;

export interface View { title?: string; aside?: string; items: Item[] }

/** What a machine says of one of its providers (`/.well-known/peek`). */
export interface ProviderAbout {
  name: string;
  /** Where it has something to show. */
  places?: string[];
  /** It wants the records of the same provider on the other machines. */
  peers?: boolean;
  /** It has a page of its own, which the machine serves (Frame.tsx). */
  frame?: boolean;
}

/** Descriptor for the client served by a machine itself. Refresh after a
 * management page changes providers, just as the hosted client does. */
export const [own, setOwn] = createSignal<{
  name?: string; providers?: ProviderAbout[]; version?: string; update?: string | null; os?: string; sas?: string;
} | null>(null);
export async function refreshOwn() {
  try { const r = await fetch('/.well-known/peek', { cache: 'no-store' }); if (r.ok) setOwn(await r.json()); }
  catch { /* the main connection reports availability */ }
}

export const frameProviders = (m: { providers?: ProviderAbout[] } | null | undefined) =>
  (m?.providers ?? []).filter(p => p.frame).map(p => p.name);

/** Anything may come from a provider: keep what can be drawn. */
function clean(view: unknown): View {
  const v = (view ?? {}) as Partial<View>;
  const items = (Array.isArray(v.items) ? v.items : []).filter((i): i is Item =>
    !!i && typeof i === 'object' && (
      (i.kind === 'text' && typeof i.text === 'string') ||
      (i.kind === 'button' && typeof i.label === 'string') ||
      (i.kind === 'open' && typeof i.label === 'string' && i.label.trim().length > 0 && i.label.length <= 80 &&
        (i.route === undefined || isRoute(i.route)) && Object.keys(i).every(k => k === 'kind' || k === 'label' || k === 'route')) ||
      (i.kind === 'tiles' && Array.isArray(i.tiles) && i.tiles.every((tile: TilesItem['tiles'][number]) =>
        tile && typeof tile.label === 'string' && (typeof tile.value === 'string' || typeof tile.value === 'number'))) ||
      (i.kind === 'meters' && Array.isArray(i.meters) && i.meters.every((meter: MetersItem['meters'][number]) =>
        meter && typeof meter.label === 'string' && Number.isFinite(meter.fraction) && typeof meter.text === 'string'))));
  return {
    title: typeof v.title === 'string' ? v.title : undefined,
    aside: typeof v.aside === 'string' ? v.aside : undefined,
    items,
  };
}

const withPlace = (m: Machine, place: string) => (m.providers ?? []).filter(p => p.places?.includes(place));

/** The other machines with this provider, as it is told of them. */
function peersOf(m: Machine, provider: ProviderAbout) {
  if (!provider.peers) return undefined;
  return machines()
    .filter(o => o.id !== m.id && (o.records?.[provider.name] !== undefined || o.providers?.some(p => p.name === provider.name)))
    .map(o => ({ id: o.id, name: o.name, up: reach[o.id] === 'up', record: o.records?.[provider.name] ?? null }));
}

// ---- cards ----

const CARDS_KEY = 'cards';

function loadCards(): Record<string, Record<string, View>> {
  try {
    const raw = JSON.parse(store.get(CARDS_KEY) ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, Record<string, View>> = {};
    for (const [id, views] of Object.entries(raw as Record<string, unknown>)) {
      if (!views || typeof views !== 'object' || Array.isArray(views)) continue;
      const byProvider: Record<string, View> = {};
      for (const [provider, view] of Object.entries(views as Record<string, unknown>)) {
        const cleaned = clean(view);
        if (cleaned.items.length) byProvider[provider] = cleaned;
      }
      if (Object.keys(byProvider).length) out[id] = byProvider;
    }
    return out;
  } catch { return {}; }
}

let cachedCards = loadCards();
function saveCards() {
  try { store.set(CARDS_KEY, JSON.stringify(cachedCards)); } catch {}
}

/** Each machine's card views, by provider. Hydrated from the last session so
 *  cards show immediately, and dropped when a machine is confirmed away. */
const [cards, setCards] = createStore<Record<string, Record<string, View>>>(loadCards());
/** Only a successful read in this view makes a cached card actionable. */
const [reports, setReports] = createStore<Record<string, { at: number; failed: boolean }>>({});
export const cardReport = (id: string, provider: string) => reports[`${id}/${provider}`];
/** What went wrong with the last button pressed on a machine's card. */
export const [cardError, setCardError] = createStore<Record<string, string | undefined>>({});
/** A button pressed on a machine's card is still being answered. */
export const [pressing, setPressing] = createStore<Record<string, boolean | undefined>>({});

// Only Machines owns card polling. null means all providers, undefined means
// the view is gone. Reads, writes and deadlines all belong to one card.
let selection: string | null | undefined;
const requests = new Map<string, { read?: AbortController; queued?: boolean }>();
const timers = new Map<string, { timer: ReturnType<typeof setTimeout>; due: number }>();

function cancel(key: string) {
  clearTimeout(timers.get(key)?.timer);
  timers.delete(key);
  requests.get(key)?.read?.abort();
  requests.delete(key);
}

export function watchCards(filter: string | null) {
  selection = filter;
  return () => {
    selection = undefined;
    for (const key of timers.keys()) cancel(key);
    for (const key of requests.keys()) cancel(key);
    setReports(reconcile({}));
    setCardError(reconcile({}));
  };
}

function wanted(name: string) {
  return selection === null || selection === name;
}

/** Keep the earliest deadline. Resolve the provider and its peers again at
 *  that point, so a timer never carries old credentials or reachability. */
function again(id: string, name: string, seconds?: number | null) {
  if (!seconds || seconds <= 0 || !wanted(name) || document.hidden) return;
  const key = `${id}/${name}`;
  const ms = Math.max(1, Math.min(seconds, 60)) * 1000;
  const due = Date.now() + ms;
  const pending = timers.get(key);
  if (pending && pending.due <= due) return;
  clearTimeout(pending?.timer);
  const timer = setTimeout(() => {
    timers.delete(key);
    const m = machines().find(m => m.id === id);
    if (!m || document.hidden || !wanted(name) || reach[id] !== 'up') return;
    const p = withPlace(m, 'card').find(p => p.name === name);
    if (p) readCard(m, p, true);
  }, ms);
  timers.set(key, { timer, due });
}

export function dropProviderCard(machineId: string, provider: string) {
  const key = `${machineId}/${provider}`;
  cancel(key);
  setReports(s => { delete s[key]; });
  setCards(s => { if (s[machineId]) delete s[machineId][provider]; });
  if (cachedCards[machineId]) {
    delete cachedCards[machineId][provider];
    if (!Object.keys(cachedCards[machineId]).length) delete cachedCards[machineId];
    saveCards();
  }
}

function keep(m: Machine, provider: string, answer: Answer) {
  const view = clean(answer.view);
  setCards(s => {
    const views = (s[m.id] ??= {});
    if (views[provider]) reconcile(view)(views[provider]);
    else views[provider] = view;
  });
  setReports(s => { s[`${m.id}/${provider}`] = { at: Date.now(), failed: false }; });
  if (view.items.length) {
    (cachedCards[m.id] ??= {})[provider] = view;
  } else if (cachedCards[m.id]) {
    delete cachedCards[m.id][provider];
    if (!Object.keys(cachedCards[m.id]).length) delete cachedCards[m.id];
  }
  saveCards();
  if (answer.record !== undefined) {
    const now = machines().find(x => x.id === m.id);
    if (now && JSON.stringify(now.records?.[provider]) !== JSON.stringify(answer.record)) {
      updateMachine(m.id, { records: { ...now.records, [provider]: answer.record } });
      for (const other of machines()) {
        if (other.id !== m.id && reach[other.id] === 'up' && withPlace(other, 'card').some(p => p.name === provider && p.peers)) {
          again(other.id, provider, 1);
        }
      }
    }
  }
  again(m.id, provider, answer.again);
}

/** Ask a machine that is up for its card views: `local` providers right away,
 *  `peers` providers once every machine's reachability is known. */
export function refreshCards(m: Machine, scope: 'all' | 'local' | 'peers' = 'all') {
  if (selection === undefined) return;
  const providers = withPlace(m, 'card');
  if (m.providers !== undefined) {
    const active = new Set(providers.map(p => p.name));
    const known = new Set(Object.keys(cachedCards[m.id] ?? {}));
    for (const key of [...requests.keys(), ...timers.keys(), ...Object.keys(reports)]) {
      if (key.startsWith(`${m.id}/`)) known.add(key.slice(m.id.length + 1));
    }
    for (const name of known) if (!active.has(name)) dropProviderCard(m.id, name);
  }
  for (const p of providers) {
    if (!wanted(p.name)) continue;
    if (scope === 'local' && p.peers) continue;
    if (scope === 'peers' && !p.peers) continue;
    readCard(m, p);
  }
}

/** A change made here invalidates just that provider's card. */
export function refreshCard(m: Machine, name: string) {
  const p = withPlace(m, 'card').find(p => p.name === name);
  if (p && wanted(name) && reach[m.id] === 'up') readCard(m, p, true);
}

async function readCard(m: Machine, p: ProviderAbout, invalidated = false) {
  const key = `${m.id}/${p.name}`;
  const pending = requests.get(key);
  if (pending) {
    // A new record may have arrived after this read's peers were assembled.
    if (invalidated && pending.read) pending.queued = true;
    return;
  }
  const request = { read: new AbortController(), queued: false };
  requests.set(key, request);
  try {
    const answer = await ask(m, p.name, { t: 'view', place: 'card', peers: peersOf(m, p) }, 6000, request.read.signal);
    if (answer.t !== 'view' || !answer.view) throw new Error('Invalid card response');
    if (requests.get(key) === request) keep(m, p.name, answer);
  } catch {
    if (requests.get(key) === request) {
      dropProviderCard(m.id, p.name);
      setReports(s => { s[key] = { at: Date.now(), failed: true }; });
    }
  } finally {
    if (requests.get(key) === request) requests.delete(key);
    if (request.queued && !request.read.signal.aborted) again(m.id, p.name, 1);
  }
}

/** A machine went away: what it had on the cards goes with it. */
export function dropCards(id: string) {
  for (const key of [...requests.keys(), ...timers.keys()]) if (key.startsWith(`${id}/`)) cancel(key);
  setCards(s => { delete s[id]; });
  setReports(s => {
    for (const key of Object.keys(s)) if (key.startsWith(`${id}/`)) delete s[key];
  });
  setCardError(s => { delete s[id]; });
  if (id in cachedCards) {
    delete cachedCards[id];
    saveCards();
  }
}

export interface Shown { item: Item; from: Machine; provider: string }

/** Whether a card item is cached from a previous session or from a machine not yet up. */
export function cardStale(shown: Shown): boolean {
  const report = cardReport(shown.from.id, shown.provider);
  return reach[shown.from.id] !== 'up' || !report || report.failed;
}

/** What a machine's card shows: its own providers' items while it is up,
 *  and what the others' say about it (from the first that says anything). */
export function cardItems(m: Machine, filter?: string | null): Shown[] {
  const shown: Shown[] = [];
  const names = new Set<string>();
  for (const o of machines()) for (const name of Object.keys(cards[o.id] ?? {})) names.add(name);
  for (const provider of [...names].sort()) {
    if (filter && provider !== filter) continue;
    for (const item of cards[m.id]?.[provider]?.items ?? []) {
      if (!item.about) shown.push({ item, from: m, provider });
    }
    for (const o of machines()) {
      if (o.id === m.id) continue;
      const about = (cards[o.id]?.[provider]?.items ?? []).filter(i => i.about === m.id);
      if (about.length) {
        shown.push(...about.map(item => ({ item, from: o, provider })));
        break;
      }
    }
  }
  return shown;
}

/** A button on `on`'s card was pressed. */
export async function press(on: Machine, shown: Shown) {
  const { from, provider } = shown;
  const item = shown.item;
  if (item.kind !== 'button' || item.disabled) return;
  const key = `${from.id}/${provider}`;
  const pending = requests.get(key);
  if (pressing[on.id] || (pending && !pending.read) || (item.confirm && !confirm(item.confirm))) return;
  cancel(key);
  const request = {};
  requests.set(key, request);
  setCardError(s => { delete s[on.id]; });
  setPressing(s => { s[on.id] = true; });
  try {
    if (item.first) {
      const peer = machines().find(o => o.id === item.first!.peer);
      if (!peer) throw new Error('the machine it needs is no longer paired here');
      try {
        await ask(peer, provider, { t: 'peer', from: { id: from.id, name: from.name }, do: item.first.do });
      } catch (e) {
        throw new Error(`${peer.name} could not help: ${(e as Error).message}`);
      }
    }
    const about = from.providers?.find(p => p.name === provider);
    if (requests.get(key) !== request) return;
    const answer = await ask(from, provider, { t: 'do', do: item.do, peers: about && peersOf(from, about) });
    if (requests.get(key) === request) keep(from, provider, answer);
  } catch (e) {
    if (requests.get(key) === request) setCardError(s => { s[on.id] = `${item.label}: ${(e as Error).message}`; });
  } finally {
    if (requests.get(key) === request) {
      requests.delete(key);
      again(from.id, provider, 1);
    }
    setPressing(s => { delete s[on.id]; });
  }
}

// ---- the page ----

/** The page's views, by provider: for the machine this page is connected to. */
export const [pages, setPages] = createStore<Record<string, View>>({});

/** A provider's message on the socket. */
export function fromProvider(provider: string, m: Answer) {
  if (m?.t === 'error') {
    const text = typeof m.why === 'string' ? m.why : 'Request refused';
    setPages(s => { s[provider] = { title: provider, items: [{ kind: 'text', tone: 'error', text }] }; });
    return;
  }
  if (m?.t !== 'view' || m.place !== 'page') return;
  const view = clean(m.view);
  setPages(s => { if (s[provider]) reconcile(view)(s[provider]); else s[provider] = view; });
}

export function dropPages() {
  setPages(reconcile({}));
}

/** The providers with something for the page, on the machine this page is
 *  connected to. */
export const pageProviders = (m: { providers?: ProviderAbout[] } | null | undefined) =>
  (m?.providers ?? []).filter(p => p.places?.includes('page')).map(p => p.name);
