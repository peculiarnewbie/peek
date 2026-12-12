// Only the host's one-use operations deliver new items. An ordinary page
// can read the inbox and delete an item, never supply a filesystem path.
import { randomBytes, createHmac } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, opendir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { dataDir, definePlugin, offer, openApp, settings, text, viewOnly } from './peek.mjs';

const MiB = 1024 * 1024;
const maxFile = 64 * MiB;
const maxItems = 100;
const capacity = 256 * MiB;
const randomId = () => randomBytes(16).toString('hex');
const validId = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
const safeName = name => typeof name === 'string' && name.length && name !== '.' && name !== '..'
  && !/[\\/:\x00-\x1f\x7f-\x9f]/.test(name) && Buffer.byteLength(name) <= 255;

if (!dataDir) throw new Error('Run Drop through Peek so it has a private data folder.');
const root = join(dataDir, 'inbox');
const staging = join(dataDir, 'outgoing');
const index = join(root, 'items.json');
const blob = id => join(root, id + '.bin');
async function load() {
  try {
    const saved = JSON.parse(await readFile(index, 'utf8'));
    if (!Array.isArray(saved) || !saved.every(item => validId(item.id))) throw new Error('Invalid Drop index');
    return saved;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}
let items = await load();
// Recover interrupted staging, index changes and deletes. Only clean up
// generated files in Drop's own folders after loading the index successfully.
async function recover(dir, orphan) {
  let entries;
  try { entries = await opendir(dir); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for await (const file of entries) {
    if (file.isFile() && orphan(file.name)) await rm(join(dir, file.name), { force: true });
  }
}
await recover(staging, validId);
await recover(root, name => /^[a-f0-9]{32}\.(tmp|bin)$/.test(name) &&
  !items.some(item => item.kind === 'file' && name === item.id + '.bin'));
const used = () => items.reduce((sum, item) => sum + (item.size ?? 0), 0);
async function commit(next) {
  const temp = join(root, randomId() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    await rename(temp, index);
    items = next;
  } finally {
    await rm(temp, { force: true });
  }
}

async function receive(content, file) {
  if (items.length >= maxItems || used() + (file?.size ?? 0) > capacity) return { status: 'full' };
  let entry;
  if (file) {
    if (!safeName(file.name) || file.size > maxFile) throw new Error('Invalid file');
    entry = { kind: 'file', name: file.name, size: file.size };
  } else {
    const { kind, text } = content ?? {};
    if (!['text', 'link'].includes(kind) || typeof text !== 'string' || !text.trim()) throw new Error('Invalid message');
    if (kind === 'link' && !['http:', 'https:'].includes(new URL(text).protocol)) throw new Error('Invalid URL');
    entry = { kind, text };
  }

  await mkdir(root, { recursive: true, mode: 0o700 });
  const id = randomId();
  if (file) await copyFile(file.path, blob(id), constants.COPYFILE_EXCL);
  try {
    if (file && (await stat(blob(id))).size !== file.size) throw new Error('Incomplete file');
    await commit([{ id, at: Date.now(), ...entry }, ...items]);
  } catch (error) {
    if (file) await rm(blob(id), { force: true });
    throw error;
  }
  return { status: 'saved' };
}

function itemFor(id) {
  const item = items.find(item => item.id === id);
  if (!item) throw new Error('Item no longer available');
  return item;
}
async function remove(id) {
  const item = itemFor(id);
  await commit(items.filter(other => other !== item));
  if (item.kind === 'file') await rm(blob(item.id), { force: true });
}
async function download(id) {
  const item = itemFor(id);
  if (item.kind !== 'file' || !(await lstat(blob(item.id))).isFile()) throw new Error('File unavailable');
  return offer(blob(item.id), item.name);
}

// A configured outbox exposes only regular files directly inside it. Keep
// the path on the provider. A replacement gets a new selection ID.
const folder = typeof settings.outbox === 'string' && isAbsolute(settings.outbox) ? settings.outbox : null;
const key = randomBytes(32);
async function outbox() {
  if (!folder || viewOnly) return [];
  const files = [];
  for await (const entry of await opendir(folder)) {
    const name = entry.name;
    if (!entry.isFile() || name.startsWith('.') || !safeName(name)) continue;
    const info = await lstat(join(folder, name)).catch(() => null);
    if (!info?.isFile() || info.size > maxFile) continue;
    const id = sourceId(name, info);
    files.push({ id, name, size: info.size });
    if (files.length === maxItems) break;
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}
function sourceId(name, { dev, ino, size, mtimeMs }) {
  return createHmac('sha256', key).update(JSON.stringify([name, dev, ino, size, mtimeMs])).digest('hex');
}

// Serve a private copy so a later change to the shared folder cannot
// redirect a pending one-use download. Concurrent viewers get separate offers.
let stagedBytes = 0;
let stagedFiles = 0;
async function source(id) {
  const item = (await outbox()).find(file => file.id === id);
  if (!item) throw new Error('Select the file again');
  const { name, size } = item;
  if (stagedFiles >= maxItems || stagedBytes + size > capacity) throw new Error('Outgoing files busy');
  await mkdir(staging, { recursive: true, mode: 0o700 });
  const path = join(staging, randomId());
  const input = await open(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  stagedBytes += size;
  stagedFiles++;
  try {
    const info = await input.stat();
    if (!info.isFile() || sourceId(name, info) !== id) throw new Error('File changed');
    if (size) {
      const output = await open(path, 'wx', 0o600);
      try {
        await pipeline(input.createReadStream({ end: size - 1 }), output.createWriteStream());
      } finally { await output.close(); }
    } else await writeFile(path, '', { flag: 'wx', mode: 0o600 });
    if ((await stat(path)).size !== size) throw new Error('File changed');
    return offer(path, name);
  } finally {
    await input.close();
    setTimeout(async () => {
      try {
        await rm(path, { force: true });
        stagedBytes -= size;
        stagedFiles--;
      } catch { /* Reclaim it on the next start. */ }
    }, 65_000).unref();
  }
}

await definePlugin({
  card: () => ({
    items: [text(items.length ? `${items.length} in Drop` : 'Drop inbox empty'), openApp('Open Drop')],
    again: 30,
  }),
  app: { snapshot: () => ({ t: 'inbox', items, used: used(), capacity, maxItems, viewOnly, outbox: !!folder }) },
  queries: { download, outbox, source },
  actions: { remove },
  remote: {
    contract: 'peek.drop.v1',
    operations: {
      message: { label: 'Save text or a link in Drop', effect: 'write', run: content => receive(content) },
      file: { label: 'Save a file in Drop', effect: 'write', file: true, run: receive },
    },
  },
});
