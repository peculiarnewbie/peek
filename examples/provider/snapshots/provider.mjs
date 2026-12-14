import { definePlugin, settings } from './peek.mjs';
import { captureDesktop, jpegBase64 } from './capture.mjs';

const enabled = settings.enabled === true;
const pauseWhenIdle = settings.pause_when_idle === true;
const refreshSeconds = Math.min(60, Math.max(1, Number.parseInt(settings.refresh_seconds, 10) || 30));
let screenActive = false;
let cached, expires;

function forget() {
  clearTimeout(expires);
  cached = undefined;
}

function status(text, tone = 'hint') {
  return { items: [{ kind: 'text', text, tone }] };
}

function card() {
  if (!enabled) return status('Snapshots are off. Enable capture in plugin settings.');
  if (pauseWhenIdle && !screenActive) {
    return { ...status('Paused while nobody is viewing the desktop.'), again: refreshSeconds };
  }

  // The SDK handles requests in order. Share one capture or error across
  // viewers, then discard it even if no further requests arrive.
  if (!cached) {
    try {
      const jpeg = jpegBase64(captureDesktop());
      cached = status('Captured ' + new Date().toLocaleTimeString());
      cached.items.unshift({ kind: 'thumbnail', jpeg, alt: 'Desktop snapshot' });
    } catch (error) {
      cached = status(error instanceof Error ? error.message : 'Desktop capture failed.', 'error');
    }
    expires = setTimeout(forget, refreshSeconds * 1000);
    expires.unref();
  }
  return { ...cached, again: refreshSeconds };
}

await definePlugin({
  card,
  onScreen: pauseWhenIdle ? mode => {
    screenActive = mode === 'active';
    if (!screenActive) forget();
  } : undefined,
});
