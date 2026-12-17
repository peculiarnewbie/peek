// Machines in settings: on a machine's own page, the peek it runs and
// pairing a device with it; on the hosted site, every paired machine.
import { createSignal, For, Show } from 'solid-js';
import { shownId, showSettings } from '../actions';
import { connect, disconnect, machine } from '../connection';
import { machineUrl } from '../../boot-script';
import { cacheMode, canCache } from '../opfs-policy';
import { clearTiles, enableTiles } from '../opfs-cache';
import {
  current, HOSTED, machines, navigate, openMachine, pagePath, probeAll, reach, type Machine,
} from '../hosted';
import { SCREEN_PLUGIN } from '../plugin-mode';
import { viewOnly } from '../state';
import { checkUpdate, restartHost, upgrade, updating } from '../update';
import { own, setOwn } from '../views';
import { baseFor, FleetUpdates, upgradeMachine } from './Devices';
import { PairDevice } from './PairDevice';
import { ON_OFF, Row, Segmented } from './SettingsRow';

function RememberTiles(props: { url: string; connected: boolean }) {
  const [enabled, setEnabled] = createSignal(cacheMode(props.url) !== 0);
  const change = (on: boolean) => {
    if (on === enabled()) return;
    if (on && !enableTiles(props.url)) return;
    setEnabled(on);
    // Close a live mirror before deleting its slots.
    if (props.connected) disconnect();
    if (!on) void clearTiles(props.url);
    if (props.connected) connect();
  };
  return (
    <Show when={canCache()}>
      <Row title="Remember screen tiles" desc="Experimental. Saves up to 128 MiB of this machine’s screen unencrypted in this browser for faster returns at full resolution. Off clears saved tiles.">
        <Segmented options={ON_OFF} selected={v => enabled() === v} pick={change} />
      </Row>
    </Show>
  );
}

/** A machine's reachability in words, as on its card (Devices.tsx). */
const STATUS = {
  up: 'Online',
  down: 'Offline',
  stopped: 'peek stopped',
  changed: 'Host changed · pair again',
  checking: 'Checking…',
} as const;

/** This machine's own page: its peek version, and pairing. */
function OwnMachine() {
  const base = () => machine()?.base ?? '';
  const [error, setError] = createSignal('');
  const [checked, setChecked] = createSignal<string | null>(null);
  const check = () => {
    const m = machine();
    if (!m) return;
    setError('');
    setChecked(null);
    checkUpdate(m.base, m.token, ({ version, update }) => {
      setOwn(a => ({ ...a, version, update }));
      if (!update) setChecked(m.base);
    }).catch(e => setError(`Could not check for updates: ${e?.message ?? e}`));
  };
  const go = () => {
    const m = machine();
    if (!m) return;
    setError('');
    setChecked(null);
    upgrade(m.base, m.token, () => location.reload())
      .catch(e => setError(`Not updated: ${e?.message ?? e}`));
  };
  const restart = () => {
    const m = machine();
    if (!m) return;
    setError('');
    restartHost(m.base, m.token).catch(e => setError(`Could not restart: ${e?.message ?? e}`));
  };
  return (
    <>
      <Show when={!SCREEN_PLUGIN && own()?.version}>
        <Row title="peek" value={own()!.version!}>
          <Show when={!viewOnly()}>
            <div class="host-actions">
              <button class="btn wide alt" tabindex={-1} disabled={!!updating[base()]}
                onClick={() => own()?.update ? go() : check()}>
                {updating[base()] ?? (own()?.update ? `Update to ${own()!.update}` : 'Check for updates')}
              </button>
              <button class="btn wide alt" tabindex={-1} disabled={!!updating[base()]} onClick={restart}>
                Restart peek
              </button>
            </div>
            <Show when={!updating[base()] && !own()?.update && checked() === base()}>
              <p class="vtext" role="status">Up to date</p>
            </Show>
          </Show>
          <Show when={error()}><p class="vtext wrong" style={{ 'margin-top': '8px' }}>{error()}</p></Show>
        </Row>
      </Show>
      <Show when={!SCREEN_PLUGIN && machine()?.token}>
        <RememberTiles url={machineUrl()} connected />
      </Show>
      <Show when={!SCREEN_PLUGIN && !viewOnly()}>
        <Row title="Pair a device" wide><PairDevice /></Row>
      </Show>
    </>
  );
}

/** One paired machine on the hosted site, with controls for it. */
function HostedMachine(props: { m: Machine }) {
  const [error, setError] = createSignal('');
  const state = () => reach[props.m.id] ?? 'checking';
  const down = () => state() !== 'up' && state() !== 'checking';
  const online = () => state() === 'up';
  const busy = () => updating[baseFor(props.m)];
  const versionLine = () =>
    [props.m.version, props.m.update ? `${props.m.update} available` : null].filter(Boolean).join(' · ');
  const update = () => {
    setError('');
    upgradeMachine(props.m).catch(e => setError(`Not updated: ${e?.message ?? e}`));
  };
  const restart = () => {
    setError('');
    restartHost(baseFor(props.m), props.m.token)
      .catch(e => setError(`Could not restart: ${e?.message ?? e}`));
  };
  const open = () => { showSettings(false); openMachine(props.m); };
  const plugins = () => { showSettings(false); navigate(pagePath(props.m, 'plugins')); };
  /** The machine shown on this page, while it is the one connected. */
  const connectedShown = () =>
    shownId() === props.m.id && machine() !== null && current()?.id === props.m.id;
  return (
    <div class="sm-machine">
      <div class="sm-head">
        <span class={['mdot', { up: state() === 'up', down: down() }]} />
        <span class="sm-name">{props.m.name}</span>
        <span class="sm-host" title={props.m.host}>{props.m.host}</span>
        <span class="sm-status">{STATUS[state()]}</span>
      </div>
      <Show when={versionLine()}>
        {line => <p class="vtext sm-version">{line()}</p>}
      </Show>
      <div class="vrow sm-actions">
        <Show when={online() && props.m.update}>
          <button class="btn small" tabindex={-1} disabled={!!busy()} onClick={update}>Update</button>
        </Show>
        <Show when={online()}>
          <button class="btn small alt" tabindex={-1} disabled={!!busy()} onClick={restart}>Restart</button>
        </Show>
        <button class="btn small alt" tabindex={-1} onClick={open}>Open</button>
        <button class="btn small alt" tabindex={-1} onClick={plugins}>Plugins</button>
      </div>
      <Show when={busy()}>
        {why => <p class="vtext busy" role="status">{why()}</p>}
      </Show>
      <Show when={error()}><p class="vtext wrong">{error()}</p></Show>
      <RememberTiles url={`wss://${props.m.host}/ws`} connected={connectedShown()} />
      <Show when={connectedShown() && !viewOnly()}>
        <Row title="Pair a device" wide><PairDevice /></Row>
      </Show>
    </div>
  );
}

/** Every paired machine on the hosted site, fleet actions first. */
function HostedMachines() {
  probeAll();
  return (
    <Show when={machines().length} fallback={<p class="vtext quiet sm-empty">No machines paired.</p>}>
      <FleetUpdates />
      <For each={machines()}>{m => <HostedMachine m={m} />}</For>
    </Show>
  );
}

export function MachinesSection() {
  return (
    <Show when={HOSTED} fallback={<OwnMachine />}>
      <HostedMachines />
    </Show>
  );
}
