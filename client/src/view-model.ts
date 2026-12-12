import { isRoute } from './app-navigation';

/** A line of text: plain, quieter (`hint`), or something that went wrong. */
export interface TextItem { kind: 'text'; text: string; tone?: 'hint' | 'error'; busy?: boolean; about?: string }
/** A button. Pressed, its `do` goes back to the provider that sent it. */
export interface ButtonItem {
  kind: 'button';
  label: string;
  /** Said beside it, quietly. */
  note?: string;
  style?: 'primary';
  disabled?: string;
  /** Asked before anything happens. */
  confirm?: string;
  do: unknown;
  /** Asked of the same provider on another machine first; if that one
   *  refuses, `do` is not sent. (Provisional.) */
  first?: { peer: string; do: unknown };
  about?: string;
}
/** Navigation is always relative to this provider on this machine. */
export interface OpenItem { kind: 'open'; label: string; route?: string; about?: never }
/** Large figures, each with a label: "12 %". */
export interface TilesItem { kind: 'tiles'; tiles: { label: string; value: string }[]; about?: string }
/** Bars from 0 to 1, each with a label and what it stands for. */
export interface MetersItem { kind: 'meters'; meters: { label: string; fraction: number; text: string }[]; about?: string }
export type Item = TextItem | ButtonItem | OpenItem | TilesItem | MetersItem;

export interface View { title?: string; aside?: string; items: Item[] }

/** Anything may come from a provider: keep what can be drawn. */
export function clean(view: unknown): View {
  const v = (view ?? {}) as Partial<View>;
  const items = (Array.isArray(v.items) ? v.items : []).filter((i): i is Item =>
    !!i && typeof i === 'object' && (
      (i.kind === 'text' && typeof i.text === 'string') ||
      (i.kind === 'button' && typeof i.label === 'string') ||
      (i.kind === 'open' && typeof i.label === 'string' && i.label.trim().length > 0 && i.label.length <= 80 &&
        (i.route === undefined || isRoute(i.route)) && Object.keys(i).every(k => k === 'kind' || k === 'label' || k === 'route')) ||
      (i.kind === 'tiles' && Array.isArray(i.tiles) && i.tiles.every((tile: TilesItem['tiles'][number]) =>
        tile && typeof tile.label === 'string' && (typeof tile.value === 'string' || typeof tile.value === 'number'))) ||
      (i.kind === 'meters' && Array.isArray(i.meters) && i.meters.every((meter: MetersItem['meters'][number]) =>
        meter && typeof meter.label === 'string' && Number.isFinite(meter.fraction) && typeof meter.text === 'string'))));
  return {
    title: typeof v.title === 'string' ? v.title : undefined,
    aside: typeof v.aside === 'string' ? v.aside : undefined,
    items,
  };
}
