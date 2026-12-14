// Blank a laptop's backlight while using peek, and optionally power off the
// display via Niri when nobody is viewing peek so the GPU/display pipeline can
// sleep. Restores the saved brightness when turned off.
//
// Install:
//   peek plugin add --link examples/provider/screen-blank

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { button, dataDir, definePlugin, log as writeLog, refresh, settings, text, viewOnly } from './peek.mjs';

const stateFile = dataDir ? join(dataDir, 'state.json') : '';
const dpms = settings.dpms !== false;
const device = typeof settings.device === 'string' ? settings.device.trim() : '';
const idle = Number(settings.idle_seconds);
const idleMs = Number.isFinite(idle) && idle >= 0 ? Math.round(idle * 1000) : 5000;
const log = line => writeLog(`screen-blank: ${line}`);

function loadState() {
  if (!stateFile) return { blanked: false, savedBrightness: null };
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    return {
      blanked: !!parsed.blanked,
      savedBrightness: typeof parsed.savedBrightness === 'number' && parsed.savedBrightness > 0
        ? parsed.savedBrightness
        : null,
    };
  } catch {
    return { blanked: false, savedBrightness: null };
  }
}

function saveState() {
  if (!stateFile) return;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(stateFile, JSON.stringify({
      blanked: state.blanked,
      savedBrightness: state.savedBrightness,
    }));
  } catch (e) {
    log(`could not save state: ${e.message}`);
  }
}

function brightnessArgs(...rest) {
  return device
    ? ['-d', device, ...rest]
    : ['-c', 'backlight', ...rest];
}

function readBrightness() {
  try {
    const cur = Number(execFileSync('brightnessctl', brightnessArgs('get'), { encoding: 'utf8', timeout: 3000 }).trim());
    const max = Number(execFileSync('brightnessctl', brightnessArgs('max'), { encoding: 'utf8', timeout: 3000 }).trim());
    if (!Number.isFinite(cur) || !Number.isFinite(max) || max <= 0) return null;
    return { cur, max, pct: Math.round((cur / max) * 100) };
  } catch {
    return null;
  }
}

function setBrightness(value) {
  execFileSync('brightnessctl', brightnessArgs('set', String(value), '-q'), { timeout: 3000 });
}

function niriAction(action) {
  try {
    execFileSync('niri', ['msg', 'action', action], { timeout: 3000, stdio: 'ignore' });
    return true;
  } catch (e) {
    log(`niri ${action} failed: ${e.message}`);
    return false;
  }
}

function findInternalOutput() {
  try {
    const raw = execFileSync('niri', ['msg', '-j', 'outputs'], { encoding: 'utf8', timeout: 3000 });
    const outputs = JSON.parse(raw);
    const names = Object.keys(outputs);
    const name = names.find(n => /^eDP-/i.test(n)) || names[0];
    return name ? { name, off: outputs[name]?.current_mode == null } : null;
  } catch (e) {
    log(`niri outputs failed: ${e.message}`);
    return null;
  }
}

function wakeDisplay(keepDark) {
  if (!dpms) return;
  const out = findInternalOutput();
  if (out && out.off) {
    try {
      execFileSync('niri', ['msg', 'output', out.name, 'on'], { timeout: 3000, stdio: 'ignore' });
    } catch (e) {
      log(`niri output ${out.name} on failed: ${e.message}`);
    }
  }
  niriAction('power-on-monitors');
  if (keepDark) {
    try { setBrightness(0); } catch (e) { log(`brightness 0 failed: ${e.message}`); }
  }
}

function sleepDisplay() {
  if (!dpms) return;
  const out = findInternalOutput();
  if (out) {
    try {
      execFileSync('niri', ['msg', 'output', out.name, 'off'], { timeout: 3000, stdio: 'ignore' });
      return true;
    } catch (e) {
      log(`niri output ${out.name} off failed: ${e.message}`);
    }
  }
  return niriAction('power-off-monitors');
}

const state = loadState();
// The host sends its current state on startup. An initial idle announcement
// isn't a viewer leaving and mustn't power off a display after a restart.
let screenActive = false;
let displayAsleep = false;
let idleTimer;

function clearIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = undefined;
}

async function onScreen(mode) {
  const active = mode === 'active';
  if (viewOnly || active === screenActive) return;
  screenActive = active;
  if (!state.blanked) return;
  clearIdleTimer();
  if (active) {
    try { setBrightness(0); } catch (e) { await log(`brightness 0 failed: ${e.message}`); }
    wakeDisplay(true);
    displayAsleep = false;
  } else if (dpms) {
    if (idleMs === 0) {
      displayAsleep = sleepDisplay();
    } else {
      idleTimer = setTimeout(async () => {
        idleTimer = undefined;
        displayAsleep = sleepDisplay();
        await refresh();
      }, idleMs);
    }
  }
  await refresh();
}

// After a successful action the SDK refreshes Stats automatically.
async function blank(args) {
  if (typeof args?.on !== 'boolean') throw new Error('Expected a blank or restore action.');
  if (args.on === state.blanked) return;
  clearIdleTimer();
  if (args.on) {
    const info = readBrightness();
    if (info && info.cur > 0) state.savedBrightness = info.cur;
    setBrightness(0);
    state.blanked = true;
    saveState();
    if (dpms && !screenActive) displayAsleep = sleepDisplay();
    else wakeDisplay(true);
    await log(`blanked (saved=${state.savedBrightness ?? 'default'}, dpms=${dpms}, active=${screenActive})`);
  } else {
    const target = state.savedBrightness ?? '50%';
    wakeDisplay(false);
    setBrightness(target);
    state.blanked = false;
    state.savedBrightness = null;
    displayAsleep = false;
    saveState();
    await log(`restored (brightness=${target})`);
  }
}

function controls(stats = false) {
  const info = state.blanked ? null : readBrightness();
  const brightness = info ? `${info.pct}% backlight` : 'backlight on';
  if (viewOnly) return [text(state.blanked ? 'Laptop screen blanked' : info ? brightness : 'Backlight on')];
  let note = brightness;
  if (state.blanked) {
    if (!dpms) note = 'backlight off';
    else if (screenActive) note = 'dark · viewing';
    else if (idleTimer) note = 'dark · sleeping soon';
    else note = displayAsleep ? 'dark · display asleep' : 'backlight off';
  }
  const items = [state.blanked
    ? button('Restore screen', 'blank', { on: false }, { note, style: 'primary' })
    : button('Blank screen', 'blank', { on: true }, { note })];
  return stats ? { title: 'Laptop screen', aside: state.blanked ? 'dark' : note, items } : items;
}

function toolbar() {
  return [button(state.blanked ? 'Restore screen' : 'Blank screen', 'blank', { on: !state.blanked }, {
    icon: 'monitor', active: state.blanked,
    confirm: state.blanked ? undefined : 'Turn off the laptop backlight while viewing remotely?',
  })];
}

await definePlugin({
  card: controls,
  stats: () => controls(true),
  toolbar,
  actions: { blank },
  onScreen,
  onShutdown: clearIdleTimer,
});
