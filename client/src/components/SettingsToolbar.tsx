// The app icon's shortcuts belong to this browser. Toolbar pins are per machine.
import { createMemo, For, Show } from 'solid-js';
import { favorite, favoritePath, machines, setShortcut, shortcut, shortcutApps, shortcutSlots, type Machine } from '../hosted';
import { isToolbarPinned, loadToolbar, setToolbarPinned, toolbarProviders, toolbarView } from '../toolbar';
import { NATIVE } from '../util';
import { Group, ON_OFF, Row, scope, Segmented } from './SettingsRow';

function AppIcon() {
  const name = (m: Machine) => machines().some(other => other.id !== m.id && other.name === m.name)
    ? `${m.name} (${m.host})` : m.name;
  const options = createMemo(() => machines().flatMap(m => {
    const label = name(m);
    return [
      { key: m.id, label: `${label} · Desktop` },
      ...shortcutApps(m).map(app => ({ key: `${m.id}/${app}`, label: `${label} · ${app}` })),
    ];
  }));
  const favoriteLabel = () => {
    const [id, app, route] = (favorite() ?? '').split('/');
    const m = machines().find(m => m.id === id);
    if (!m || favoritePath() === '/') return favorite() ? 'Unavailable (opens Machines)' : 'Machines';
    return `${name(m)} · ${app ?? 'Desktop'}${route ? '/' + route : ''}`;
  };
  return (
    <div class="app-icon-settings">
      <Group title="App icon" note={NATIVE ? 'this app' : 'this browser'} />
      <p class="srow-desc">Tap the installed app icon for Machines. Long-press it for shortcuts.</p>
      <Row title="Favorite" value={favoriteLabel()} desc="Tap the star on a machine or app page to set or clear it." />
      <For each={shortcutSlots}>{slot => {
        const title = 'Shortcut ' + slot.toUpperCase();
        const key = () => shortcut(slot);
        return (
          <Row wide title={title}>
            <select class="sselect app-shortcut" aria-label={title} onChange={e => setShortcut(slot, e.currentTarget.value)}>
              <option value="" selected={!key()}>Machines</option>
              <Show when={key() && !options().some(o => o.key === key())}>
                <option disabled selected>Unavailable (opens Machines)</option>
              </Show>
              <For each={options()}>{o => <option value={o.key} selected={o.key === key()}>{o.label}</option>}</For>
            </select>
          </Row>
        );
      }}</For>
    </div>
  );
}

function ToolbarMachine(props: { machine: Machine }) {
  const m = props.machine;
  const providers = toolbarProviders(m);
  void loadToolbar(m, providers);
  return (
    <div class="toolbar-settings-machine" data-machine={m.id}>
      <div class="toolbar-settings-head">
        <strong>{m.name}</strong>
        <span>{m.host}</span>
      </div>
      <For each={providers} fallback={<p class="vtext quiet">No providers offer toolbar shortcuts on this machine.</p>}>
        {name => {
          const view = () => toolbarView(m, name);
          const item = () => view()?.item;
          const pinned = () => isToolbarPinned(m.id, name);
          return (
            <div class="toolbar-settings-provider" data-provider={name}>
              <Row wide title={name} value={item()?.label}
                desc={!view() ? 'Loading…' : view()?.error ?? item()?.disabled ?? item()?.note ?? (item() ? undefined : 'No shortcut available.')}>
                <Show when={item() || pinned()}>
                  <Segmented options={ON_OFF} selected={value => pinned() === value}
                    pick={value => setToolbarPinned(m.id, name, value)} />
                </Show>
              </Row>
            </div>
          );
        }}
      </For>
    </div>
  );
}

export function ToolbarSection() {
  const targets = () => scope() === null ? machines() : machines().filter(machine => machine.id === scope());
  return (
    <>
      <AppIcon />
      <Group title="Toolbar shortcuts" note="off by default, per machine" />
      <p class="srow-desc toolbar-settings-intro">
        Pin an action to the desktop toolbar in this {NATIVE ? 'app' : 'browser'}. Only pin actions from providers you trust.
      </p>
      <For each={targets()} fallback={<p class="vtext quiet">Pair a machine to manage its shortcuts.</p>}>
        {machine => <ToolbarMachine machine={machine} />}
      </For>
    </>
  );
}
