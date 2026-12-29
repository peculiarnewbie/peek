import type { CacheOp } from './codecs';

// Only the worker has SyncAccessHandle in its global scope.
interface SyncFile {
  getSize(): number;
  read(bytes: ArrayBufferView, options: { at: number }): number;
  write(bytes: ArrayBufferView, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

export type CacheRequest =
  | { op: 'open'; machine: string; epoch: string }
  | { op: 'save'; ops: CacheOp[]; cols: number; x: number; y: number; bitmap: ImageBitmap }
  | { op: 'recall'; ops: CacheOp[]; cols: number; x: number; y: number; w: number; h: number }
  | { op: 'close' };

export interface CacheReply {
  op: CacheRequest['op'] | 'error' | 'disabled' | 'committed';
  inventory?: Uint8Array<ArrayBuffer>;
  bitmap?: ImageBitmap;
}

interface Scope {
  postMessage(result: CacheReply, transfer?: Transferable[]): void;
  onmessage: (event: MessageEvent<CacheRequest>) => void;
}

// Self-contained so the single-file machine page can make a classic Blob
// worker. Keep every runtime dependency inside this function.
export function tileWorker(scope: Scope) {
  const SLOTS = 8192, SIZE = 64 * 64 * 4;
  // PC01, count, then (hash, slot, RGBA CRC32) in LRU order, then CRC32.
  const MAGIC = 0x50433031, RECORD = 14;
  const entries = new Map<number, { hash: bigint; crc: number }>();
  let pixels: SyncFile, index: SyncFile;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let failed = false;
  const tile = new Uint8ClampedArray(SIZE);
  const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
    for (let n = 0; n < 8; n++) i = i & 1 ? 0xedb88320 ^ (i >>> 1) : i >>> 1;
    return i;
  });
  function crc32(bytes: Uint8Array | Uint8ClampedArray) {
    let c = -1;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return ~c >>> 0;
  }
  function close() {
    clearTimeout(flushTimer);
    for (const file of [pixels, index]) {
      try { file?.close(); } catch { /* already closed */ }
    }
  }
  function fail(corrupt: boolean) {
    if (failed) return;
    failed = true;
    if (corrupt) {
      // Also invalidate locally in case the page goes away before it can
      // remove the entire machine directory. A quota failure can throw here.
      for (const file of [index, pixels]) {
        try { file.truncate(0); file.flush(); } catch { /* best effort */ }
      }
    }
    close();
    scope.postMessage({ op: corrupt ? 'error' : 'disabled' });
  }
  function check(valid: boolean): asserts valid {
    if (!valid) throw new Error('invalid tile cache');
  }
  function restore() {
    const length = index.getSize(), size = pixels.getSize();
    // Pixels are written as they come, the index up to 120 ms later. A page
    // left in between has pixels the index does not name: harmless, as the
    // next saves write over them.
    if (!length) return new Uint8Array(0);
    check(length >= 12 && length <= 12 + RECORD * SLOTS && size <= SIZE * SLOTS);
    const data = new Uint8Array(length), view = new DataView(data.buffer);
    check(index.read(data, { at: 0 }) === length && view.getUint32(0) === MAGIC);
    const count = view.getUint32(4, true);
    check(count > 0 && length === 12 + count * RECORD && size >= count * SIZE &&
      view.getUint32(length - 4, true) === crc32(data.subarray(0, -4)));
    const offer = new Uint8Array(count * 10), seen = new Set<bigint>();
    for (let i = 0, off = 8; i < count; i++, off += RECORD) {
      const hash = view.getBigUint64(off, true), slot = view.getUint16(off + 8, true);
      check(slot < count && !entries.has(slot) && !seen.has(hash));
      seen.add(hash);
      entries.set(slot, { hash, crc: view.getUint32(off + 10, true) });
      offer.set(data.subarray(off, off + 10), i * 10);
    }
    return offer;
  }
  function commit() {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    // A crash can cost the latest cache. An old but intact index still
    // checks each individual slot against its previous checksum.
    pixels.flush();
    const bytes = new Uint8Array(12 + entries.size * RECORD), view = new DataView(bytes.buffer);
    view.setUint32(0, MAGIC);
    view.setUint32(4, entries.size, true);
    let i = 8;
    for (const [slot, { hash, crc }] of entries) {
      view.setBigUint64(i, hash, true);
      view.setUint16(i + 8, slot, true);
      view.setUint32(i + 10, crc, true);
      i += RECORD;
    }
    view.setUint32(i, crc32(bytes.subarray(0, i)), true);
    check(index.write(bytes, { at: 0 }) === bytes.length);
    index.truncate(bytes.length);
    index.flush();
    scope.postMessage({ op: 'committed' });
  }

  async function open(machine: string, epoch: string) {
    const storage = navigator.storage;
    if (!globalThis.isSecureContext || typeof (globalThis as { FileSystemSyncAccessHandle?: unknown }).FileSystemSyncAccessHandle !== 'function' ||
        !storage?.getDirectory || !storage.estimate || typeof OffscreenCanvas !== 'function' ||
        !OffscreenCanvas.prototype.transferToImageBitmap || typeof ImageData !== 'function') {
      return fail(false);
    }
    const estimate = await storage.estimate();
    const available = (estimate.quota ?? 0) - (estimate.usage ?? Infinity);
    if (!(available > 1048576)) return fail(false);
    const parent = await (await storage.getDirectory()).getDirectoryHandle(machine, { create: true });
    const dir = await parent.getDirectoryHandle(epoch, { create: true });
    const file = async (name: string) => {
      const handle = await dir.getFileHandle(name, { create: true }) as FileSystemFileHandle & {
        createSyncAccessHandle(): Promise<SyncFile>;
      };
      return handle.createSyncAccessHandle();
    };
    // Another tab may own a handle. Never wipe on lock or feature failure.
    pixels = await file('pixels');
    index = await file('index');
    for (const f of [pixels, index]) {
      if (!f.read || !f.write || !f.flush || !f.truncate || !f.getSize || !f.close) return fail(false);
    }
    try {
      const inventory = restore();
      if (!(available + pixels.getSize() >= SIZE * SLOTS + 1048576)) return fail(false);
      scope.postMessage({ op: 'open', inventory }, [inventory.buffer]);
    } catch { fail(true); }
  }

  function save(req: Extract<CacheRequest, { op: 'save' }>) {
    const { bitmap, ops, cols, x, y } = req;
    const { width: w, height: h } = bitmap;
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true })!;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const raw = ctx.getImageData(0, 0, w, h).data;
    check(!ctx.isContextLost?.());
    canvas.width = 0;
    for (const { slot, tile: t, hash } of ops) {
      check(slot < SLOTS && slot <= entries.size && hash !== undefined);
      const dx = t % cols * 64 - x, dy = Math.floor(t / cols) * 64 - y;
      const bw = Math.min(64, w - dx), bh = Math.min(64, h - dy);
      if (bw < 64 || bh < 64) tile.fill(0);
      for (let row = 0; row < bh; row++) {
        const at = ((dy + row) * w + dx) * 4;
        tile.set(raw.subarray(at, at + bw * 4), row * 256);
      }
      check(pixels.write(tile, { at: slot * SIZE }) === SIZE);
      entries.delete(slot);
      entries.set(slot, { hash, crc: crc32(tile) });
    }
    // Coalesce across adjacent frames. Hits alone never schedule a flush.
    flushTimer ??= setTimeout(() => {
      try { commit(); } catch { fail(true); }
    }, 120);
    scope.postMessage({ op: 'save' });
  }

  function recall({ ops, cols, x, y, w, h }: Extract<CacheRequest, { op: 'recall' }>) {
    // Transparent gaps preserve the previous canvas between recalled tiles.
    // Publish only after the entire batch has passed validation.
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const image = new ImageData(tile, 64, 64);
    for (const { tile: t, slot } of ops) {
      const entry = entries.get(slot);
      check(!!entry && pixels.read(tile, { at: slot * SIZE }) === SIZE && crc32(tile) === entry.crc);
      entries.delete(slot);
      entries.set(slot, entry);
      ctx.putImageData(image, t % cols * 64 - x, Math.floor(t / cols) * 64 - y);
    }
    check(!ctx.isContextLost?.());
    const bitmap = canvas.transferToImageBitmap();
    scope.postMessage({ op: 'recall', bitmap }, [bitmap]);
  }
  scope.onmessage = ({ data }) => {
    if (failed) return;
    try {
      switch (data.op) {
        case 'open': void open(data.machine, data.epoch).catch(() => fail(false)); break;
        case 'save': save(data); break;
        case 'recall': recall(data); break;
        case 'close':
          if (flushTimer !== undefined) commit();
          close();
          scope.postMessage({ op: 'close' });
      }
    } catch { fail(true); }
  };
}
