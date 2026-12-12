import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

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

const toolbarJs = `
  import { definePlugin, text, button, openApp } from './peek.mjs';
  for (const bad of ['../other', 'https://example.org', 'x'.repeat(97), 12]) {
    let refused = false;
    try { openApp('View', bad); } catch { refused = true; }
    if (!refused) throw new Error('Accepted invalid route');
  }
  let count = 0;
  await definePlugin({
    toolbar: () => ({
      items: [
        openApp('Open app', 'home'),
        button('Add', 'add', 2, { active: true, disabled: 'Busy', icon: 'plus', confirm: 'Add?', note: 'One action' }),
        text(\`count \${count}\`),
      ],
    }),
    actions: { add(amount) { count += amount; return count; } },
  });
`;
const toolbarPy = `
from peek import define_plugin, text, button, open_app
for bad in ['../other', 'https://example.org', 'x' * 97, 12]:
    try:
        open_app("View", bad)
    except TypeError:
        continue
    raise ValueError("Accepted invalid route")
count = 0
def add(amount):
    global count
    count += amount
    return count
def toolbar():
    return {"items": [
        open_app("Open app", "home"),
        button("Add", "add", 2, {"active": True, "disabled": "Busy", "icon": "plus", "confirm": "Add?", "note": "One action"}),
        text(f"count {count}"),
    ]}
define_plugin(toolbar=toolbar, actions={"add": add})
`;

const remoteJs = `
  import { definePlugin, text } from './peek.mjs';
  let count = 3;
  await definePlugin({
    stats: () => [text('count ' + count)],
    app: { snapshot: () => ({ t: 'total', count }) },
    remote: { contract: 'peek.jobs.v1', operations: {
      summary: { label: 'Queue totals', effect: 'read', run: args => ({ count, filter: args?.filter ?? null }) },
      runNext: { label: 'Run next job', effect: 'write', run: () => --count },
    } },
  });
`;
const remotePy = `
from peek import define_plugin, text
count = 3
def summary(args):
    return {"count": count, "filter": args.get("filter") if isinstance(args, dict) else None}
def run_next(_args):
    global count
    count -= 1
    return count
define_plugin(
    stats=lambda: [text(f"count {count}")],
    app={"snapshot": lambda: {"t": "total", "count": count}},
    remote={"contract": "peek.jobs.v1", "operations": {
        "summary": {"label": "Queue totals", "effect": "read", "run": summary},
        "runNext": {"label": "Run next job", "effect": "write", "run": run_next},
    }},
)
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

const remoteRuntimes = [
  [process.execPath, '--input-type=module', '-e', remoteJs],
  ['bun', '-e', remoteJs],
  [process.platform === 'win32' ? 'python' : 'python3', '-B', '-c', remotePy],
];

const invalidRemoteJs = `
  import { definePlugin } from './peek.mjs';
  try {
    await definePlugin({ remote: { contract: 'peek/bad', operations: {
      summary: { label: 'Queue totals', effect: 'read', run: () => 1 },
    } } });
    process.exit(1);
  } catch { process.exit(0); }
`;
const invalidRemotePy = `
from peek import define_plugin
try:
    define_plugin(remote={"contract": "peek/bad", "operations": {
        "summary": {"label": "Queue totals", "effect": "read", "run": lambda _: 1},
    }})
except TypeError:
    raise SystemExit(0)
raise SystemExit(1)
`;

async function expectDefinitionFailure([program, ...args]) {
  const child = spawn(program, args, { cwd: new URL('../', import.meta.url), timeout: 10000 });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
}

async function run([program, ...args], input, viewOnly = false, dataDir = '/data') {
  const child = spawn(program, args, {
    cwd: new URL('../', import.meta.url), timeout: 10000,
    env: { ...process.env, PEEK_SETTINGS: '{"label":"Hi"}', PEEK_DATA_DIR: dataDir, PEEK_VIEW_ONLY: viewOnly ? '1' : '0' },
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

const toolbarInput = Buffer.concat([
  frame(1, 3, {}),
  frame(3, 3, { t: 'view', place: 'toolbar' }),
  frame(3, 3, { t: 'do', do: { t: 'add', args: 2 }, ref: 'add' }),
  frame(2, 3, null),
]);
const toolbarExpected = [
  [7, '0', { places: ['toolbar'] }],
  [3, '3', {
    t: 'view', place: 'toolbar', view: { items: [
      { kind: 'open', label: 'Open app', route: 'home' },
      { kind: 'button', label: 'Add', do: { t: 'add', args: 2 }, active: true, disabled: 'Busy', icon: 'plus', confirm: 'Add?', note: 'One action' },
      { kind: 'text', text: 'count 0' },
    ] },
  }],
  [3, '3', {
    t: 'view', place: 'toolbar', view: { items: [
      { kind: 'open', label: 'Open app', route: 'home' },
      { kind: 'button', label: 'Add', do: { t: 'add', args: 2 }, active: true, disabled: 'Busy', icon: 'plus', confirm: 'Add?', note: 'One action' },
      { kind: 'text', text: 'count 2' },
    ] }, ref: 'add',
  }],
];
for (const command of runtimes) {
  const runtime = [...command.slice(0, -1), command.at(-1) === py ? toolbarPy : toolbarJs];
  test(runtime[0] + ' renders toolbar metadata and opaque open routes', async () => {
    assert.deepEqual(await run(runtime, toolbarInput), toolbarExpected);
  });
  test(runtime[0] + ' keeps toolbar opens in view-only mode while disabling writes', async () => {
    const input = Buffer.concat([
      frame(1, 3, {}),
      frame(3, 3, { t: 'view', place: 'toolbar' }),
      frame(3, 3, { t: 'do', do: { t: 'add', args: 2 }, ref: 'denied' }),
      frame(2, 3, null),
    ]);
    const messages = await run(runtime, input, true);
    assert.equal(messages[0][2].places[0], 'toolbar');
    assert.equal(messages[1][2].view.items[0].kind, 'open');
    assert.equal(messages[1][2].view.items[1].disabled, 'View only');
    assert.deepEqual(messages[2], [3, '3', { t: 'error', why: 'This machine is view-only.', ref: 'denied' }]);
  });
}

test('screen-blank offers an explicit, confirmed toolbar action without touching the display', async () => {
  const command = [process.execPath, fileURLToPath(new URL('../../examples/provider/screen-blank/index.mjs', import.meta.url))];
  const input = Buffer.concat([frame(1, 1, {}), frame(3, 1, { t: 'view', place: 'toolbar' })]);
  for (const viewOnly of [true, false]) {
    const [about, result] = await run(command, input, viewOnly, '');
    assert.ok(about[2].places.includes('toolbar'));
    const [action] = result[2].view.items;
    assert.equal(action.active, false);
    assert.equal(!!action.disabled, viewOnly);
    assert.ok(action.confirm);
    assert.deepEqual(action.do, { t: 'blank', on: true });
  }
});

const remoteOpen = frame(1, 3, { from: 'page' });
const remoteChannelOpen = frame(1, 9, {});
const remoteRead = frame(9, 9, {
  t: 'operation', contract: 'peek.jobs.v1', name: 'summary', effect: 'read', args: { filter: 'ready' },
});
const remoteWrite = frame(9, 9, {
  t: 'operation', contract: 'peek.jobs.v1', name: 'runNext', effect: 'write', args: null,
});
const remoteTextAlias = frame(3, 9, {
  t: 'operation', contract: 'peek.jobs.v1', name: 'runNext', effect: 'write', args: null,
});

for (const command of remoteRuntimes) {
  test(command[0] + ' exposes remote operation metadata and isolates the operation frame', async () => {
    const input = Buffer.concat([
      remoteOpen, remoteChannelOpen, remoteRead, remoteWrite, remoteTextAlias,
      frame(2, 9, null), frame(2, 3, null),
    ]);
    const messages = await run(command, input);
    assert.deepEqual(messages[0], [7, '0', {
      places: ['page'], remote: { contract: 'peek.jobs.v1', operations: {
        summary: { label: 'Queue totals', effect: 'read' }, runNext: { label: 'Run next job', effect: 'write' },
      } }, page: 'page',
    }]);
    assert.deepEqual(messages.slice(1), [
      [3, '3', { t: 'total', count: 3 }],
      [3, '9', { t: 'result', value: { count: 3, filter: 'ready' } }],
      [3, '9', { t: 'result', value: 2 }],
      [3, '3', { t: 'total', count: 2 }],
      [3, '9', { t: 'error', why: 'Unknown request.' }],
    ]);
  });

  test(command[0] + ' refuses remote writes in view-only mode without invoking them', async () => {
    const messages = await run(command, Buffer.concat([
      remoteChannelOpen, remoteWrite, frame(2, 9, null),
    ]), true);
    assert.deepEqual(messages, [
      [7, '0', {
        places: ['page'], remote: { contract: 'peek.jobs.v1', operations: {
          summary: { label: 'Queue totals', effect: 'read' }, runNext: { label: 'Run next job', effect: 'write' },
        } }, page: 'page',
      }],
      [3, '9', { t: 'error', why: 'This machine is view-only.' }],
    ]);
  });
}

for (const command of [
  [process.execPath, '--input-type=module', '-e', invalidRemoteJs],
  ['bun', '-e', invalidRemoteJs],
  [process.platform === 'win32' ? 'python' : 'python3', '-B', '-c', invalidRemotePy],
]) {
  test(command[0] + ' rejects malformed remote metadata before ABOUT', async () => {
    await expectDefinitionFailure(command);
  });
}
