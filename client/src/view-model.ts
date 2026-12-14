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
/** A bounded, provider-supplied JPEG for a live card. It is never persisted. */
export interface ThumbnailItem { kind: 'thumbnail'; jpeg: string; alt: string; about?: string }
export type Item = TextItem | ButtonItem | OpenItem | TilesItem | MetersItem | ThumbnailItem;

export interface View { title?: string; aside?: string; items: Item[] }

/** Maximum encoded image size accepted from a provider. */
export const MAX_THUMBNAIL_BASE64 = 48 * 1024;

function jpegSize(jpeg: string): { width: number; height: number } | undefined {
  if (jpeg.length === 0 || jpeg.length > MAX_THUMBNAIL_BASE64 || jpeg.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(jpeg)) return;
  let binary: string;
  try { binary = atob(jpeg); } catch { return; }
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset++] !== 0xff) return;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return;
    const marker = bytes[offset++];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (marker === 0xda) return;
    if (offset + 1 >= bytes.length) return;
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) return;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11 and SOF13..SOF15.
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (length < 7) return;
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      return width > 0 && height > 0 && width <= 320 && height <= 200 ? { width, height } : undefined;
    }
    offset += length;
  }
}

/** Validate a thumbnail without creating a URL, decoding pixels or retaining it. */
export function validThumbnail(item: unknown): item is ThumbnailItem {
  if (!item || typeof item !== 'object') return false;
  const thumbnail = item as Partial<ThumbnailItem>;
  return thumbnail.kind === 'thumbnail' && typeof thumbnail.jpeg === 'string' &&
    typeof thumbnail.alt === 'string' && thumbnail.alt.length <= 160 &&
    jpegSize(thumbnail.jpeg) !== undefined;
}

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
        meter && typeof meter.label === 'string' && Number.isFinite(meter.fraction) && typeof meter.text === 'string')) ||
      validThumbnail(i)));
  return {
    title: typeof v.title === 'string' ? v.title : undefined,
    aside: typeof v.aside === 'string' ? v.aside : undefined,
    items,
  };
}
