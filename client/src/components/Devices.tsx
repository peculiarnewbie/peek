// Hosted site: the page of paired machines at `/`. Choosing one opens it
// at `/screen/<name>` (HostedScreen.tsx); the toolbar's back button (or the
// browser's) returns here. Beside it, `/plugins` has every machine's plugins
// (Plugins.tsx). Loaded only in the browser: the server renders Intro.tsx.
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js';
import {
  BLOCKED_HELP, cleanHost, favorite, forget, learn, localAccess, machines, navigate, openMachine, pagePath, pair,
  parseLink, PLUGINS_PATH, probeAll, reach, repairHost, screenPath, setFavorite, setRepairHost, updateMachine, type Machine,
} from '../hosted';
import { ago, canOpen, columns, hasPage, picked, pluginError, refreshPlugins, setPicked, setPluginError } from '../plugins';
import { showSettings } from '../actions';
import { isProvider } from '../app-navigation';
import { tabHidden } from '../state';
import { checkQuietly, upgrade, updating } from '../update';
import { askConfirm, store } from '../util';
import { cardError, cardItems, cardReport, cardStale, press, pressing, refreshCards, watchCards } from '../views';
import { Icon } from './Icons';
import { Foot } from './Foot';
import { AddForm, Header, Intro } from './Intro';
import { canScan, QrScan } from './QrScan';
import { AppLink, PluginDetails, PluginsOverview } from './Plugins';
import { Settings } from './Settings';
import { ItemView } from './View';

const [error, setError] = createSignal('');
const [hostField, setHostField] = createSignal('');
const [codeField, setCodeField] = createSignal('');
const [busy, setBusy] = createSignal(false);
const [adding, setAdding] = createSignal(false);
const [scanning, setScanning] = createSignal(false);
/** The machines as cards in a grid, or as rows in a list; kept per browser. */
type Layout = 'grid' | 'list';
const [layout, setLayoutSignal] = createSignal<Layout>(store.get('machines-view') === 'list' ? 'list' : 'grid');
const setLayout = (v: Layout) => { setLayoutSignal(v); store.set('machines-view', v); };
// Narrower, the grid is one card per row already: no choice to offer.
const wideQuery = matchMedia('(min-width: 601px)');
const [wide, setWide] = createSignal(wideQuery.matches);
wideQuery.addEventListener('change', e => setWide(e.matches));
const listed = () => wide() && layout() === 'list';

async function submit(host: string, code: string) {
  setBusy(true);
  setError('');
  try {
    const m = await pair(host, code);
    setHostField('');
    setCodeField('');
    setAdding(false);
    openMachine(m);
  } catch (e) {
    setError((e as Error).message);
    setAdding(true);
  } finally {
    setBusy(false);
  }
}

/** Opened through a pairing link: pair straight away. */
export function pairFromUrl() {
  const link = parseLink(location.href);
  if (!link) {
    navigate('/', true);
    return;
  }
  // Keep the one-time code out of history without leaving `/pair` (leaving to
  // `/` while `machines()` is still empty would unmount this page for Welcome
  // and hide any pairing error).
  history.replaceState(null, '', '/pair');
  setHostField(link.host);
  setCodeField(link.code);
  setAdding(true);
  void submit(link.host, link.code);
}

const STATUS = {
  up: 'Online',
  down: 'Offline',
  stopped: 'peek stopped',
  changed: 'Host changed · pair again',
  checking: 'Checking…',
} as const;
export const baseFor = (m: Machine) => `https://${m.host}`;
export const upgradeMachine = (m: Machine) => upgrade(baseFor(m), m.token, a => learn(m, a));

function Card(props: { m: Machine }) {
  const state = () => reach[props.m.id] ?? 'checking';
  const down = () => state() !== 'up' && state() !== 'checking';
  return (
    <div class={['dcard', { down: down() }]}>
      <div class="dtop">
        <a class="dopen" href={screenPath(props.m)} onClick={e => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;   // new tab still works
          e.preventDefault();
          openMachine(props.m);
        }}>
          <span class="dicon"><Icon name="monitor" /></span>
          <span class="dname" title={props.m.name}>{props.m.name}</span>
          <span class="dhost" title={props.m.host}>{props.m.host}</span>
          <span class="dstate"><span class={['mdot', { up: state() === 'up', down: down() }]} />
            {STATUS[state()]}</span>
        </a>
        {/* In the list, a newer peek sits cleanly in the header, away from provider controls. */}
        <Show when={listed()}><CardUpdate m={props.m} /></Show>
        <div class="dacts">
          <button class={['dfav tb icon', { on: favorite() === props.m.id }]} tabindex={-1}
            title={favorite() === props.m.id ? 'Favorite: the app icon’s shortcut opens it (tap to unset)'
              : 'Make favorite: long-press the app icon to open it'}
            onClick={() => setFavorite(favorite() === props.m.id ? null : props.m.id)}>
            <Icon name="star" />
          </button>
          <button class="dforget tb icon" tabindex={-1} title={`Forget ${props.m.name}`}
            onClick={() => { void askConfirm(`Forget ${props.m.name}? Pairing it again needs a new code.`).then(ok => { if (ok) forget(props.m.id); }); }}>
            <Icon name="x" />
          </button>
        </div>
      </div>
      <div class="dmain">
        <CardViews m={props.m} />
        <Show when={!listed()}><CardUpdate m={props.m} /></Show>
        <CardPlugins m={props.m} />
      </div>
    </div>
  );
}

/** A newer peek the machine can update itself to, and the update under way. */
function CardUpdate(props: { m: Machine }) {
  const [error, setError] = createSignal('');
  const busy = () => updating[baseFor(props.m)];
  const online = () => reach[props.m.id] === 'up';
  const go = () => {
    setError('');
    upgradeMachine(props.m).catch(e => setError(`Not updated: ${e?.message ?? e}`));
  };
  return (
    <Show when={busy() || error() || (online() && props.m.update)}>
      <div class="dviews dupdate">
        <div class="vrow">
          <p class={['vtext', { busy: !!busy(), wrong: !busy() && !!error() }]}>
            {busy() ?? (error() || `peek ${props.m.update} is available`)}
          </p>
          <Show when={!busy() && online() && props.m.update}>
            <button class="btn small" tabindex={-1} onClick={go}>Update</button>
          </Show>
        </div>
      </div>
    </Show>
  );
}

/** Unasked, each online machine looks for a newer peek when the list first
 *  shows it, and again hourly while the list is open. When each last did is
 *  kept per browser, so reloading the page does not ask again. */
const AUTO_CHECK_EVERY = 60 * 60 * 1000;
const autoChecking = new Set<string>();
function autoCheckUpdates() {
  let last: Record<string, number> = {};
  try { last = JSON.parse(store.get('update-checks') ?? '{}') ?? {}; } catch { /* start afresh */ }
  const now = Date.now();
  const kept: Record<string, number> = {};
  let asked = false;
  for (const m of machines()) {
    if (last[m.id]) kept[m.id] = last[m.id];
    if (reach[m.id] !== 'up' || autoChecking.has(m.id) || updating[baseFor(m)]
      || now - (last[m.id] ?? 0) < AUTO_CHECK_EVERY) continue;
    kept[m.id] = now;
    asked = true;
    autoChecking.add(m.id);
    checkQuietly(baseFor(m), m.token)
      .then(({ version, update }) => updateMachine(m.id, { version, update }))
      .catch(() => { /* view-only, or not a peek that updates itself: the button says why */ })
      .finally(() => autoChecking.delete(m.id));
  }
  if (asked) store.set('update-checks', JSON.stringify(kept));
}

export function FleetUpdates() {
  const online = () => machines().filter(m => reach[m.id] === 'up');
  const updates = () => online().filter(m => m.update);
  const [working, setWorking] = createSignal<'check' | 'update' | null>(null);
  const [message, setMessage] = createSignal('');
  const [errors, setErrors] = createSignal<string[]>([]);
  const disabled = () => !!working() || online().some(m => updating[baseFor(m)]);
  // Quietly: a "Checking…" line on every card would push the list about, and
  // the button says it is checking. Only a card with an update grows.
  const check = async (m: Machine) => {
    const { version, update } = await checkQuietly(baseFor(m), m.token);
    updateMachine(m.id, { version, update });
  };
  const run = async (checking: boolean) => {
    if (disabled()) return;
    const targets = checking ? online() : updates();
    setWorking(checking ? 'check' : 'update');
    setMessage('');
    setErrors([]);
    try {
      const action = checking ? check : upgradeMachine;
      const failures = (await Promise.all(targets.map(async m => {
        try { await action(m); }
        catch (e) { return `${m.name}: ${(e as Error).message}`; }
      }))).filter((e): e is string => e !== undefined);
      setErrors(failures);
      setMessage(checking ? 'All up to date' : 'Updated');
    } finally {
      setWorking(null);
    }
  };
  // The outcome is said on the buttons' own line, so nothing below moves.
  return (
    <div class="fleet-updates">
      <div class="vrow">
        <button class="btn small alt flip" disabled={disabled() || !online().length} onClick={() => void run(true)}>
          <span class={{ hide: working() === 'check' }}>Check for updates</span>
          <span class={{ hide: working() !== 'check' }}>Checking…</span>
        </button>
        <Show when={updates().length} fallback={
          <Show when={!working() && !errors().length && message()}><p class="vtext quiet" role="status">{message()}</p></Show>
        }>
          <button class="btn small" disabled={disabled()} onClick={() => void run(false)}>Update all ({updates().length})</button>
        </Show>
      </div>
      <Show when={errors().length}>
        <div role="status"><For each={errors()}>{why => <p class="vtext wrong">{why}</p>}</For></div>
      </Show>
    </div>
  );
}

// A saved selection may no longer be installed anywhere.
const selected = () => picked() ? columns().find(c => c.name === picked()) : undefined;

/** What the machines' providers ask to be shown on this card (views.ts). */
function CardViews(props: { m: Machine }) {
  const shown = () => cardItems(props.m, selected()?.name);
  const stamp = () => {
    const name = selected()?.name;
    const m = props.m;
    if (!name || reach[m.id] !== 'up' || !m.providers?.some(p => p.name === name && p.places?.includes('card'))) return '';
    const result = cardReport(m.id, name);
    if (!result) return 'Checking card…';
    const time = new Date(result.at).toLocaleTimeString();
    if (result.failed) return `Card did not respond · ${time}`;
    return shown().length ? `Updated ${time}` : `Quiet · ${time}`;
  };
  const allStale = () => shown().length > 0 && shown().every(cardStale);
  return (
    <Show when={shown().length || stamp() || cardError[props.m.id]}>
      <div class={['dviews', { stale: allStale() }]}>
        <For each={shown()} keyed={false}>{s => (
          <ItemView item={s().item} disabled={pressing[props.m.id] || cardStale(s())} onPress={() => press(props.m, s())}
            href={route => pagePath(props.m, s().provider, route)}
            onOpen={s().from.id === props.m.id && isProvider(s().provider) && s().provider !== 'plugins' && hasPage(props.m, s().provider)
              ? route => navigate(pagePath(props.m, s().provider, route)) : undefined} />
        )}</For>
        <Show when={stamp()}>{s => <small class="pasof">{s()}</small>}</Show>
        <Show when={cardError[props.m.id]}>{why => <p class="vtext wrong">{why()}</p>}</Show>
      </div>
    </Show>
  );
}

/** Only apps with a live page are links. Other tags select the fleet comparison. */
function CardPlugins(props: { m: Machine }) {
  const items = () => props.m.plugins?.items ?? [];
  const asOf = () => reach[props.m.id] !== 'up' && props.m.plugins ? ago(props.m.plugins.at) : null;
  return (
    <Show when={selected()} fallback={
      <Show when={items().length || hasPage(props.m, 'plugins')}>
        <div class={['dplugins', { stale: !!asOf() }]}>
          <For each={items()}>{i => (
            <Show when={canOpen(props.m, i)} fallback={
              <button class={['ptag', { off: !i.on }]} title={`Compare ${i.name} across machines`}
                onClick={() => setPicked(i.name)}>{i.name}</button>
            }><AppLink m={props.m} name={i.name} tag /></Show>
          )}</For>
          <Show when={hasPage(props.m, 'plugins')}><AppLink m={props.m} name="plugins" /></Show>
          <Show when={asOf()}>{a => <span class="pasof">as of {a()}</span>}</Show>
        </div>
      </Show>
    }>{c => <PluginDetails m={props.m} c={c()} where="card" />}</Show>
  );
}

/** Pick a plugin to compare the machines' cards by. */
function PluginFilter() {
  const known = () => machines().filter(m => m.plugins).length;
  return (
    <Show when={columns().length}>
      <div class="pfilter">
        <span>Plugins</span>
        <button class={['pill', { sel: !selected() }]} aria-pressed={!selected() ? 'true' : 'false'} onClick={() => setPicked(null)}>All</button>
        <For each={columns()}>{c => (
          <button class={['pill', { sel: picked() === c.name }]} aria-pressed={picked() === c.name ? 'true' : 'false'}
            onClick={() => setPicked(picked() === c.name ? null : c.name)}>
            {c.name} <em>{machines().filter(m => m.plugins?.items.some(i => i.name === c.name && i.on)).length}/{known()}</em>
          </button>
        )}</For>
      </div>
    </Show>
  );
}

/** A whole pairing link pasted in the host field fills in both fields. */
function onHostInput(value: string) {
  const link = parseLink(value);
  if (link) { setHostField(link.host); setCodeField(link.code); } else setHostField(value);
}

/** The list of machines, or every machine's plugins (`/plugins`). */
export function MachinesPage(props: { plugins?: boolean }) {
  // A list reply replaces the machine object. Track only the selected name
  // so that learning a new status cannot tear down the card that asked for it.
  const filter = createMemo(() => tabHidden() || props.plugins ? false : selected()?.name ?? null);
  createEffect(filter, (name, previous) => untrack(() => {
    if (name === false) return;
    const stop = watchCards(name);
    // Initial display and tab resume have a probe below. Switching the filter
    // can use the known reachability without restarting discovery.
    if (previous !== undefined && previous !== false) {
      for (const m of machines()) if (reach[m.id] === 'up') {
        refreshCards(m);
        if (name) void refreshPlugins(m, false, 10_000);
      }
    }
    return stop;
  }));
  createEffect(() => !tabHidden(), visible => {
    if (!visible) return;
    const probe = () => probeAll(!!props.plugins || !!filter());
    untrack(probe);
    const timer = setInterval(() => { probe(); autoCheckUpdates(); }, 10000);
    return () => clearInterval(timer);
  });
  createEffect(picked, () => { setPluginError(''); });
  // As soon as a machine is seen online, rather than on the next tick.
  createEffect(() => !tabHidden() && machines().filter(m => reach[m.id] === 'up').map(m => m.id).join(' '), online => {
    if (online) autoCheckUpdates();
  });
  createEffect(repairHost, host => {
    if (!host) return;
    setHostField(host);
    setCodeField('');
    setError('');
    setAdding(true);
    setRepairHost(null);
  });
  const showForm = () => adding() || machines().length === 0;
  const onPlugins = () => !!props.plugins && machines().length > 0;
  return (
    <main id="devices">
      <Header>
        <Show when={machines().length && !showForm()}>
          <button class="tb" tabindex={-1} title="Add a machine" aria-label="Add a machine" onClick={() => { setError(''); setAdding(true); navigate('/'); }}>
            <Icon name="plus" /><span>Add a machine</span>
          </button>
        </Show>
        <Show when={machines().length}>
          <button class="tb" tabindex={-1} title="Settings" aria-label="Settings" onClick={() => showSettings(true)}>
            <Icon name="sliders" /><span>Settings</span>
          </button>
        </Show>
      </Header>
      <Show when={localAccess() === 'denied'}>
        <p class="err banner">{BLOCKED_HELP}</p>
      </Show>
      <Show when={machines().length}>
        <div class="dtabs-row">
          <div class="dtabs" role="tablist">
            <button class="tb" tabindex={-1} aria-pressed={!onPlugins() ? 'true' : 'false'} onClick={() => navigate('/')}>Machines</button>
            <button class="tb" tabindex={-1} aria-pressed={onPlugins() ? 'true' : 'false'} onClick={() => navigate(PLUGINS_PATH)}>Plugins</button>
          </div>
          <Show when={!onPlugins() && wide()}>
            <div class="dtabs" role="group" aria-label="Show machines as">
              <button class="tb icon" tabindex={-1} title="Grid" aria-label="Grid"
                aria-pressed={layout() === 'grid' ? 'true' : 'false'} onClick={() => setLayout('grid')}>
                <Icon name="grid" />
              </button>
              <button class="tb icon" tabindex={-1} title="List" aria-label="List"
                aria-pressed={layout() === 'list' ? 'true' : 'false'} onClick={() => setLayout('list')}>
                <Icon name="list" />
              </button>
            </div>
          </Show>
        </div>
      </Show>
      <Show when={!onPlugins()} fallback={<PluginsOverview />}>
        <Show when={machines().length} fallback={<Intro />}>
          <FleetUpdates />
          <PluginFilter />
          <Show when={pluginError()}><p class="err banner" role="alert">{pluginError()}</p></Show>
          <div class={['dgrid', { list: listed() }]}>
            <For each={machines()}>{m => <Card m={m} />}</For>
          </div>
        </Show>
        <Show when={showForm()}>
          <AddForm host={hostField()} code={codeField()} busy={busy()} error={error()}
            ready={!busy() && !!cleanHost(hostField()) && !!codeField().trim()}
            scan={canScan()} cancel={machines().length > 0}
            onHost={onHostInput} onCode={setCodeField}
            onSubmit={() => { if (!busy()) submit(hostField(), codeField()); }}
            onScan={() => { setError(''); setScanning(true); }}
            onCancel={() => {
              setAdding(false);
              setError('');
              if (location.pathname === '/pair') navigate('/', true);
            }} />
        </Show>
        <Show when={scanning()}>
          <QrScan onClose={() => setScanning(false)} onLink={(host, code) => {
            setScanning(false);
            setHostField(host);
            setCodeField(code);
            submit(host, code);
          }} />
        </Show>
      </Show>
      <Foot />
      <Settings />
    </main>
  );
}
