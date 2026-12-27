// The same machine and plugin controls on Machines, By plugin, and Grid.
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { showSettings } from '../actions';
import { machines, navigate, pagePath, probeAll, reach, type Machine } from '../hosted';
import {
  ago, canOpen, canRestart, changing, columns, fetchTo, hasPage, health, layout, listFailed, offers, OWN,
  pluginError, pluginState, portable, restart, setLayout, turn, type Column,
} from '../plugins';
import { Icon } from './Icons';
import { tabHidden } from '../state';

const itemOf = (m: Machine, name: string) => m.plugins?.items.find(i => i.name === name);
const busy = (m: Machine, name: string) => !!changing[`${m.id}/${name}`];
const stateOf = (m: Machine) => reach[m.id] ?? 'checking';
const sourceWord = (c: Column) => c.kind === OWN ? 'built in' : c.kind === 'a command' ? 'command'
  : !c.latest?.from ? 'plugin' : c.latest.from.startsWith('https://') ? 'git' : portable(c.latest.from) ? 'npm' : 'folder';

function unavailable(m: Machine) {
  const state = stateOf(m);
  if (state !== 'up') return { down: 'Offline', stopped: 'peek stopped', changed: 'Host changed', checking: 'Checking…' }[state];
  if (pluginState[m.id] === 'denied') return 'Pair again';
  if (listFailed(m)) return 'Plugin list unavailable';
  return m.plugins ? null : 'Checking…';
}

/** Real links so an app can also be bookmarked or opened in another tab. */
export function AppLink(props: { m: Machine; name: string; tag?: boolean }) {
  const manage = () => props.name === 'plugins';
  const title = () => manage() ? `Manage plugins on ${props.m.name}` : `Open ${props.name} on ${props.m.name}`;
  return (
    <a class={['tb plink', { ptag: props.tag, launch: !manage() }]} href={pagePath(props.m, props.name)}
      aria-label={title()} title={title()} onClick={e => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        showSettings(false);
        navigate(pagePath(props.m, props.name));
      }}>
      {manage() ? 'Manage' : props.tag ? props.name : 'Open'}
      <Show when={props.tag && !manage()}><Icon name="out" /></Show>
    </a>
  );
}

export function PluginDetails(props: { m: Machine; c: Column; where: 'card' | 'row' | 'grid' }) {
  const m = () => props.m;
  const name = () => props.c.name;
  const item = () => itemOf(m(), name());
  const state = () => { const i = item(); return i && health(m(), i); };
  const blocked = () => unavailable(m());
  const actions = createMemo(() => offers(m(), props.c));
  const fetchOffer = () => actions().find(o => o.t !== 'toggle');
  const working = () => busy(m(), name());
  const fetchLabel = () => {
    const offer = fetchOffer();
    return working() ? 'Working…' : offer?.t === 'update' ? `Update to ${offer.version}` : 'Install';
  };
  const note = () => {
    const i = item();
    if (blocked()) {
      const list = m().plugins;
      const was = i ? (i.on ? 'On' : 'Off') : 'Not installed';
      return list ? `${was} · last seen ${ago(list.at)}` : '';
    }
    if (i?.missing?.length) return `Needs ${i.missing.join(', ')}`;
    if (state()?.ended) return `Last exit · ${state()!.ended}`;
    if (m().plugins?.viewOnly) return 'View-only';
    if (!i && !m().plugins?.remoteInstall) return 'Install locally';
    return '';
  };
  return (
    <div class={['pruntime', `pruntime-${props.where}`]}>
      <div class="pinfo">
        <Show when={props.where !== 'grid'}><b>{props.where === 'card' ? name() : m().name}</b></Show>
        <span class={{ ready: !blocked() && state()?.label === 'Ready', warn: !blocked() && !!(item()?.missing?.length || state()?.ended) }}
          title={state()?.starts !== undefined ? `Started ${state()!.starts} times` : undefined}>
          {blocked() ?? state()?.label ?? 'Not installed'}
        </span>
        <Show when={item() && item()!.kind !== OWN && item()!.version}>{v => <span>{v()}</span>}</Show>
        <Show when={item()?.linked}><span>Linked</span></Show>
        <Show when={note()}>{n => <small>{n()}</small>}</Show>
      </div>
      <div class="pcontrols">
        <Show when={item()}>{i => <>
          <Show when={canOpen(m(), i())}><AppLink m={m()} name={name()} /></Show>
          <Show when={canRestart(m(), i())}>
            <button class="pbtn" disabled={working()} title={`Restart ${name()} on ${m().name}`}
              onClick={() => void restart(m(), name())}>Restart</button>
          </Show>
          <Show when={actions().some(o => o.t === 'toggle')}>
            <Show when={props.where === 'grid'} fallback={
              <button class="pbtn" disabled={working()} onClick={() => void turn(m(), name(), !i().on)}>
                {i().on ? 'Turn off' : 'Enable'}
              </button>
            }>
              <button class={['psw', { on: i().on, busy: working() }]} role="switch"
                aria-checked={i().on ? 'true' : 'false'} aria-label={`${name()} on ${m().name}`}
                title={`Turn ${i().on ? 'off' : 'on'} ${name()} on ${m().name}`} disabled={working()}
                onClick={() => void turn(m(), name(), !i().on)} />
            </Show>
          </Show>
        </>}</Show>
        <Show when={fetchOffer()}>{f => (
          <button class="pbtn" disabled={working()} title={`From ${f().source}`} onClick={() => {
            const offer = f();
            void fetchTo(m(), offer.source, name(), offer.t === 'update' ? offer.version : undefined);
          }}>{fetchLabel()}</button>
        )}</Show>
        <Show when={props.where !== 'grid' && hasPage(m(), 'plugins')}><AppLink m={m()} name="plugins" /></Show>
      </div>
    </div>
  );
}

function Grid() {
  return (
    <div class="panel pgrid-wrap">
      <table class="pgrid">
        <thead>
          <tr>
            <th>Machine</th>
            <For each={columns()}>{c => {
              const on = () => machines().filter(m => itemOf(m, c.name)?.on).length;
              return <th title={c.description}>{c.name}<small>{sourceWord(c)} · {on()} of {machines().length}</small></th>;
            }}</For>
          </tr>
        </thead>
        <tbody>
          <For each={machines()}>{m => (
            <tr>
              <th scope="row">
                <div class="pmname"><span class={['mdot', { up: stateOf(m) === 'up', down: stateOf(m) !== 'up' }]} />{m.name}</div>
                <Show when={hasPage(m, 'plugins')}><AppLink m={m} name="plugins" /></Show>
              </th>
              <For each={columns()}>{c => <td><PluginDetails m={m} c={c} where="grid" /></td>}</For>
            </tr>
          )}</For>
        </tbody>
      </table>
    </div>
  );
}

function PluginRow(props: { c: Column }) {
  const c = props.c;
  const on = () => machines().filter(m => itemOf(m, c.name)?.on).length;
  return (
    <div class="panel prow">
      <div class="ptop">
        <span class="pic">{c.name[0]?.toUpperCase()}</span>
        <div class="pwhat">
          <b>{c.name}</b><span class="psrc">{sourceWord(c)}{c.latest ? ` · ${c.latest.version}` : ''}</span>
          <Show when={c.description}><p>{c.description}</p></Show>
        </div>
        <span class="pcount">{on() === machines().length ? 'On everywhere' : `On ${on()} of ${machines().length}`}</span>
      </div>
      <For each={machines()}>{m => <PluginDetails m={m} c={c} where="row" />}</For>
    </div>
  );
}

function InstallSource() {
  const targets = createMemo(() => machines().filter(m => !unavailable(m) && m.plugins?.remoteInstall && !m.plugins.viewOnly));
  const [id, setId] = createSignal('');
  const [source, setSource] = createSignal('');
  const target = () => targets().find(m => m.id === id());
  return (
    <Show when={targets().length}>
      <details class="pinstall">
        <summary>Install from source</summary>
        <form onSubmit={e => {
          e.preventDefault();
          const m = target();
          if (m && source().trim() && !busy(m, '')) void fetchTo(m, source().trim());
        }}>
          <select class="sselect" aria-label="Install on machine" value={target()?.id ?? ''} onChange={e => setId(e.currentTarget.value)}>
            <option value="">Choose machine</option>
            <For each={targets()}>{m => <option value={m.id}>{m.name}</option>}</For>
          </select>
          <input class="sinput" aria-label="Plugin source" placeholder="npm package, HTTPS git URL or folder on that machine"
            value={source()} onInput={e => setSource(e.currentTarget.value)} />
          <button class="btn small" type="submit" disabled={!target() || !source().trim() || busy(target()!, '')}>
            {target() && busy(target()!, '') ? 'Inspecting…' : 'Inspect'}
          </button>
        </form>
      </details>
    </Show>
  );
}

export function PluginsOverview(props: { embedded?: boolean }) {
  // The full page already probes while visible. Settings can open from Screen.
  createEffect(() => props.embedded && !tabHidden(), visible => { if (visible) probeAll(true); });
  const refreshing = createMemo(() => machines().some(m => stateOf(m) === 'checking' || pluginState[m.id] === 'loading'));
  return (
    <section class="plugins">
      <div class="phead">
        <p class="hint">Open an app directly. Choose Manage for settings, logs and installation on that machine.</p>
        <div class="phead-right">
          <Show when={columns().length && refreshing()}>
            <span class="vtext quiet busy pbusy" role="status">Refreshing…</span>
          </Show>
          <div class="dtabs pseg" role="group" aria-label="Group plugins">
            <button class="tb" aria-pressed={layout() === 'plugin' ? 'true' : 'false'} onClick={() => setLayout('plugin')}>By plugin</button>
            <button class="tb" aria-pressed={layout() === 'grid' ? 'true' : 'false'} onClick={() => setLayout('grid')}>Grid</button>
          </div>
        </div>
      </div>
      <InstallSource />
      <Show when={pluginError()}><p class="err banner" role="alert">{pluginError()}</p></Show>
      <Show when={columns().length} fallback={
        <For each={machines()}>{m => <p class="hint small pmiss">{m.name} · {unavailable(m) ?? 'No plugins'}</p>}</For>
      }>
        <Show when={layout() === 'grid'} fallback={
          <div class="prows"><For each={columns()}>{c => <PluginRow c={c} />}</For></div>
        }><Grid /></Show>
      </Show>
    </section>
  );
}
