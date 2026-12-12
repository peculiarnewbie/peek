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
// its socket for as long as it is watched).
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

/** A line of text: plain, quieter (`hint`), or something that went wrong. */
export interface TextItem { kind: 'text'; text: string; tone?: 'hint' | 'error'; busy?: boolean; about?: string }
/** A button. Pressed, its `do` goes back to the provider that sent it. */
export interface ButtonItem {
  kind: 'button';
  label: string;
  /** Said beside it, quietly. */
  note?: string;
  style?: 'primary';
  /** Asked before anything happens. */
  confirm?: string;
  do: unknown;
  /** Asked of the same provider on another machine first; if that one
   *  refuses, `do` is not sent. (Provisional.) */
  first?: { peer: string; do: unknown };
  about?: string;
}
/** Large figures, each with a label: "12 %". */
export interface TilesItem { kind: 'tiles'; tiles: { label: string; value: string }[]; about?: string }
/** Bars from 0 to 1, each with a label and what it stands for. */
export interface MetersItem { kind: 'meters'; meters: { label: string; fraction: number; text: string }[]; about?: string }
export type Item = TextItem | ButtonItem | TilesItem | MetersItem;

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

interface Answer { t: string; why?: string; place?: string; view?: View; record?: unknown; again?: number | null }

/** Anything may come from a provider: keep what can be drawn. */
function clean(view: unknown): View {
  const v = (view ?? {}) as Partial<View>;
  const items = (Array.isArray(v.items) ? v.items : []).filter((i): i is Item =>
    !!i && typeof i === 'object' && (
      (i.kind === 'text' && typeof i.text === 'string') ||
      (i.kind === 'button' && typeof i.label === 'string') ||
      (i.kind === 'tiles' && Array.isArray(i.tiles)) ||
      (i.kind === 'meters' && Array.isArray(i.meters))));
  return {
    title: typeof v.title === 'string' ? v.title : undefined,
    aside: typeof v.aside === 'string' ? v.aside : undefined,
    items,
  };
}

const withPlace = (m: Machine, place: string) => (m.providers ?? []).filter(p => p.places?.includes(place));

async function ask(m: Machine, provider: string, body: object, ms = 12000): Promise<Answer> {
  const r = await fetch(`https://${m.host}/api/provider/${encodeURIComponent(provider)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, token: m.token }),
    cache: 'no-store',
    signal: AbortSignal.timeout(ms),
  });
  const answer: Answer = await r.json().catch(() => ({ t: 'error', why: `HTTP ${r.status}` }));
  if (answer.t === 'error') throw new Error(answer.why ?? 'it refused');
  return answer;
}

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
/** Card views refreshed from the machine in this session (`<machine id>/<provider>`). */
const [liveCards, setLiveCards] = createStore<Record<string, boolean | undefined>>({});
/** What went wrong with the last button pressed on a machine's card. */
export const [cardError, setCardError] = createStore<Record<string, string | undefined>>({});
/** A button pressed on a machine's card is still being answered. */
export const [pressing, setPressing] = createStore<Record<string, boolean | undefined>>({});

let againTimer: ReturnType<typeof setTimeout> | undefined;
let refresh: () => void = () => {};
/** What the list calls to look at every machine again (its probe). */
export function onAgain(run: () => void) { refresh = run; }

/** A provider with something under way asks to be asked again soon. */
function again(seconds: number | null | undefined) {
  if (!seconds || seconds <= 0 || document.hidden) return;
  clearTimeout(againTimer);
  againTimer = setTimeout(() => { if (!document.hidden) refresh(); }, Math.max(1, Math.min(seconds, 60)) * 1000);
}

// A reply or error only belongs to the card that requested it. Replacing
// the entry also invalidates a read that started before a button press.
const requests = new Map<string, { writing: boolean }>();

export function dropProviderCard(machineId: string, provider: string) {
  requests.delete(`${machineId}/${provider}`);
  setCards(s => { if (s[machineId]) delete s[machineId][provider]; });
  setLiveCards(s => { delete s[`${machineId}/${provider}`]; });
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
  setLiveCards(s => { s[`${m.id}/${provider}`] = true; });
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
      // The others were asked without knowing this: ask them again.
      again(1);
    }
  }
  again(answer.again);
}

/** Ask a machine that is up for its card views: `local` providers right away,
 *  `peers` providers once every machine's reachability is known. */
export function refreshCards(m: Machine, scope: 'all' | 'local' | 'peers' = 'all') {
  const providers = withPlace(m, 'card');
  if (m.providers !== undefined) {
    const active = new Set(providers.map(p => p.name));
    const known = new Set(Object.keys(cachedCards[m.id] ?? {}));
    for (const key of requests.keys()) if (key.startsWith(`${m.id}/`)) known.add(key.slice(m.id.length + 1));
    for (const name of known) if (!active.has(name)) dropProviderCard(m.id, name);
  }
  for (const p of providers) {
    if (scope === 'local' && p.peers) continue;
    if (scope === 'peers' && !p.peers) continue;
    readCard(m, p);
  }
}

function readCard(m: Machine, p: ProviderAbout) {
  const key = `${m.id}/${p.name}`;
  if (requests.get(key)?.writing) return;
  const request = { writing: false };
  requests.set(key, request);
  ask(m, p.name, { t: 'view', place: 'card', peers: peersOf(m, p) }, 6000)
    .then(answer => { if (requests.get(key) === request) keep(m, p.name, answer); })
    .catch(() => { if (requests.get(key) === request) dropProviderCard(m.id, p.name); });
}

/** A machine went away: what it had on the cards goes with it. */
export function dropCards(id: string) {
  for (const key of requests.keys()) if (key.startsWith(`${id}/`)) requests.delete(key);
  setCards(s => { delete s[id]; });
  setLiveCards(s => {
    const prefix = `${id}/`;
    for (const k of Object.keys(s)) if (k.startsWith(prefix)) delete s[k];
  });
  if (id in cachedCards) {
    delete cachedCards[id];
    saveCards();
  }
}

export interface Shown { item: Item; from: Machine; provider: string }

/** Whether a card item is cached from a previous session or from a machine not yet up. */
export function cardStale(shown: Shown): boolean {
  return reach[shown.from.id] !== 'up' || !liveCards[`${shown.from.id}/${shown.provider}`];
}

/** What a machine's card shows: its own providers' items while it is up,
 *  and what the others' say about it (from the first that says anything). */
export function cardItems(m: Machine): Shown[] {
  const shown: Shown[] = [];
  const names = new Set<string>();
  for (const o of machines()) for (const name of Object.keys(cards[o.id] ?? {})) names.add(name);
  for (const provider of [...names].sort()) {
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
  const item = shown.item as ButtonItem;
  const key = `${from.id}/${provider}`;
  if (pressing[on.id] || requests.get(key)?.writing || (item.confirm && !confirm(item.confirm))) return;
  const request = { writing: true };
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
    request.writing = false;
    setPressing(s => { delete s[on.id]; });
  }
  if (requests.get(key) === request) again(1);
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
