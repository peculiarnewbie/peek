import { createEffect, createMemo, createSignal, For, Show, onSettled } from 'solid-js';
import { clean, type ButtonItem, type View } from './view-model';
import { pageNavigation } from './app-navigation';
import { Items } from './components/View';

interface ProviderStatus {
  running: boolean;
  ready: boolean;
  starts: number;
  ended: string | null;
  log: string[];
}
interface DevStatus {
  name: string | null;
  revision: number;
  pageRevision: number;
  viewOnly: boolean;
  locked: boolean;
  errors: string[];
  warnings: string[];
  places: string[];
  ticket: string | null;
  stats: unknown;
  status: ProviderStatus;
}

const emptyStatus = (): DevStatus => ({
  name: null, revision: 0, pageRevision: 0, viewOnly: true, locked: false,
  errors: [], warnings: [], places: [], ticket: null, stats: null,
  status: { running: false, ready: false, starts: 0, ended: null, log: [] },
});

function tokenFromHash() {
  const value = new URLSearchParams(location.hash.slice(1)).get('token');
  return value && value.length <= 512 ? value : '';
}

function safeStatus(raw: unknown): DevStatus {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStatus();
  const input = raw as Partial<DevStatus>;
  const status = input.status && typeof input.status === 'object' ? input.status as Partial<ProviderStatus> : {};
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 100) : [];
  return {
    name: typeof input.name === 'string' ? input.name : null,
    revision: Number.isSafeInteger(input.revision) ? input.revision! : 0,
    pageRevision: Number.isSafeInteger(input.pageRevision) ? input.pageRevision! : 0,
    viewOnly: input.viewOnly !== false,
    locked: input.locked === true,
    errors: strings(input.errors), warnings: strings(input.warnings),
    places: strings(input.places), ticket: typeof input.ticket === 'string' ? input.ticket : null,
    stats: input.stats ?? null,
    status: {
      running: status.running === true, ready: status.ready === true,
      starts: Number.isSafeInteger(status.starts) ? status.starts! : 0,
      ended: typeof status.ended === 'string' ? status.ended : null,
      log: strings(status.log),
    },
  };
}

function jsonView(value: unknown): View | null {
  const candidate = value && typeof value === 'object' && !Array.isArray(value) && 'view' in value
    ? (value as { view?: unknown }).view : value;
  if (!candidate || typeof candidate !== 'object') return null;
  const view = clean(candidate);
  return view.items.length || view.title || view.aside ? view : null;
}

function apiHeaders(token: string, revision?: number) {
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (revision !== undefined) headers['X-Peek-Revision'] = String(revision);
  return headers;
}

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
const identity = (s: DevStatus) => [s.name, s.revision, s.status.starts, s.status.ready, ...s.places].join('/');
type Place = 'card' | 'toolbar' | 'page';
const titles = { card: 'Machine card', toolbar: 'Toolbar', page: 'Stats' };

export function PluginDev() {
  const token = tokenFromHash();
  const [data, setData] = createSignal<DevStatus>(emptyStatus());
  const [failure, setFailure] = createSignal('');
  const [notice, setNotice] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [refreshId, refreshViews] = createSignal(0);
  const [route, setRoute] = createSignal<string | null>(null);
  const [reload, reloadPage] = createSignal(0);
  let frame: HTMLIFrameElement | undefined;
  let request = 0;

  async function refresh() {
    const id = ++request;
    try {
      if (!token) throw new Error('Open the full preview URL printed by Peek.');
      const response = await fetch('/api/dev', { headers: apiHeaders(token), cache: 'no-store', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('Open the latest preview URL printed by Peek.');
      const next = safeStatus(await response.json());
      if (id !== request) return;
      if (next.revision !== data().revision) setNotice('');
      if (next.name !== data().name) setRoute(null);
      setFailure('');
      setData(next);
    } catch (error) {
      if (id === request) setFailure(error instanceof TypeError ? 'Cannot reach the preview. Check the terminal.' : reason(error));
    }
  }

  async function ask(current: DevStatus, body: object, signal?: AbortSignal) {
    const response = await fetch('/api/provider/' + encodeURIComponent(current.name!), {
      method: 'POST', headers: apiHeaders(token, current.revision), signal,
      body: JSON.stringify(body),
    });
    const value = await response.json();
    if (!response.ok || value?.t === 'error') throw new Error(value?.why ?? 'Provider refused the request.');
    return value;
  }

  // Only explicit clicks send writes. Lost replies never cause another attempt.
  async function perform(command: 'restart' | 'viewOnly' | ButtonItem) {
    const current = data();
    if (busy() || failure()) return;
    if (typeof command === 'object' && (current.viewOnly || command.first || command.disabled ||
        (command.confirm && !window.confirm(command.confirm)))) return;
    setBusy(true);
    setNotice('');
    try {
      if (typeof command === 'object') {
        await ask(current, { t: 'do', do: command.do });
      } else {
        const response = await fetch('/api/dev', {
          method: 'POST', headers: apiHeaders(token),
          body: JSON.stringify({ revision: current.revision, action: command,
            viewOnly: command === 'viewOnly' ? !current.viewOnly : undefined }),
        });
        if (!response.ok) throw new Error((await response.json()).error ?? 'Could not restart the preview.');
      }
      await refresh();
      refreshViews(n => n + 1);
    } catch (error) {
      if (current.revision === data().revision) setNotice(reason(error));
    } finally {
      setBusy(false);
    }
  }

  const post = (message: object) => {
    if (frame?.isConnected) frame.contentWindow?.postMessage(message, location.origin);
  };
  const context = () => post({ t: 'peek-context', version: 1, visible: !document.hidden,
    route: route(), viewOnly: data().viewOnly });
  const theme = () => {
    const css = getComputedStyle(document.documentElement);
    const keys = ['--page', '--surface', '--raised', '--ink', '--ink-2', '--muted', '--line', '--s1', '--good', '--warning', '--sans'];
    post({ t: 'theme', vars: Object.fromEntries(keys.map(k => [k, css.getPropertyValue(k).trim()])) });
  };
  const openRoute = (next?: string) => {
    setRoute(next ?? null);
    frame?.scrollIntoView({ block: 'nearest' });
  };
  createEffect(route, () => context());
  function onMessage(event: MessageEvent) {
    if (!frame?.isConnected || event.source !== frame.contentWindow || event.origin !== location.origin) return;
    const message = event.data;
    if (message?.t === 'peek-hello') {
      post({ t: 'peek-capabilities', version: 1, client: 'direct', features: ['theme', 'context', 'route', 'changed', 'renew-ticket'] });
      context();
      theme();
    } else if (message?.t === 'changed') refreshViews(n => n + 1);
    else if (message?.t === 'renew-ticket') void refresh().then(() => reloadPage(n => n + 1));
    else {
      const nav = pageNavigation(message);
      if (nav?.to === 'route') setRoute(nav.route);
    }
  }

  onSettled(() => {
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const poll = async () => {
      if (!document.hidden) await refresh();
      if (!stopped && token) timer = setTimeout(poll, 500);
    };
    void poll();
    addEventListener('message', onMessage);
    document.addEventListener('visibilitychange', context);
    return () => {
      stopped = true;
      clearTimeout(timer);
      removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', context);
    };
  });

  function Panel(props: { place: Place }) {
    const [view, setView] = createSignal<View | null>(null);
    const [error, setError] = createSignal('');
    const announced = () => data().places.includes(props.place);
    // One request per place at a time. Discard stale replies on every restart.
    createEffect(() => identity(data()) + '/' + refreshId(), () => {
      const current = data();
      setError('');
      setView(null);
      if (props.place === 'page' || !announced() || !current.status.ready) return;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout>;
      async function read() {
        try {
          if (document.hidden) return;
          const reply = await ask(current, { t: 'view', place: props.place }, controller.signal);
          if (controller.signal.aborted) return;
          setView(jsonView(reply));
          setError('');
        } catch (error) {
          if (!controller.signal.aborted) setError(reason(error));
        } finally {
          if (!controller.signal.aborted) timer = setTimeout(read, 3000);
        }
      }
      void read();
      return () => { controller.abort(); clearTimeout(timer); };
    });
    const shown = createMemo(() => props.place === 'page' ? jsonView(data().stats) : view());
    const problem = () => {
      const stats = data().stats as { t?: string; why?: unknown } | null;
      return props.place === 'page' && stats?.t === 'error' ? String(stats.why) : error();
    };
    const items = createMemo(() => (shown()?.items ?? []).map(item => {
      if (item.kind !== 'button') return item;
      const disabled = item.disabled || (item.first || item.about ? 'Needs another machine' : data().viewOnly ? 'View only' : undefined);
      return disabled ? { ...item, disabled } : item;
    }));
    return <section class="dev-box" data-place={props.place}>
      <h2>{titles[props.place]}</h2>
      <Show when={problem()}><p class="dev-error">{problem()}</p></Show>
      <Show when={shown()} fallback={<p class="dev-muted">{announced() ? 'Waiting for a view…' : 'Not announced'}</p>}>
        <Show when={shown()?.title}><strong>{shown()?.title}</strong></Show>
        <Items items={items()} disabled={busy() || !!failure() || !!problem()} onPress={item => void perform(item)}
          onOpen={data().ticket ? openRoute : undefined} />
        <Show when={shown()?.aside}><small>{shown()?.aside}</small></Show>
      </Show>
    </section>;
  }

  const page = createMemo(() => {
    const { name, ticket, pageRevision } = data();
    return name && ticket ? `/p/` + name + '/?preview=' + pageRevision + '-' + reload() + '#ticket=' + ticket : '';
  });
  const statusLabel = () => failure() ? 'Offline' : data().errors.length ? 'Check diagnostics'
    : data().status.ready ? 'Ready' : data().status.running ? 'Waiting for ABOUT' : data().status.ended ?? 'Starting…';
  return <main class="dev-shell">
    <header class="dev-header">
      <div>
        <div class="dev-label">peek <span>/</span> plugin dev</div>
        <h1>{data().name || 'Plugin preview'}</h1>
      </div>
      <div class="dev-actions">
        <span class={['dev-status', { ready: data().status.ready && !failure() && !data().errors.length }]}>{statusLabel()}</span>
        <label title="Changing mode restarts the provider">
          <input type="checkbox" checked={data().viewOnly} disabled={data().locked || busy() || !!failure()}
            onChange={() => void perform('viewOnly')} /> View only{data().locked ? ' (locked)' : ''}
        </label>
        <button class="btn alt" disabled={busy() || !!failure() || !data().revision} onClick={() => void perform('restart')}>Restart</button>
      </div>
    </header>
    <Show when={failure() || notice()}><div role="alert" class="dev-box dev-error">{failure() || notice()}</div></Show>
    <Show when={data().errors.length || data().warnings.length}>
      <section class="dev-box" role="status"><h2>Diagnostics</h2>
        <For each={data().errors}>{msg => <p class="dev-error">{msg}</p>}</For>
        <For each={data().warnings}>{msg => <p class="dev-warn">{msg}</p>}</For>
      </section>
    </Show>
    <div class="dev-places">
      <Panel place="card" />
      <Panel place="page" />
      <Panel place="toolbar" />
    </div>
    <Show when={page()} keyed>{src =>
      <section class="dev-box dev-app">
        <h2>App page <span>{route() ? '/' + route() : ''}</span></h2>
        <iframe ref={frame} src={src} onLoad={theme} title={data().name + ' app preview'}
          sandbox="allow-scripts allow-same-origin allow-forms allow-downloads" allow="fullscreen; clipboard-write" />
      </section>
    }</Show>
    <section class="dev-box dev-log">
      <h2>Provider log <span>Revision {data().revision} · {data().status.starts} {data().status.starts === 1 ? 'start' : 'starts'}</span></h2>
      <pre>{data().status.log.join('\n') || 'No output yet.'}</pre>
    </section>
  </main>;
}
