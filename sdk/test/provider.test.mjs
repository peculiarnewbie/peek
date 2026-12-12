import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const fixture = JSON.parse(readFileSync(new URL('v1.json', import.meta.url)));
const js = `
  import { definePlugin, text, button, settings, log, offer, publish, dataDir } from './peek.mjs';
  let count = 0;
  await definePlugin({
    card: () => ({ items: [button('Add', 'add', 1)], again: 4, record: count }),
    stats: () => [text(settings.label + ' ' + count)],
    app: { snapshot: () => ({ t: 'total', count }), onBinary: bytes => bytes },
    actions: { async add(n) { return count += n; } },
    queries: { download: () => offer(dataDir + '/result', 'report') },
    async onScreen(state) { await log(state); await publish({ t: 'screen', state }); },
    onShutdown: () => log('done'),
  });
`;
const py = `
from peek import define_plugin, text, button, settings, log, offer, publish, data_dir
count = 0
def add(n):
    global count
    count += n
    return count
define_plugin(
    card=lambda: {"items": [button("Add", "add", 1)], "again": 4, "record": count},
    stats=lambda: [text(f"{settings['label']} {count}")],
    app={"snapshot": lambda: {"t": "total", "count": count}, "on_binary": lambda data: data},
    actions={"add": add}, queries={"download": lambda _: offer(data_dir + "/result", "report")},
    on_screen=lambda state: (log(state), publish({"t": "screen", "state": state})),
    on_shutdown=lambda: log("done"))
`;

function frame(kind, channel, data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data === null ? '' : JSON.stringify(data));
  const header = Buffer.alloc(13);
  header.writeUInt32LE(bytes.length);
  header[4] = kind;
  header.writeBigUInt64LE(BigInt(channel), 5);
  return Buffer.concat([header, bytes]);
}

function decode(bytes) {
  const messages = [];
  while (bytes.length) {
    const size = bytes.readUInt32LE(), kind = bytes[4], channel = String(bytes.readBigUInt64LE(5));
    const payload = bytes.subarray(13, 13 + size);
    assert.equal(payload.length, size);
    messages.push([kind, channel, kind === 6 ? payload.toString() : kind === 4 ? payload : JSON.parse(payload)]);
    bytes = bytes.subarray(13 + size);
  }
  return messages;
}

const runtimes = [
  [process.execPath, '--input-type=module', '-e', js], ['bun', '-e', js],
  [process.platform === 'win32' ? 'python' : 'python3', '-B', '-c', py],
];

async function run([program, ...args], input, viewOnly = false) {
  const child = spawn(program, args, {
    cwd: new URL('../', import.meta.url), timeout: 10000,
    env: { ...process.env, PEEK_SETTINGS: '{"label":"Hi"}', PEEK_DATA_DIR: '/data', PEEK_VIEW_ONLY: viewOnly ? '1' : '0' },
  });
  const output = [], errors = [];
  child.stderr.on('data', chunk => errors.push(chunk));
  child.stdout.on('data', chunk => output.push(chunk));
  const closed = once(child, 'close');
  // Split a header and a body, then coalesce the remaining frames.
  child.stdin.write(input.subarray(0, 6));
  await Promise.race([once(child.stdout, 'data'), closed.then(() => {
    throw new Error(Buffer.concat(errors).toString() || 'Provider exited before ABOUT');
  })]);
  child.stdin.write(input.subarray(6, 17));
  child.stdin.end(input.subarray(17));
  const [code] = await closed;
  assert.equal(code, 0, Buffer.concat(errors).toString());
  return decode(Buffer.concat(output));
}

const { hex, channel, kind, payload } = fixture.openApp;
const open = frame(kind, channel, payload);
assert.equal(open.toString('hex'), hex);

for (const runtime of runtimes) {
  test(runtime[0] + ' handles v1, subscriptions, offers, screen events and EOF', async () => {
    const input = Buffer.concat([open, ...fixture.input.map(args => frame(...args)), Buffer.from([1, 2])]);
    assert.deepEqual(await run(runtime, input), fixture.output);
  });

  test(runtime[0] + ' handles oversized and malformed input, then binary backpressure', async () => {
    const data = Buffer.alloc(256 * 1024, 255);
    const input = Buffer.concat([open, frame(4, channel, Buffer.alloc(1024 * 1024 + 1)),
      frame(3, channel, Buffer.from('{')), frame(3, channel, []), frame(4, channel, data)]);
    assert.deepEqual(await run(runtime, input), [...fixture.output.slice(0, 2), [4, channel, data], [6, '0', 'done']]);
  });

  test(runtime[0] + ' allows queries while view-only and denies action aliases and binary', async () => {
    const input = Buffer.concat([open, frame(4, channel, Buffer.from([42])),
      frame(3, channel, { t: 'do', do: { t: 'add', args: 1 }, ref: 'r' }),
      frame(3, channel, { t: 'query', query: { t: 'add', args: 1 } }),
      frame(3, channel, { t: 'query', query: { t: 'download' }, ref: 'f' }),
      frame(3, channel, { t: 'view', place: 'card' })]);
    assert.deepEqual(await run(runtime, input, true), [
      ...fixture.output.slice(0, 2),
      [3, channel, { t: 'error', why: 'This machine is view-only.', ref: 'r' }],
      [3, channel, { t: 'error', why: 'Unknown request.' }],
      [8, channel, { path: '/data/result', name: 'report', ref: 'f' }],
      [3, channel, { t: 'view', place: 'card', view: { items: [] }, again: 4, record: 0 }],
      [6, '0', 'done'],
    ]);
  });
}
