// The parts every settings section is made of: a row (what it is on the left,
// its control on the right), where its value comes from, and which machines
// a change goes to. Settings.tsx puts the sections together.
import { createSignal, For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { shownId } from '../actions';
import { machines } from '../hosted';
import {
  overriddenOn, resetSetting, same, setSetting, sourceOf, valueAt, type Scope, type SettingKey,
  type Settings as SettingValues,
} from '../settings';
import { Icon } from './Icons';

/** Where changes go: all machines (null), or one by id. Only the hosted site
 *  knows of more than one machine. */
export const [scope, setScope] = createSignal<Scope>(null);
export const scopeName = (id: string) => machines().find(m => m.id === id)?.name ?? 'a removed machine';

export function Segmented<T>(props: { options: [T, string][]; selected: (v: T) => boolean; pick: (v: T) => void }) {
  return (
    <div class="seg" role="radiogroup">
      <For each={props.options}>{([value, text]) =>
        <button tabindex={-1} role="radio" aria-checked={props.selected(value) ? 'true' : 'false'}
          onClick={() => props.pick(value)}>{text}</button>
      }</For>
    </div>
  );
}

/** Where a setting's value comes from at the scope shown, and how to put it back. */
function Origin(props: { key: SettingKey; title: string }) {
  const source = () => sourceOf(scope(), props.key);
  const others = () => scope() === null ? overriddenOn(props.key) : [];
  const shownOverrides = () => { const id = shownId(); return id !== null && others().includes(id); };
  return (
    <>
      <Show when={scope() !== null && source() === 'machine'}>
        <span class="origin set">Set for this machine</span>
      </Show>
      <Show when={scope() !== null && source() === 'all'}>
        <span class="origin">From all machines</span>
      </Show>
      <Show when={scope() === null && source() === 'all'}>
        <span class="origin set">Changed</span>
      </Show>
      <Show when={others().length}>
        <button class="origin over" tabindex={-1} title={`Set separately for ${others().map(scopeName).join(', ')}. Click to see.`}
          onClick={() => setScope(shownOverrides() ? shownId() : others()[0])}>
          {shownOverrides() ? `${scopeName(shownId()!)} has its own` : others().length === 1 ? '1 machine has its own' : `${others().length} machines have their own`}
        </button>
      </Show>
      <Show when={source() !== 'default' && (scope() === null || source() === 'machine')}>
        <button class="reset" tabindex={-1}
          title={scope() === null ? 'Reset to default' : 'Use the value for all machines'}
          aria-label={scope() === null ? `Reset ${props.title} to default` : `${props.title}: use the value for all machines`}
          onClick={() => resetSetting(scope(), props.key)}>
          <Icon name="undo" />
        </button>
      </Show>
    </>
  );
}

/** A setting: title, origin and description on the left, its control on the
 *  right (below, when the page is narrow, or `wide` for a control that needs
 *  the whole width, such as a list). `key`: a setting of settings.ts, which
 *  gets the origin markers; without it the row is this browser's own. */
export function Row(props: {
  key?: SettingKey; title: string; desc?: JSX.Element; value?: string; wide?: boolean; children?: JSX.Element;
}) {
  return (
    <div class={['srow', { wide: props.wide }]} data-setting={props.key}>
      <div class="srow-text">
        <div class="srow-head">
          <span class="srow-title">{props.title}</span>
          <Show when={props.key}>{k => <Origin key={k()} title={props.title} />}</Show>
          <Show when={props.value}><span class="val">{props.value}</span></Show>
        </div>
        <Show when={props.desc}><p class="srow-desc">{props.desc}</p></Show>
      </div>
      <Show when={props.children}><div class="srow-ctl">{props.children}</div></Show>
    </div>
  );
}

/** A small heading over a few rows. */
export function Group(props: { title: string; note?: string }) {
  return <h3 class="sgroup">{props.title}<Show when={props.note}><span>{props.note}</span></Show></h3>;
}

/** A setting of settings.ts with a few values side by side. */
export function Choice<K extends SettingKey>(props: {
  key: K; title: string; desc?: JSX.Element; value?: string; options: [SettingValues[K], string][];
}) {
  return (
    <Row key={props.key} title={props.title} desc={props.desc} value={props.value}>
      <Segmented options={props.options} selected={v => same(valueAt(scope(), props.key), v)}
        pick={v => setSetting(scope(), props.key, v)} />
    </Row>
  );
}

export const ON_OFF: [boolean, string][] = [[false, 'Off'], [true, 'On']];
