/** Settings and UI state that survive a reload, per browser. */
export const store = {
  get: (key: string): string | null => {
    try { return localStorage.getItem('peek-' + key); } catch { return null; }
  },
  set: (key: string, value: string | number | boolean): void => {
    try { localStorage.setItem('peek-' + key, String(value)); } catch { /* storage blocked or full */ }
  },
};

export const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1);

export const perSec = (kb: number) =>
  kb >= 1024 ? (kb / 1024).toFixed(1) + ' MB/s' : kb.toFixed(kb < 10 ? 1 : 0) + ' KB/s';

export const bytes = (b: number) =>
  b >= 1 << 30 ? (b / (1 << 30)).toFixed(2) + ' GB'
  : b >= 1 << 20 ? (b / (1 << 20)).toFixed(1) + ' MB'
  : (b / 1024).toFixed(b < 10240 ? 1 : 0) + ' KB';

export const ms = (v: number | null) => v == null ? '–' : (v < 10 ? v.toFixed(1) : v.toFixed(0)) + ' ms';

export const duration = (t: number) => {
  const s = Math.floor(t / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
};

/** What the Android app (android/solid) offers in place of the browser's own. */
interface NativeHost { peekConfirm?: (message: string) => Promise<boolean>; peekSave?: (name: string, file: Blob) => Promise<void> }
const native = (): NativeHost => (typeof window === 'undefined' ? {} : window as NativeHost);
/** This is the Android app, not a browser. */
export const NATIVE = !!native().peekConfirm;

/** Save a file the way downloads are. */
export async function saveFile(name: string, file: Blob) {
  const custom = native().peekSave;
  if (custom) return custom(name, file);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

/** Confirm an action: synchronous `confirm()` on the web, overridable by native hosts. */
export function askConfirm(message: string): Promise<boolean> {
  const custom = native().peekConfirm;
  return custom ? custom(message) : Promise.resolve(confirm(message));
}
