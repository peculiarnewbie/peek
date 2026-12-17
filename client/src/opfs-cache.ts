import type { CacheOp } from './codecs';
import { cacheKey } from './opfs-policy';
import { CLOSE_BAD_TOKEN } from './screen-protocol';
import { tileWorker, type CacheReply, type CacheRequest } from './opfs-worker';

async function fingerprint(value: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}
const directory = async (url: string) => 'peek-tiles-' + await fingerprint(url);

export function enableTiles(url: string) {
  try { localStorage.setItem(cacheKey(url), 'on'); return true; }
  catch { return false; }
}

// Forget every token epoch, including stores from a previous pairing. The
// storage event releases exclusive handles in other tabs. A handle can take
// another task to disappear after terminating its worker.
export async function clearTiles(url: string, notify = true) {
  try { localStorage.removeItem(cacheKey(url)); } catch { /* storage blocked */ }
  for (const cache of sessions) if (cache.url === url) cache.cancel(false, false, notify);
  try {
    if (!navigator.storage?.getDirectory) return;
    const name = await directory(url), root = await navigator.storage.getDirectory();
    for (const delay of [0, 30, 150, 500, 1500]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try { await root.removeEntry(name, { recursive: true }); return; }
      catch (err) { if ((err as Error).name === 'NotFoundError') return; }
    }
  } catch { /* unavailable, e.g. private browsing */ }
}

/** Authentication can fail before hello, including on an unhinted socket. */
export function closeTiles(url: string, code: number, cache?: PersistentTiles) {
  cache?.dispose();
  if (code === CLOSE_BAD_TOKEN) return clearTiles(url);
}

function worker() {
  const src = new Blob(['(', tileWorker.toString(), ')(self)'], { type: 'text/javascript' });
  const url = URL.createObjectURL(src);
  try { return new Worker(url); }
  finally { URL.revokeObjectURL(url); }
}

function bounds(ops: CacheOp[], W: number, H: number) {
  const cols = Math.ceil(W / 64);
  let x = W, y = H, right = 0, bottom = 0;
  for (const { tile, slot } of ops) {
    const dx = tile % cols * 64, dy = Math.floor(tile / cols) * 64;
    if (dy >= H || slot >= 8192) throw new Error('invalid persistent tile');
    x = Math.min(x, dx);
    y = Math.min(y, dy);
    right = Math.max(right, dx + 64);
    bottom = Math.max(bottom, dy + 64);
  }
  return { cols, x, y, w: Math.min(right, W) - x, h: Math.min(bottom, H) - y };
}

interface Hooks {
  inventory: (data: Uint8Array) => void;
  resume: () => void;
  recover: (degrade?: boolean) => void;
}

const sessions = new Set<PersistentTiles>();

/** Owned by one socket. Only a returning, hinted connection defers the
 * initial visibility message. It opens concurrently with the WebSocket. */
export class PersistentTiles {
  private worker?: Worker;
  private offer?: Uint8Array;
  private supported = false;
  private active = false;
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: { resolve: (bm: ImageBitmap) => void; reject: (err: Error) => void };
  private posted = Promise.resolve();
  private outstanding = 0;
  waiting: boolean;

  constructor(readonly url: string, private token: string, warm: boolean, private hooks: Hooks) {
    this.waiting = warm;
    sessions.add(this);
    addEventListener('storage', this.storage);
    if (warm) this.open();
  }

  private storage = (event: StorageEvent) => {
    // This tab may have been frozen through all of the deleting tab's
    // retries. Release our lock and finish its wipe when we wake up.
    if ((event.key === null || event.key === cacheKey(this.url)) && !event.newValue) this.cancel(true);
  };

  private open() {
    // Includes script startup, fingerprinting, OPFS locks and index I/O.
    this.timer = setTimeout(() => this.cancel(), this.waiting ? 100 : 3000);
    try {
      const w = this.worker = worker();
      w.onerror = e => { e.preventDefault(); this.cancel(this.active); };
      w.onmessageerror = () => this.cancel(this.active);
      w.onmessage = ({ data }: MessageEvent<CacheReply>) => {
        if (this.stopped) { data.bitmap?.close(); return; }
        switch (data.op) {
          case 'open':
            this.offer = data.inventory;
            clearTimeout(this.timer);
            this.negotiate();
            break;
          case 'committed':
            try { if (localStorage.getItem(cacheKey(this.url)) === 'on') localStorage.setItem(cacheKey(this.url), 'warm'); }
            catch { /* disk remains valid if only the hint cannot be written */ }
            break;
          case 'save': this.outstanding--; break;
          case 'recall':
            clearTimeout(this.timer);
            this.pending?.resolve(data.bitmap!);
            this.pending = undefined;
            break;
          case 'disabled': this.cancel(); break;
          case 'error': this.cancel(true); break;
          case 'close': this.stop(); break;
        }
      };
      void Promise.all([directory(this.url), fingerprint(this.token)]).then(([machine, epoch]) => {
        this.post({ op: 'open', machine, epoch });
      }).catch(() => this.cancel());
    } catch { this.cancel(); }
  }

  hello(version?: number) {
    if (this.stopped || this.supported) return;
    if (version !== 1) { this.cancel(); return; }
    this.supported = true;
    this.negotiate();
  }

  private negotiate() {
    if (!this.supported || !this.offer || this.active) return;
    this.active = true;
    try { this.hooks.inventory(this.offer); }
    catch { this.cancel(); return; }
    this.offer = undefined;
    this.resume();
  }

  private resume() {
    if (!this.waiting) return;
    this.waiting = false;
    this.hooks.resume();
  }

  private post(req: CacheRequest, transfer?: Transferable[]) {
    if (this.stopped) return;
    this.worker!.postMessage(req, transfer ?? []);
  }

  async recall(ops: CacheOp[], W: number, H: number) {
    if (!this.active) throw new Error('persistent recall before inventory');
    try {
      const area = bounds(ops, W, H);
      const bitmap = await new Promise<ImageBitmap>((resolve, reject) => {
        this.pending = { resolve, reject };
        this.timer = setTimeout(() => this.cancel(true), 3000);
        // Even if snapshot creation is still pending, issue recalls in
        // draw order, after all earlier puts have reached the worker.
        void this.posted.then(() => this.post({ op: 'recall', ops, ...area })).catch(reject);
      });
      return { bitmap, x: area.x, y: area.y };
    } catch (err) { this.cancel(true); throw err; }
  }

  /** Called only after sending the ACK. Snapshot this picture now, before
   * the next draw. Neither snapshot completion nor disk I/O delays the ACK. */
  afterAck(canvas: HTMLCanvasElement, puts?: CacheOp[]) {
    if (this.stopped || !this.supported) return;
    if (!this.worker) this.open();
    if (!puts?.length) return;
    if (!this.active || ++this.outstanding > 8) { this.cancel(true); return; }
    try {
      const { cols, x, y, w, h } = bounds(puts, canvas.width, canvas.height);
      const snapshot = createImageBitmap(canvas, x, y, w, h, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      this.posted = Promise.all([this.posted, snapshot]).then(([, bitmap]) => {
        if (this.stopped) { bitmap.close(); return; }
        this.post({ op: 'save', bitmap, ops: puts, cols, x, y }, [bitmap]);
      }).catch(() => this.cancel(true));
    } catch { this.cancel(true); }
  }

  private stop() {
    this.stopped = true;
    this.active = false;
    sessions.delete(this);
    removeEventListener('storage', this.storage);
    clearTimeout(this.timer);
    this.worker?.terminate();
    this.pending?.reject(new Error('tile recall cancelled'));
    this.pending = undefined;
  }

  cancel(wipe = false, degrade = true, notify = true) {
    if (this.stopped) return;
    const retry = this.active;
    this.stop();
    if (wipe) void clearTiles(this.url, false);
    this.resume();
    if (retry && notify) this.hooks.recover(degrade);
  }

  dispose() {
    if (this.stopped) return;
    if (!this.active || this.pending) { this.stop(); return; }
    this.active = false;
    this.timer = setTimeout(() => this.stop(), 1000);
    void this.posted.then(() => this.post({ op: 'close' })).catch(() => this.stop());
  }
}
