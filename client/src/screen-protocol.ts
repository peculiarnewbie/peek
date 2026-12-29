// Data shared with the Android build. Keep independent of the UI and browser APIs.
export const PROTOCOL = 4;
export const CLOSE_BAD_ORIGIN = 4401;
export const CLOSE_BAD_TOKEN = 4403;
export const CLOSE_OUTDATED = 4426;
export const FMT_JPEG = 0;
export const FMT_WEBP = 1;
export const FMT_JPEG_STRIPPED = 2;
export const FMT_PALETTE = 3;
export const FMT_VIDEO = 4;
export const FLAG_COPY = 16;
export const FLAG_CACHE = 32;

export const STREAM_PRESETS = [
  { name: 'Saver', values: { quality: 'low', scale: 'auto', soft: true, fps: 30 } },
  { name: 'Balanced', values: { quality: 'med', scale: 'auto', soft: false, fps: 60 } },
  { name: 'Crisp', values: { quality: 'high', scale: 1, soft: false, fps: 60 } },
] as const;
