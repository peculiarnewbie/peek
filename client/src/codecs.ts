// Wire codec helpers for peek frames:
// - Self-priming stripped baseline JPEG reassembly (FMT_JPEG_STRIPPED = 2)
// - Bit-packed palette tile unpacking from raw DEFLATE batches (FMT_PALETTE = 3)

export { FMT_JPEG, FMT_WEBP, FMT_JPEG_STRIPPED, FMT_PALETTE, FMT_VIDEO, FLAG_CACHE } from './screen-protocol';

export interface CacheOp {
  tile: number;
  slot: number;
  hash?: bigint;
}

export interface CacheDelta {
  reset: boolean;
  halfTile: boolean;
  persistent: boolean;
  hits: CacheOp[];
  puts: CacheOp[];
}

/** Parse a FLAG_CACHE section from `dv` at `off`, returning `{ delta, nextOff }`. */
export function parseCacheDelta(dv: DataView, off: number): { delta: CacheDelta; nextOff: number } {
  const hdr = dv.getUint8(off);
  off += 1;
  const reset = (hdr & 1) !== 0;
  const halfTile = (hdr & 2) !== 0;
  const persistent = (hdr & 4) !== 0;
  if (persistent && (reset || halfTile)) throw new Error('invalid persistent cache header');
  const hitCount = dv.getUint16(off, true);
  off += 2;
  const hits: CacheOp[] = new Array(hitCount);
  for (let i = 0; i < hitCount; i++, off += 4) {
    hits[i] = { tile: dv.getUint16(off, true), slot: dv.getUint16(off + 2, true) };
  }
  const putCount = dv.getUint16(off, true);
  off += 2;
  if (persistent && putCount > 8192) throw new Error('too many persistent puts');
  const puts: CacheOp[] = new Array(putCount);
  for (let i = 0; i < putCount; i++, off += 4) {
    puts[i] = { tile: dv.getUint16(off, true), slot: dv.getUint16(off + 2, true) };
    if (persistent) {
      puts[i].hash = dv.getBigUint64(off + 4, true);
      off += 8;
    }
  }
  return { delta: { reset, halfTile, persistent, hits, puts }, nextOff: off };
}

/** 1024-slot (32 x 32 tiles = 2048 x 2048 px) OffscreenCanvas tile atlas. */
export class TileAtlas {
  private cv: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;

  /** `onLost`: the atlas lost its pixels (context loss), so later recalls would be wrong. */
  constructor(private readonly onLost?: () => void) {}
  private lost = false;

  /** Throws when the atlas cannot hold or give back what the host thinks it holds. */
  private usable(): OffscreenCanvasRenderingContext2D {
    if (!this.ctx || this.lost || this.ctx.isContextLost?.()) throw new Error('tile atlas unavailable');
    return this.ctx;
  }

  applyHits(dst: CanvasRenderingContext2D, W: number, H: number, halfTile: boolean, hits: CacheOp[]): void {
    if (!hits.length) return;
    this.usable();
    const src = this.cv!;
    const tilePx = halfTile ? 32 : 64;
    const cols = Math.ceil(W / tilePx);
    for (let i = 0; i < hits.length; i++) {
      const { tile, slot } = hits[i];
      const tx = tile % cols;
      const ty = (tile / cols) | 0;
      const dx = tx * tilePx;
      const dy = ty * tilePx;
      const bw = Math.min(tilePx, W - dx);
      const bh = Math.min(tilePx, H - dy);
      if (bw <= 0 || bh <= 0) continue;
      const sx = (slot & 31) * 64;
      const sy = (slot >> 5) * 64;
      dst.drawImage(src, sx, sy, bw, bh, dx, dy, bw, bh);
    }
  }

  applyPuts(src: HTMLCanvasElement, W: number, H: number, halfTile: boolean, puts: CacheOp[]): void {
    if (!puts.length) return;
    if (!this.cv) {
      this.cv = new OffscreenCanvas(2048, 2048);
      this.ctx = this.cv.getContext('2d');
      this.cv.addEventListener('contextlost', () => { this.lost = true; this.onLost?.(); });
    }
    const ctx = this.usable();
    const tilePx = halfTile ? 32 : 64;
    const cols = Math.ceil(W / tilePx);
    for (let i = 0; i < puts.length; i++) {
      const { tile, slot } = puts[i];
      const tx = tile % cols;
      const ty = (tile / cols) | 0;
      const dx = tx * tilePx;
      const dy = ty * tilePx;
      const bw = Math.min(tilePx, W - dx);
      const bh = Math.min(tilePx, H - dy);
      if (bw <= 0 || bh <= 0) continue;
      const sx = (slot & 31) * 64;
      const sy = (slot >> 5) * 64;
      ctx.drawImage(src, dx, dy, bw, bh, sx, sy, bw, bh);
    }
  }

  dispose(): void {
    if (this.cv) {
      this.cv.width = 0;
      this.cv.height = 0;
      this.cv = null;
      this.ctx = null;
    }
  }
}

export const JPEG_HDR_LEN = 623;
const JPEG_DIMS_OFF = 25;
export const JPEG_EOI = new Uint8Array([0xFF, 0xD9]);

export interface JpegTemplate {
  head39: Uint8Array<ArrayBuffer>;
  tail584: Uint8Array<ArrayBuffer>;
}

/** True when `u8` matches the host's fixed 623-byte baseline JPEG header and EOI. */
export function isStrippableJpeg(u8: Uint8Array): boolean {
  return u8.byteLength >= JPEG_HDR_LEN + 2
    && u8[0] === 0xFF && u8[1] === 0xD8
    && u8[20] === 0xFF && u8[21] === 0xC0
    && u8[39] === 0xFF && u8[40] === 0xDB
    && u8[609] === 0xFF && u8[610] === 0xDA
    && u8[611] === 0x00 && u8[612] === 0x0C
    && u8[u8.byteLength - 2] === 0xFF && u8[u8.byteLength - 1] === 0xD9;
}

/** Prime a `(jpegQ, fullChroma)` template from a full baseline JPEG. */
export function primeJpegTemplate(
  templates: Map<number, JpegTemplate>,
  key: number,
  bytes: Uint8Array,
): void {
  if (!templates.has(key) && isStrippableJpeg(bytes)) {
    templates.set(key, {
      head39: new Uint8Array(bytes.subarray(0, 39)),
      tail584: new Uint8Array(bytes.subarray(39, JPEG_HDR_LEN)),
    });
  }
}

/** Splice a stripped JPEG payload (`[H_hi, H_lo, W_hi, W_lo, scan...]`) back into a valid JPEG Blob. */
export function spliceStrippedJpeg(
  templates: Map<number, JpegTemplate>,
  key: number,
  payload: Uint8Array<ArrayBuffer>,
): Blob {
  const tpl = templates.get(key);
  if (!tpl || payload.byteLength < 4) {
    throw new Error(`missing JPEG template ${key}`);
  }
  const head = new Uint8Array(tpl.head39);
  head.set(payload.subarray(0, 4), JPEG_DIMS_OFF);
  return new Blob([head, tpl.tail584, payload.subarray(4), JPEG_EOI], { type: 'image/jpeg' });
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/**
 * Unpack one bit-packed palette tile from `raw` starting at `p` into a 64x64
 * RGBA buffer (`u32`, stride 64 pixels). Returns the next byte offset in `raw`.
 */
export function unpackPaletteTile(
  raw: Uint8Array,
  p: number,
  bw: number,
  bh: number,
  n: number,
  u32: Uint32Array,
  pal32: Uint32Array,
): number {
  if (IS_LITTLE_ENDIAN) {
    for (let i = 0; i < n; i++, p += 3) {
      pal32[i] = 0xFF000000 | (raw[p + 2] << 16) | (raw[p + 1] << 8) | raw[p];
    }
  } else {
    for (let i = 0; i < n; i++, p += 3) {
      pal32[i] = ((raw[p] << 24) | (raw[p + 1] << 16) | (raw[p + 2] << 8) | 0xFF) >>> 0;
    }
  }

  const count = bw * bh;
  if (bw === 64) {
    if (n <= 2) {
      for (let i = 0; i < count; ) {
        const b = raw[p++];
        const lim = Math.min(8, count - i);
        for (let j = 0; j < lim; j++) u32[i++] = pal32[(b >> j) & 1];
      }
    } else if (n <= 4) {
      for (let i = 0; i < count; ) {
        const b = raw[p++];
        const lim = Math.min(4, count - i);
        for (let j = 0; j < lim; j++) u32[i++] = pal32[(b >> (j * 2)) & 3];
      }
    } else if (n <= 16) {
      for (let i = 0; i < count; ) {
        const b = raw[p++];
        u32[i++] = pal32[b & 0x0F];
        if (i < count) u32[i++] = pal32[b >> 4];
      }
    } else {
      for (let i = 0; i < count; i++) u32[i] = pal32[raw[p++]];
    }
    return p;
  }

  // Edge tile or half-scale tile (`bw < 64`): lay rows into the 64-px stride ImageData.
  const pad = 64 - bw;
  let dst = 0;
  let lx = 0;
  const put = (col: number) => {
    u32[dst++] = col;
    if (++lx === bw) {
      lx = 0;
      dst += pad;
    }
  };
  if (n <= 2) {
    for (let i = 0; i < count; ) {
      const b = raw[p++];
      const lim = Math.min(8, count - i);
      for (let j = 0; j < lim; j++, i++) put(pal32[(b >> j) & 1]);
    }
  } else if (n <= 4) {
    for (let i = 0; i < count; ) {
      const b = raw[p++];
      const lim = Math.min(4, count - i);
      for (let j = 0; j < lim; j++, i++) put(pal32[(b >> (j * 2)) & 3]);
    }
  } else if (n <= 16) {
    for (let i = 0; i < count; ) {
      const b = raw[p++];
      put(pal32[b & 0x0F]);
      i++;
      if (i < count) {
        put(pal32[b >> 4]);
        i++;
      }
    }
  } else {
    for (let i = 0; i < count; i++) put(pal32[raw[p++]]);
  }
  return p;
}

/** Paint a decompressed palette batch onto `ctx` using a reusable 64x64 tile buffer. */
export function drawPaletteBatch(
  ctx: CanvasRenderingContext2D,
  raw: Uint8Array,
  tileImg: ImageData,
  tileU32: Uint32Array,
  pal32: Uint32Array,
): void {
  let p = 0;
  const end = raw.byteLength;
  while (p + 7 <= end) {
    const cx = raw[p] | (raw[p + 1] << 8);
    const cy = raw[p + 2] | (raw[p + 3] << 8);
    const bw = raw[p + 4];
    const bh = raw[p + 5];
    const n = raw[p + 6];
    p += 7;
    if (n === 0 || n > 128 || bw === 0 || bw > 64 || bh === 0 || bh > 64 || p + n * 3 > end) {
      throw new Error('invalid palette tile');
    }
    if (n === 1) {
      ctx.fillStyle = `rgb(${raw[p]},${raw[p + 1]},${raw[p + 2]})`;
      ctx.fillRect(cx, cy, bw, bh);
      p += 3;
      continue;
    }
    p = unpackPaletteTile(raw, p, bw, bh, n, tileU32, pal32);
    if (p > end) throw new Error('incomplete palette indices');
    ctx.putImageData(tileImg, cx, cy, 0, 0, bw, bh);
  }
  if (!end || p !== end) throw new Error('incomplete palette batch');
}
