// Peek provider protocol v1. Keep stdout for frames.
import { once } from 'node:events';

const OPEN = 1, CLOSE = 2, TEXT = 3, BINARY = 4, LOG = 6, ABOUT = 7, OFFER = 8, OPERATION = 9;
const HEADER = 13, MAX_REQUEST = 1024 * 1024, MAX_OPERATION_ARGS = 4096, MAX_OPERATION_RESULT = 16 * 1024;
export const settings = JSON.parse(process.env.PEEK_SETTINGS || '{}');
export const viewOnly = process.env.PEEK_VIEW_ONLY === '1';
export const dataDir = process.env.PEEK_DATA_DIR;

export const text = value => ({ kind: 'text', text: String(value) });
const BUTTON_OPTIONS = ['active', 'disabled', 'icon', 'confirm', 'note', 'style'];
export function button(label, action, args, options = {}) {
  const item = { kind: 'button', label, do: { t: action, args } };
  for (const key of BUTTON_OPTIONS) {
    if (Object.hasOwn(options, key)) item[key] = options[key];
  }
  return item;
}
const ROUTE = /^[A-Za-z0-9_-]{1,96}$/;
const REMOTE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const REMOTE_CONTRACT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const hasControl = value => /[\x00-\x1f\x7f-\x9f]/.test(value);

function validateRemote(remote) {
  if (remote === undefined || remote === null) return null;
  if (!remote || typeof remote !== 'object' || Array.isArray(remote) || typeof remote.contract !== 'string' || !REMOTE_CONTRACT.test(remote.contract)) {
    throw new TypeError('remote.contract must be 1–96 ASCII letters, digits, dots, underscores or dashes.');
  }
  const entries = remote.operations;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries) || Object.keys(entries).length > 32) {
    throw new TypeError('remote.operations must contain 1–32 operations.');
  }
  const operations = Object.create(null);
  for (const [name, operation] of Object.entries(entries)) {
    if (!REMOTE_NAME.test(name)) throw new TypeError(`Invalid remote operation name: ${name}.`);
    if (!operation || typeof operation !== 'object' || Array.isArray(operation) ||
        typeof operation.label !== 'string' || !operation.label.trim() || [...operation.label].length > 80 || hasControl(operation.label) ||
        !['read', 'write'].includes(operation.effect) || typeof operation.run !== 'function' ||
        (operation.file !== undefined && (typeof operation.file !== 'boolean' || (operation.file && operation.effect !== 'write')))) {
      throw new TypeError(`Invalid remote operation: ${name}.`);
    }
    operations[name] = { label: operation.label, effect: operation.effect, run: operation.run, file: operation.file === true };
  }
  if (!Object.keys(operations).length) throw new TypeError('remote.operations must contain at least one operation.');
  return { contract: remote.contract, operations };
}

function boundedJson(value, max, message) {
  let encoded;
  try { encoded = JSON.stringify(value); } catch { throw new Error(message); }
  if (encoded === undefined || Buffer.byteLength(encoded) > max) throw new Error(message);
  return encoded;
}
/** A hosted app route is an opaque local token, never a URL or a path. */
export function openApp(label, route) {
  if (typeof label !== 'string' || !label.trim() || label.length > 80) throw new TypeError('openApp needs a label of 1–80 characters.');
  if (route !== undefined && (typeof route !== 'string' || !ROUTE.test(route))) {
    throw new TypeError('openApp route must be 1–96 letters, digits, underscores or dashes.');
  }
  return { kind: 'open', label, ...(route === undefined ? {} : { route }) };
}
class Download {
  constructor(path, name) { this.path = path; this.name = name; }
}
export const offer = (path, name) => new Download(path, name);
export const log = line => send(LOG, 0n, Buffer.from(String(line)));

async function send(kind, channel, message) {
  const payload = message instanceof Uint8Array ? message : Buffer.from(JSON.stringify(message));
  if (kind === ABOUT && payload.length > 4096) throw new Error('ABOUT exceeds 4096 bytes.');
  const header = Buffer.alloc(HEADER);
  header.writeUInt32LE(payload.length);
  header[4] = kind;
  header.writeBigUInt64LE(channel, 5);
  if (!process.stdout.write(Buffer.concat([header, payload]))) await once(process.stdout, 'drain');
}

// Copy each byte once, even for fragmented input. Discard oversized bodies in place.
async function* frames() {
  const header = Buffer.alloc(HEADER);
  let used = 0, size = 0, payload;
  for await (const chunk of process.stdin) {
    let offset = 0;
    while (offset < chunk.length) {
      if (used < HEADER) {
        const n = chunk.copy(header, used, offset, offset + HEADER - used);
        used += n;
        offset += n;
        if (used < HEADER) continue;
        size = header.readUInt32LE();
        payload = size <= MAX_REQUEST ? Buffer.alloc(size) : null;
      }
      const n = Math.min(chunk.length - offset, HEADER + size - used);
      if (payload) chunk.copy(payload, used - HEADER, offset, offset + n);
      offset += n;
      used += n;
      if (used === HEADER + size) {
        if (payload) yield [header[4], header.readBigUInt64LE(5), payload];
        used = 0;
      }
    }
  }
}

// A provider process runs one plugin. Events go only to its open app pages.
const channels = new Map();
export async function publish(event) {
  for (const [channel, { place }] of channels) {
    if (place === 'app') await send(TEXT, channel, event);
  }
}

/**
 * Broadcast one sample to ready app pages. Await each call for stdout
 * backpressure. A lazy source runs only when at least one page is ready.
 */
export async function publishBinary(source) {
  const pages = [...channels].filter(([, watch]) => watch.place === 'app' && watch.ready);
  if (!pages.length) return 0;
  const bytes = typeof source === 'function' ? await source() : source;
  if (!(bytes instanceof Uint8Array)) throw new TypeError('publishBinary expects Uint8Array bytes.');
  let sent = 0;
  for (const [channel, watch] of pages) {
    // A page may have closed or been replaced during generation or a write.
    if (channels.get(channel) !== watch) continue;
    await send(BINARY, channel, bytes);
    sent++;
  }
  return sent;
}

async function subscribe(channel, place, snapshot, ref) {
  const watch = { place, snapshot, ready: !snapshot };
  channels.set(channel, watch);
  if (!snapshot) return;
  // Queue the snapshot before a timer can send samples. A large first view
  // may still be draining when the timer checks for listeners.
  watch.opening = Promise.resolve(snapshot(ref)).then(message => {
    const written = send(TEXT, channel, message);
    watch.ready = true;
    return written;
  });
  try { await watch.opening; } finally { delete watch.opening; }
}

// Coalesce bursts into one queued pass while the current refresh runs.
let lastRefresh = Promise.resolve(), queued;
export function refresh() {
  if (!queued) queued = lastRefresh = lastRefresh.then(refreshOpen, refreshOpen);
  return queued;
}

async function refreshOpen() {
  queued = undefined;
  for (const [channel, watch] of [...channels]) {
    if (!watch.snapshot || channels.get(channel) !== watch) continue;
    try {
      if (watch.opening) await watch.opening;
      const message = await watch.snapshot();
      // A close or a new subscription may have arrived during the render.
      if (channels.get(channel) === watch) await send(TEXT, channel, message);
    } catch (error) {
      await log(error);
      if (channels.get(channel) === watch) {
        await send(TEXT, channel, { t: 'error', why: 'Could not refresh view.' });
      }
    }
  }
}

export async function definePlugin({ card, stats, toolbar, app, actions, queries, remote: configuredRemote, onScreen, onShutdown }) {
  const remote = validateRemote(configuredRemote);
  const views = { card, page: stats, toolbar };
  const about = { places: Object.keys(views).filter(place => views[place]) };
  if (app) about.page = app.directory ?? 'page';
  if (onScreen) about.events = ['screen'];
  if (remote) about.remote = {
    contract: remote.contract,
    operations: Object.fromEntries(Object.entries(remote.operations).map(([name, op]) =>
      [name, { label: op.label, effect: op.effect, ...(op.file && { file: true }) }])),
  };
  await send(ABOUT, 0n, about);

  async function render(place, ref) {
    const result = await views[place]();
    const { again, record, ...view } = Array.isArray(result) ? { items: result } : result;
    if (viewOnly && place === 'toolbar') {
      view.items = view.items.map(item => item.kind === 'button'
        ? { ...item, disabled: 'View only' } : item);
    } else if (viewOnly) {
      view.items = view.items.filter(item => item.kind !== 'button');
    }
    return { t: 'view', place, view, again, record, ref };
  }

  async function receive(kind, channel, message) {
    const reply = value => send(TEXT, channel, { ...value, ref: message.ref });
    const refuse = why => reply({ t: 'error', why });
    if (channel === 0n) {
      if (kind === TEXT && message.t === 'event' && ['active', 'idle'].includes(message.screen)) {
        await onScreen?.(message.screen);
      }
      return;
    }
    if (kind === OPEN) {
      if (app && message.from === 'page') return subscribe(channel, 'app', app.snapshot && (() => app.snapshot()));
      return subscribe(channel, 'card');
    }
    const place = channels.get(channel)?.place;
    if (!place) return;
    if (kind === OPERATION) {
      if (!remote || message.t !== 'operation' || message.contract !== remote.contract || typeof message.name !== 'string') {
        await send(TEXT, channel, { t: 'error', why: 'Unknown operation.' });
        return;
      }
      const operation = remote.operations[message.name];
      if (!operation || message.effect !== operation.effect || operation.file !== Object.hasOwn(message, 'file')) {
        await send(TEXT, channel, { t: 'error', why: 'Unknown operation.' });
        return;
      }
      if (operation.effect === 'write' && viewOnly) {
        await send(TEXT, channel, { t: 'error', why: 'This machine is view-only.' });
        return;
      }
      try {
        const args = Object.hasOwn(message, 'args') ? message.args : null;
        boundedJson(args, MAX_OPERATION_ARGS, 'Operation arguments too large.');
        // Only the host's dedicated operation frame can supply a temporary path.
        const file = message.file;
        if (operation.file && (!file || typeof file.path !== 'string' || !file.path ||
            typeof file.name !== 'string' || !file.name || !Number.isSafeInteger(file.size) || file.size < 0)) {
          throw new Error('Invalid attachment.');
        }
        const value = operation.file ? await operation.run(args, file) : await operation.run(args);
        const result = boundedJson({ t: 'result', value: value ?? null }, MAX_OPERATION_RESULT, 'Operation result too large.');
        await send(TEXT, channel, Buffer.from(result));
        if (operation.effect === 'write') await refresh();
      } catch (error) {
        const why = error instanceof Error && (error.message === 'Operation arguments too large.' || error.message === 'Operation result too large.')
          ? error.message : 'Operation failed.';
        await send(TEXT, channel, { t: 'error', why });
      }
      return;
    }
    if (kind === BINARY) {
      if (viewOnly || place !== 'app' || !app.onBinary) return;
      const response = await app.onBinary(message);
      if (response instanceof Uint8Array) await send(BINARY, channel, response);
      else if (typeof response?.t === 'string') await send(TEXT, channel, response);
      return;
    }
    if (message.t === 'view') {
      const target = message.place ?? 'card';
      if (!['card', 'page', 'toolbar'].includes(target) || !views[target]) return refuse('Unknown view.');
      if (place !== 'app' && target === 'page') return subscribe(channel, 'page', ref => render('page', ref), message.ref);
      if (place !== 'app') channels.set(channel, { place: target });
      return send(TEXT, channel, await render(target, message.ref));
    }

    const write = message.t === 'do';
    if (write && viewOnly) return refuse('This machine is view-only.');
    if (!write && (place !== 'app' || message.t !== 'query')) return refuse('Unknown request.');
    const methods = write ? actions : queries;
    const call = write ? message.do : message.query;
    if (typeof call?.t !== 'string' || !methods || !Object.hasOwn(methods, call.t)) {
      return refuse('Unknown request.');
    }
    const value = await methods[call.t](call.args);
    if (place === 'app') {
      if (value instanceof Download) await send(OFFER, channel, { ...value, ref: message.ref });
      else await reply({ t: 'result', value: value ?? null });
    } else if (place === 'card' || place === 'toolbar') {
      const view = place === 'toolbar' ? toolbar : card;
      if (view) await send(TEXT, channel, await render(place, message.ref));
      else await reply({ t: 'result', value: null });
    }
    if (write) await refresh();
  }

  try {
    for await (const [kind, channel, payload] of frames()) {
      if (kind === CLOSE) { channels.delete(channel); continue; }
      if (kind !== OPEN && kind !== TEXT && kind !== BINARY && kind !== OPERATION) continue;
      let message = payload;
      if (kind !== BINARY) {
        try { message = JSON.parse(payload.toString()); } catch { continue; }
        if (!message || typeof message !== 'object' || Array.isArray(message)) continue;
      }
      try { await receive(kind, channel, message); }
      catch (error) {
        await log(error);
        if (channel) await send(TEXT, channel, { t: 'error', why: 'Provider failed.', ref: message.ref });
      }
    }
  } finally {
    channels.clear();
    await onShutdown?.();
  }
}
