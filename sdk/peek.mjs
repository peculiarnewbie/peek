// Peek provider protocol v1. Keep stdout for frames.
import { once } from 'node:events';

const OPEN = 1, CLOSE = 2, TEXT = 3, BINARY = 4, LOG = 6, ABOUT = 7, OFFER = 8;
const HEADER = 13, MAX_REQUEST = 1024 * 1024;
export const settings = JSON.parse(process.env.PEEK_SETTINGS || '{}');
export const viewOnly = process.env.PEEK_VIEW_ONLY === '1';
export const dataDir = process.env.PEEK_DATA_DIR;

export const text = value => ({ kind: 'text', text: String(value) });
export const button = (label, action, args) => ({ kind: 'button', label, do: { t: action, args } });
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
  for (const [channel, place] of channels) {
    if (place === 'app') await send(TEXT, channel, event);
  }
}

export async function definePlugin({ card, stats, app, actions, queries, onScreen, onShutdown }) {
  const views = { card, page: stats };
  const about = { places: Object.keys(views).filter(place => views[place]) };
  if (app) about.page = app.directory ?? 'page';
  if (onScreen) about.events = ['screen'];
  await send(ABOUT, 0n, about);

  async function render(channel, place, ref) {
    const result = await views[place]();
    const { again, record, ...view } = Array.isArray(result) ? { items: result } : result;
    if (viewOnly) view.items = view.items.filter(item => item.kind !== 'button');
    await send(TEXT, channel, { t: 'view', place, view, again, record, ref });
  }

  async function refresh() {
    for (const [channel, place] of channels) {
      try {
        if (place === 'app' && app.snapshot) await send(TEXT, channel, await app.snapshot());
        if (place === 'page') await render(channel, place);
      } catch (error) {
        await log(error);
        await send(TEXT, channel, { t: 'error', why: 'Could not refresh view.' });
      }
    }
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
      const page = app && message.from === 'page';
      channels.set(channel, page ? 'app' : 'card');
      if (page && app.snapshot) await send(TEXT, channel, await app.snapshot());
      return;
    }
    const place = channels.get(channel);
    if (!place) return;
    if (kind === BINARY) {
      if (viewOnly || place !== 'app' || !app.onBinary) return;
      const bytes = await app.onBinary(message);
      if (bytes) await send(BINARY, channel, bytes);
      return;
    }
    if (message.t === 'view') {
      const target = message.place ?? 'card';
      if ((target !== 'card' && target !== 'page') || !views[target]) return refuse('Unknown view.');
      if (place !== 'app') channels.set(channel, target);
      return render(channel, target, message.ref);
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
    } else if (place === 'card') {
      if (card) await render(channel, 'card', message.ref);
      else await reply({ t: 'result', value: null });
    }
    if (write) await refresh();
  }

  try {
    for await (const [kind, channel, payload] of frames()) {
      if (kind === CLOSE) { channels.delete(channel); continue; }
      if (kind !== OPEN && kind !== TEXT && kind !== BINARY) continue;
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
