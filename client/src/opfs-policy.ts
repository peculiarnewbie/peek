// Also bundled in the speculative head script. No worker code on this path.
// The preference and the existence hint share one storage key. We never
// persist a token in a hint or include it in an OPFS file name.
export const cacheKey = (url: string) => 'peek-pcache:' + url;

export function canCache() {
  try {
    return globalThis.isSecureContext && typeof Worker === 'function' && !!crypto.subtle &&
      typeof navigator.storage?.getDirectory === 'function' && typeof OffscreenCanvas === 'function' &&
      typeof createImageBitmap === 'function';
  } catch { return false; }
}

export function cacheMode(url: string): 0 | 1 | 2 {
  try {
    if (!globalThis.isSecureContext) return 0;
    const value = localStorage.getItem(cacheKey(url));
    if (!value || !canCache()) return 0;
    return value === 'warm' ? 2 : value === 'on' ? 1 : 0;
  } catch { return 0; }
}
