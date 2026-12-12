// The picker lives in the hosted document. The app never receives its list,
// destination labels, host names, pairing tokens, or grant.
import { createSignal, For, Show } from 'solid-js';
import { render, type JSX } from '@solidjs/web';
import type { Picker } from '../machine-operations';
import { Icon } from './Icons';
import './MachinePicker.css';

function modal<T>(signal: AbortSignal, content: (accept: (value: T) => void, cancel: () => void) => JSX.Element) {
  return new Promise<T>((resolve, reject) => {
    signal.throwIfAborted();
    const dialog = document.createElement('dialog');
    dialog.className = 'panel machine-picker';
    dialog.setAttribute('aria-labelledby', 'operation-title');
    document.body.append(dialog);
    const cancel = () => { if (dialog.isConnected) { dispose(); reject(new Error('Request cancelled.')); } };
    const accept = (value: T) => { if (dialog.open) { dispose(); resolve(value); } };
    function dispose() {
      signal.removeEventListener('abort', cancel);
      dialog.close();
      unmount();
      dialog.remove();
    }
    const unmount = render(() => content(accept, cancel), dialog);
    dialog.addEventListener('cancel', cancel);
    signal.addEventListener('abort', cancel);
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>('.operation-cancel')?.focus();
  });
}

export const machinePicker: Picker = {
  choose({ source, provider, operation, signal }, candidates) {
    const reading = operation.effect === 'read';
    return modal(signal, (accept, cancel) => <>
      <div class="op-brand"><Icon name="monitor" /> peek · {provider}</div>
      <h2 id="operation-title">Choose a machine</h2>
      <p><strong>{operation.label}</strong> · Requested by {provider} on <bdi>{source.name}</bdi> ({source.host})</p>
      <p>{reading ? 'Choose where to read once. This app will receive the result.' :
        'Choose where to make the change. You’ll review it before it runs.'}</p>
      <div class="op-list">
        <For each={candidates} fallback={<p>Pair another machine with this app to continue.</p>}>
          {({ machine, check }) => {
            const [choice, setChoice] = createSignal<Awaited<typeof check>>();
            void check.then(value => { if (!signal.aborted) setChoice(value); });
            const available = () => {
              const c = choice();
              return c && 'destination' in c ? c.destination : undefined;
            };
            const status = () => {
              const c = choice();
              return c && 'reason' in c ? c.reason : 'Checking…';
            };
            return (
              <button class="op-choice" disabled={!available()} onClick={() => {
                const target = available();
                if (target) accept(target);
              }}>
                <span><strong><bdi>{machine.name}</bdi></strong><small>{machine.host}</small>
                  <Show when={available()}>{target => <small>{target().operation.label}</small>}</Show>
                </span>
                <span>{available() ? reading ? 'Read once' : 'Choose' : status()}</span>
              </button>
            );
          }}
        </For>
      </div>
      <div class="op-footer">
        <code>{operation.contract} · {operation.name}</code>
        <button class="btn alt operation-cancel" onClick={cancel}>Cancel</button>
      </div>
    </>);
  },

  approve({ source, provider, operation, signal }, { machine }, args, file) {
    const writing = operation.effect === 'write';
    return modal(signal, (accept, cancel) => <>
      <div class="op-brand"><Icon name="shield" /> peek · {provider}</div>
      <h2 id="operation-title">{writing ? 'Allow this change?' : 'Send these arguments?'}</h2>
      <p><strong>{operation.label}</strong> on <strong><bdi>{machine.name}</bdi></strong> ({machine.host})</p>
      <p>Requested by {provider} on <bdi>{source.name}</bdi> ({source.host})</p>
      <code>{operation.contract} · {operation.name}</code>
      <Show when={file}>{f => (
        <p>Send <strong><bdi>{f().name}</bdi></strong> ({f().size.toLocaleString()} bytes) to this machine.</p>
      )}</Show>
      <Show when={args !== null}><pre>{JSON.stringify(args, null, 2)}</pre></Show>
      <p>{writing ? 'This can change the destination. ' : ''}The requesting app will receive the result.</p>
      <div class="op-footer">
        <button class="btn alt operation-cancel" onClick={cancel}>Cancel</button>
        <button class="btn operation-approve" onClick={() => accept()}>Allow once</button>
      </div>
    </>);
  },
};
