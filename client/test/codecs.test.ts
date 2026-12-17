import { describe, expect, test } from 'bun:test';
import {
  drawPaletteBatch,
  isStrippableJpeg,
  JPEG_HDR_LEN,
  parseCacheDelta,
  primeJpegTemplate,
  spliceStrippedJpeg,
  unpackPaletteTile,
  type JpegTemplate,
} from '../src/codecs';

test('a truncated palette batch cannot count as a successful draw', () => {
  let draws = 0;
  const ctx = { putImageData: () => draws++ } as unknown as CanvasRenderingContext2D;
  const draw = (data: number[]) => drawPaletteBatch(ctx, new Uint8Array(data), {} as ImageData,
    new Uint32Array(4096), new Uint32Array(128));
  const tile = [0, 0, 0, 0, 8, 1, 2, 10, 20, 30, 40, 50, 60, 0xff];
  for (let n = 0; n < tile.length; n++) expect(() => draw(tile.slice(0, n))).toThrow();
  expect(draws).toBe(0);
  draw(tile);
  expect(draws).toBe(1);
  expect(() => draw([...tile, 0])).toThrow();
});

function fakeBaselineJpeg(w: number, h: number, scan: number[]): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(JPEG_HDR_LEN + scan.length + 2);
  const u8 = new Uint8Array(buf);
  u8[0] = 0xFF; u8[1] = 0xD8;
  u8[20] = 0xFF; u8[21] = 0xC0;
  u8[25] = (h >> 8) & 0xFF; u8[26] = h & 0xFF;
  u8[27] = (w >> 8) & 0xFF; u8[28] = w & 0xFF;
  u8[39] = 0xFF; u8[40] = 0xDB;
  for (let i = 41; i < 609; i++) u8[i] = (i * 7) & 0xFF;
  u8[609] = 0xFF; u8[610] = 0xDA; u8[611] = 0x00; u8[612] = 0x0C;
  u8.set(scan, JPEG_HDR_LEN);
  u8[u8.byteLength - 2] = 0xFF; u8[u8.byteLength - 1] = 0xD9;
  return u8;
}

describe('JPEG header stripping', () => {
  test('primes template and splices stripped payload bit-for-bit', async () => {
    const tpls = new Map<number, JpegTemplate>();
    const full0 = fakeBaselineJpeg(640, 256, [0x11, 0x22, 0x33, 0x44]);
    const full1 = fakeBaselineJpeg(320, 128, [0xAA, 0xBB, 0xCC, 0xDD, 0xEE]);
    expect(isStrippableJpeg(full0)).toBe(true);
    primeJpegTemplate(tpls, 140, full0);

    const stripped = new Uint8Array(new ArrayBuffer(4 + 5));
    stripped.set(full1.subarray(25, 29), 0);
    stripped.set(full1.subarray(JPEG_HDR_LEN, full1.byteLength - 2), 4);

    const blob = spliceStrippedJpeg(tpls, 140, stripped);
    const rebuilt = new Uint8Array(await blob.arrayBuffer());
    expect(rebuilt).toEqual(full1);
  });
});

describe('palette tile unpacking', () => {
  test('unpacks 1-bit, 2-bit, 4-bit, and 8-bit tiles including bw < 64 stride', () => {
    const rgba = new Uint8Array(64 * 64 * 4);
    const u32 = new Uint32Array(rgba.buffer);
    const pal32 = new Uint32Array(64);

    // 4-bit (12 colors) on a 32x16 (scale=2) tile.
    const bw = 32, bh = 16, n = 12;
    const raw: number[] = [];
    for (let i = 0; i < n; i++) raw.push(i * 20, 255 - i * 15, (i * 37) % 255);
    const indices: number[] = [];
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) indices.push((x + y * 3) % n);
    for (let i = 0; i < indices.length; i += 2) raw.push(indices[i] | (indices[i + 1] << 4));

    const next = unpackPaletteTile(new Uint8Array(raw), 0, bw, bh, n, u32, pal32);
    expect(next).toBe(raw.length);
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        const idx = (x + y * 3) % n;
        const off = (y * 64 + x) * 4;
        expect(rgba[off]).toBe(idx * 20);
        expect(rgba[off + 1]).toBe(255 - idx * 15);
        expect(rgba[off + 2]).toBe((idx * 37) % 255);
        expect(rgba[off + 3]).toBe(255);
      }
    }
  });
});

describe('tile cache wire parsing', () => {
  test('parses reset, halfTile, hits, and puts', () => {
    const buf = new ArrayBuffer(1 + 2 + 4 * 2 + 2 + 4 * 1);
    const dv = new DataView(buf);
    let o = 0;
    dv.setUint8(o, 0b11); o += 1; // reset=true, halfTile=true
    dv.setUint16(o, 2, true); o += 2;
    dv.setUint16(o, 10, true); dv.setUint16(o + 2, 5, true); o += 4;
    dv.setUint16(o, 22, true); dv.setUint16(o + 2, 99, true); o += 4;
    dv.setUint16(o, 1, true); o += 2;
    dv.setUint16(o, 7, true); dv.setUint16(o + 2, 12, true); o += 4;

    const { delta, nextOff } = parseCacheDelta(dv, 0);
    expect(nextOff).toBe(buf.byteLength);
    expect(delta.reset).toBe(true);
    expect(delta.halfTile).toBe(true);
    expect(delta.hits).toEqual([{ tile: 10, slot: 5 }, { tile: 22, slot: 99 }]);
    expect(delta.puts).toEqual([{ tile: 7, slot: 12 }]);
  });
});
