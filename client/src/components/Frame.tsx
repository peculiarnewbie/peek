// A provider's own page, shown in a frame (a spike: see docs/frames.md):
// in a panel over the screen, or in place of it at /screen/<machine>/<provider>.
//
// The page is served by the machine (/p/<name>/), so it runs as the
// machine's origin and never as this client's: it cannot read this page or
// its storage, where the tokens are. It gets a ticket for its provider, not
// a token. Its box is always drawn with the provider's and the machine's
// names, so nothing in it can pass for this client.
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack, type Accessor } from 'solid-js';
import { isProvider, pageNavigation } from '../app-navigation';
import { machine, send } from '../connection';
import { about, current, favorite, home, learn, machines, navigate, pagePath, screenPath, setFavorite, shownPage, shownRoute, HOSTED } from '../hosted';
import type { machineSession } from '../machine-operations';
import { active, framed, live, onPage, setFramed, tabHidden } from '../state';
import { frameProviders, own, refreshOwn } from '../views';
import { Icon } from './Icons';

/** Peek's own page for managing plugins: opened from Settings, not the toolbar. */
export const PLUGINS = 'plugins';
/** The machine shown now, as its descriptor says. */
const shown = () => HOSTED ? current() : own();
/** Pages of the machine's apps (files, say), for the toolbar. */
export const appPages = () => frameProviders(shown()).filter(p => isProvider(p) && p !== PLUGINS);
/** Whether the machine has the plugins page. */
export const hasPlugins = () => frameProviders(shown()).includes(PLUGINS);

// Panel navigation stays in memory on the direct client.
const [panelRoute, setPanelRoute] = createSignal<string | null>(null);

export function openPage(name: string, route?: string) {
  const m = current();
  if (HOSTED && m) navigate(pagePath(m, name, route));
  else {
    setPanelRoute(route ?? null);
    setFramed(framed() === name && !route ? null : name);
  }
}

/** What the frame may do. Not: navigate this tab, open windows, or show dialogs. */
const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-downloads';
/** Browser features handed to it, each on purpose. */
const ALLOW = 'fullscreen; clipboard-write';
/** The colours sent to the page, so it can look like the client. */
const THEME = ['--page', '--surface', '--raised', '--ink', '--ink-2', '--muted', '--line', '--s1', '--good', '--warning', '--sans'];

interface Opened {
  url: string;
  origin: string;
  machine: string;
  remoteTicket?: string;
  viewOnly: boolean | null;
  isCurrent: () => boolean;
}

/** A ticket for `name`'s page on the machine shown now, and the address to frame. */
function useTicket(name: Accessor<string | null>) {
  const [src, setSrc] = createSignal<Opened | null>(null);
  const [error, setError] = createSignal('');
  const [revision, setRevision] = createSignal(0);
  const renew = () => setRevision(n => n + 1);
  let failures = 0;
  let previous = '';
  let wasLive = false;
  // Only a change of page or machine opens it again, not a change in what is
  // kept about the machine (its providers, say).
  const target = createMemo(() => {
    const p = name(), m = machine();
    return p && m ? { p, ...m } : null;
  }, { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) });
  // Start fetching the ticket right away without waiting for the screen socket.
  // If the socket later reconnects after dropping (e.g. a pre-0.4.0 host lost
  // in-memory tickets on restart, or the first fetch failed while starting),
  // request a fresh ticket automatically.
  createEffect(live, connected => {
    if (!connected) return;
    if (untrack(target) && (wasLive || !untrack(src))) renew();
    if (untrack(target)) wasLive = true;
  });
  createEffect(() => ({ t: target(), revision: revision() }), ({ t }) => {
    if (!t) { setSrc(null); setError(''); previous = ''; wasLive = false; return; }
    setError('');
    const { p, ...m } = t;
    const identity = `${m.base}/${p}`;
    if (identity !== previous) { previous = identity; failures = 0; wasLive = untrack(live); setSrc(null); }
    const ctl = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    fetch(`${m.base}/api/frame/${encodeURIComponent(p)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctl.signal,
      body: JSON.stringify({ token: m.token }), cache: 'no-store',
    })
      .then(r => r.ok ? r.json() : r.json().then(b => Promise.reject(Object.assign(new Error(b.error || `HTTP ${r.status}`), { retryable: r.status === 404 || r.status >= 500 }))))
      .then(({ ticket, path, viewOnly, remote }) => {
        if (ctl.signal.aborted) return;
        failures = 0;
        setSrc({
          url: `${m.base}${path}#ticket=${ticket}`, origin: new URL(m.base).origin, machine: m.name,
          remoteTicket: HOSTED && remote === true && isProvider(p) && p !== PLUGINS ? ticket : undefined,
          viewOnly: typeof viewOnly === 'boolean' ? viewOnly : null,
          isCurrent: () => !ctl.signal.aborted && target() === t,
        });
      })
      .catch(e => {
        if (ctl.signal.aborted) return;
        setError(e.message === 'no page' ? `${m.name} has no page called ${p}.` : `Cannot open its page: ${e.message}`);
        // A host can accept connections before its provider has announced
        // its page. Bound retries; an uninstalled page must not poll forever.
        if (e.retryable !== false && ++failures <= 10) retry = setTimeout(renew, 1000);
      });
    return () => { ctl.abort(); clearTimeout(retry); };
  });
  return { src, error, renew };
}

function PageFrame(props: { name: string; src: Opened; renew: () => void; route?: string | null }) {
  let frame!: HTMLIFrameElement;
  const [ready, setReady] = createSignal(false);
  const post = (message: object) => {
    if (frame.isConnected && props.src.isCurrent()) frame.contentWindow?.postMessage(message, props.src.origin);
  };
  // Keep operation discovery and the picker off the screen and app startup
  // paths. A selection belongs to this frame document, even across a reload.
  let session: Promise<ReturnType<typeof machineSession>> | undefined;
  function discardSelection(notify = false) {
    void session?.then(s => s.close(notify), () => {});
    session = undefined;
  }
  const activePage = () => !document.hidden && frame.isConnected && props.src.isCurrent() && shownPage() === props.name;
  async function machineRequest(data: Record<string, unknown>) {
    const source = current(), ticket = props.src.remoteTicket;
    if (!HOSTED || !source || !ticket || !ready()) return;
    if (!activePage()) {
      post({ t: 'peek-machine-result', ref: data.ref, error: 'Return to the app before choosing a machine.' });
      return;
    }
    const activated = navigator.userActivation?.isActive === true;
    if (!session && data.t === 'peek-cancel-machine') return;
    const currentSession = session ??= Promise.all([import('../machine-operations'), import('./MachinePicker')])
      .then(([{ machineSession }, { machinePicker }]) => machineSession({
        provider: props.name, ticket, source, machines, active: activePage, post,
      }, machinePicker));
    try {
      const operations = await currentSession;
      if (currentSession === session && activePage()) await operations.receive(data, activated);
    } catch {
      if (currentSession !== session) return;
      discardSelection();
      post({ t: 'peek-machine-result', ref: data.ref, error: 'Could not open the machine picker.' });
    }
  }
  const context = () => ({
    t: 'peek-context', version: 1, route: props.route ?? null, visible: !tabHidden(), viewOnly: props.src.viewOnly,
  });
  createEffect(() => ready() && props.name !== PLUGINS && context(), value => {
    if (value) post(value);
  });
  createEffect(() => ready() && props.name === PLUGINS && props.route, name => {
    if (isProvider(name)) post({ t: 'focus-plugin', name });
  });

  function navigateFromPage(data: unknown) {
    if (tabHidden() || props.name === PLUGINS || !isProvider(props.name)) return;
    const request = pageNavigation(data);
    if (!request) return;
    const m = current();
    if (request.to === 'route') {
      if (HOSTED && m) navigate(pagePath(m, props.name, request.route), request.replace);
      else setPanelRoute(request.route);
    } else {
      // Leaving an app requires a user interaction in the visible tab.
      if (!navigator.userActivation?.isActive) return;
      if (request.to === 'settings') openPage(PLUGINS, props.name);
      else if (HOSTED && m) navigate(screenPath(m));
      else setFramed(null);
    }
  }

  // A page may say the machine's providers changed (the plugins page, after
  // an install): look at them again, now and once its providers have started.
  const onMessage = (e: MessageEvent) => {
    if (!frame.isConnected || !props.src.isCurrent() || e.source !== frame.contentWindow || e.origin !== props.src.origin) return;
    if (e.data?.t === 'peek-hello') {
      discardSelection();
      post({
        t: 'peek-capabilities', version: 1, client: HOSTED ? 'hosted' : 'direct',
        features: ['theme', 'renew-ticket', 'changed', 'context', 'route', 'screen', 'settings',
          ...(props.src.remoteTicket ? ['machine-operations', 'machine-files'] : [])],
      });
      if (ready()) post(context());
      else setReady(true);
      return;
    }
    if (e.data?.t === 'peek-pick-machine' || e.data?.t === 'peek-invoke-machine' || e.data?.t === 'peek-cancel-machine') {
      void machineRequest(e.data);
      return;
    }
    if (e.data?.t === 'peek-navigate') {
      navigateFromPage(e.data);
      return;
    }
    // A page can request a fresh ticket, never obtain the machine's token.
    if (e.data?.t === 'renew-ticket') { props.renew(); return; }
    if (e.data?.t !== 'changed') return;
    const id = current()?.id;
    for (const wait of [0, 1500]) setTimeout(() => {
      // The machine as it is kept now, not as it was a moment ago.
      if (!HOSTED) { void refreshOwn(); return; }
      const m = current();
      if (m && m.id === id) about(m.host).then(a => {
        const now = current();
        if (now && a.id === now.id && now.token === m.token) learn(now, a, props.name === PLUGINS ? 'always' : 'changed');
      }, () => {});
    }, wait);
  };
  onSettled(() => {
    const hide = () => { if (document.hidden) discardSelection(true); };
    addEventListener('message', onMessage);
    document.addEventListener('visibilitychange', hide);
    return () => {
      removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', hide);
      discardSelection();
    };
  });
  function onFrameLoad() {
    discardSelection();
    const css = getComputedStyle(document.documentElement);
    const vars = Object.fromEntries(THEME.map(k => [k, css.getPropertyValue(k).trim()]));
    // Only to the machine's origin: if the frame went elsewhere, it gets nothing.
    post({ t: 'theme', vars });
    if (props.name === PLUGINS) setReady(true);
    if (props.name === PLUGINS && HOSTED) {
      const m = current();
      if (m?.plugins) {
        post({
          t: 'preview',
          machine: m.name,
          items: m.plugins.items,
          view_only: m.plugins.viewOnly,
          remote_install: m.plugins.remoteInstall,
        });
      }
    }
  }
  return <iframe ref={frame} src={props.src.url} sandbox={SANDBOX} allow={ALLOW}
    referrerpolicy="no-referrer" title={`${props.name} from ${props.src.machine}`} onLoad={onFrameLoad} />;
}

/** The panel over the screen. */
export function Frame() {
  const { src, error, renew } = useTicket(framed);
  return (
    <Show when={framed()}>
      <div id="frame" class="panel" role="dialog" aria-label={`${framed()}, a provider's page`}>
        <div id="frame-head">
          <span id="frame-title">{framed()}</span>
          <span id="frame-from">{src() ? `a page from ${src()!.machine}` : 'opening…'}</span>
          <button class="tb icon" title="Close" onClick={() => setFramed(null)}><Icon name="x" /></button>
        </div>
        <Show when={src()} keyed fallback={<div id="frame-wait">{error() || 'Opening…'}</div>}>
          {opened => <PageFrame name={framed()!} route={panelRoute()} src={opened} renew={renew} />}
        </Show>
      </div>
    </Show>
  );
}

/** A provider's page in place of the screen, with a tab for each and one back to the screen. */
export function ProviderPage() {
  const name = () => HOSTED ? shownPage() : null;
  const pinned = () => favorite() === [current()?.id, name(), shownRoute()].filter(Boolean).join('/');
  const { src, error, renew } = useTicket(name);
  // The machine stops sending the screen while it is not shown.
  createEffect(onPage, () => { send({ t: 'vis', v: untrack(active) }); });
  return (
    <Show when={name() && current()}>
      <div id="ppage">
        <div id="ppage-head">
          <button class="tb" title="All machines" onClick={home}><Icon name="back" /><span>{current()!.name}</span></button>
          <div id="ppage-tabs" role="tablist">
            <button class="ptab" role="tab" onClick={() => navigate(screenPath(current()!))}><Icon name="monitor" />Screen</button>
            {/* Keep the selected tab while the machine is still announcing its pages. */}
            <For each={appPages().includes(name()!) ? appPages() : [...appPages(), name()!]}>{p =>
              <button class="ptab" role="tab" aria-selected={p === name() ? 'true' : 'false'} onClick={() => navigate(pagePath(current()!, p))}>{p}</button>
            }</For>
          </div>
          <Show when={name() !== PLUGINS && src()}>
            <button class={['tb icon dfav', { on: pinned() }]} aria-pressed={pinned() ? 'true' : 'false'}
              title={pinned() ? 'Remove favorite' : 'Open this app with the Favorite shortcut'}
              onClick={() => setFavorite(pinned() ? null : current()!.id, name()!, shownRoute())}>
              <Icon name="star" />
            </button>
          </Show>
          <span id="ppage-from">{src() ? `drawn by ${name()} on ${src()!.machine}` : ''}</span>
        </div>
        <Show when={src()} keyed fallback={<div id="frame-wait">
          <div>{error() || 'Opening…'}
            <Show when={error()}>
              <p><button class="btn small" onClick={renew}>Retry</button>{' '}
                <Show when={name() !== PLUGINS && hasPlugins()}>
                  <button class="btn small alt" onClick={() => openPage(PLUGINS)}>Manage</button>
                </Show>
              </p>
            </Show>
          </div>
        </div>}>
          {opened => <PageFrame name={name()!} route={shownRoute()} src={opened} renew={renew} />}
        </Show>
      </div>
    </Show>
  );
}

/** A provider's page filling the box it is put in, without taking over the
 *  screen behind it: the plugins page inside Settings. */
export function EmbeddedPage(props: { name: string }) {
  const { src, error, renew } = useTicket(() => props.name);
  return (
    <Show when={src()} keyed fallback={<div class="sp-wait">{error() || 'Opening…'}</div>}>
      {opened => <PageFrame name={props.name} src={{ ...opened, url: `${opened.url}&embed=1` }} renew={renew} />}
    </Show>
  );
}
