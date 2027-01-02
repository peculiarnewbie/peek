// Draws what a provider asked to be shown (views.ts), from stock pieces.
// Nothing here knows what any provider is for.
import { For, Match, Show, Switch } from 'solid-js';
import type { ButtonItem, Item } from '../views';
import { Icon } from './Icons';

/** A value with its unit set smaller, for the stat tiles. */
export function Figure(props: { text: string }) {
  const parts = () => props.text.split(' ');
  return <>{parts()[0]}<small>{parts().slice(1).join(' ')}</small></>;
}

interface ItemActions {
  disabled?: boolean;
  onPress: (item: ButtonItem) => void;
  onOpen?: (route?: string) => void;
  href?: (route?: string) => string;
}

export function ItemView(props: ItemActions & { item: Item }) {
  return (
    <Switch>
      <Match when={props.item.kind === 'text' && props.item}>{i => (
        <p class={['vtext', { quiet: i().tone === 'hint', wrong: i().tone === 'error', busy: !!i().busy }]}>
          {i().text}
        </p>
      )}</Match>
      <Match when={props.item.kind === 'button' && props.item}>{i => (
        <div class="vrow">
          <button class={['btn small', { alt: i().style !== 'primary' }]} tabindex={-1} disabled={props.disabled || !!i().disabled} title={i().disabled}
            onClick={() => props.onPress(i())}>{i().label}</button>
          <Show when={i().note}><span class="vtext quiet">{i().note}</span></Show>
        </div>
      )}</Match>
      <Match when={props.item.kind === 'open' && props.onOpen && props.item}>{i => (
        <div class="vrow">
          <Show when={!props.disabled && props.href} fallback={
            <button class="btn small alt" disabled={props.disabled} onClick={() => props.onOpen?.(i().route)}>{i().label} <Icon name="out" /></button>
          }>
            <a class="btn small alt" href={props.href?.(i().route)} onClick={e => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              props.onOpen?.(i().route);
            }}>{i().label} <Icon name="out" /></a>
          </Show>
        </div>
      )}</Match>
      <Match when={props.item.kind === 'tiles' && props.item}>{i => (
        <div class="tiles">
          <For each={i().tiles}>{t => (
            <div class="tile"><div class="k">{t.label}</div><div class="v"><Figure text={String(t.value)} /></div></div>
          )}</For>
        </div>
      )}</Match>
      <Match when={props.item.kind === 'meters' && props.item}>{i => (
        <div class="meters">
          <For each={i().meters}>{m => <>
            <span>{m.label}</span>
            <div class="meter"><div style={{ width: `${Math.min(Math.max(Number(m.fraction) || 0, 0), 1) * 100}%` }} /></div>
            <span>{m.text}</span>
          </>}</For>
        </div>
      )}</Match>
      <Match when={props.item.kind === 'thumbnail' && props.item}>{i => (
        <figure class="thumbnail">
          <img src={'data:image/jpeg;base64,' + i().jpeg} alt={i().alt} width="320" height="200" loading="lazy" decoding="async" />
        </figure>
      )}</Match>
    </Switch>
  );
}

export function Items(props: ItemActions & { items: Item[] }) {
  return <For each={props.items} keyed={false}>{item => <ItemView item={item()} disabled={props.disabled} onPress={props.onPress} onOpen={props.onOpen} href={props.href} />}</For>;
}
