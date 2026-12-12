// Pins belong to this browser, one per machine and provider.
import { For, Show } from 'solid-js';
import { machines, type Machine } from '../hosted';
import { isToolbarPinned, loadToolbar, setToolbarPinned, toolbarProviders, toolbarView } from '../toolbar';
import { Group, ON_OFF, Row, scope, Segmented } from './SettingsRow';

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
      <Group title="Toolbar shortcuts" note="off by default, per machine" />
      <p class="srow-desc toolbar-settings-intro">
        Pin an action to the desktop toolbar in this browser. Only pin actions from providers you trust.
      </p>
      <For each={targets()} fallback={<p class="vtext quiet">Pair a machine to manage its shortcuts.</p>}>
        {machine => <ToolbarMachine machine={machine} />}
      </For>
    </>
  );
}
