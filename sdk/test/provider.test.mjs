import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decode, frame } from './frames.mjs';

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

const binaryJs = `
  import { definePlugin, publishBinary, refresh } from './peek.mjs';
  let generated = 0;
  await definePlugin({
    app: {
      snapshot: () => ({ t: 'state', generated }),
      onBinary: data => ({ t: 'got', bytes: data.byteLength }),
    },
    async onScreen() {
      await publishBinary(() => Uint8Array.from([++generated]));
      await refresh();
    },
  });
`;
const binaryPy = `
from peek import define_plugin, publish_binary, refresh
generated = 0
def make_binary():
    global generated
    generated += 1
    return bytes([generated])
def screen(_):
    publish_binary(make_binary)
    refresh()
define_plugin(app={
    "snapshot": lambda: {"t": "state", "generated": generated},
    "on_binary": lambda data: {"t": "got", "bytes": len(data)},
}, on_screen=screen)
`;
const binaryRuntimes = [
  [process.execPath, '--input-type=module', '-e', binaryJs],
  ['bun', '-e', binaryJs],
  [process.platform === 'win32' ? 'python' : 'python3', '-B', '-c', binaryPy],
];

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

for (const command of binaryRuntimes) {
  test(command[0] + ' lazily broadcasts app binary to writable and view-only pages', async () => {
    const page = frame(1, 7, { from: 'page' });
    const input = Buffer.concat([
      frame(3, 0, { t: 'event', screen: 'idle' }),
      frame(1, 42, {}),
      page,
      frame(1, 8, { from: 'page' }),
      frame(3, 0, { t: 'event', screen: 'active' }),
      frame(4, 8, Buffer.from([4, 2])),
      frame(2, 7, null),
      frame(2, 8, null),
      frame(3, 0, { t: 'event', screen: 'active' }),
    ]);
    const expected = [
      [7, '0', { places: [], page: 'page', events: ['screen'] }],
      [3, '7', { t: 'state', generated: 0 }],
      [3, '8', { t: 'state', generated: 0 }],
      [4, '7', Buffer.from([1])],
      [4, '8', Buffer.from([1])],
      [3, '7', { t: 'state', generated: 1 }],
      [3, '8', { t: 'state', generated: 1 }],
    ];
    assert.deepEqual(await run(command, input, true), expected);
    assert.deepEqual(await run(command, input), [...expected, [3, '8', { t: 'got', bytes: 2 }]]);
  });
}

test('a page cannot receive samples ahead of its initial snapshot', async () => {
  const provider = `
    import { definePlugin, publishBinary } from './peek.mjs';
    await definePlugin({
      app: { async snapshot() {
        await Promise.resolve();
        const sent = await publishBinary(Uint8Array.of(42));
        return { t: 'ready', sent };
      } },
    });
  `;
  const input = Buffer.concat([frame(1, 7, { from: 'page' }), frame(1, 8, { from: 'page' })]);
  const python = `
from peek import define_plugin, publish_binary
define_plugin(app={"snapshot": lambda: {"t": "ready", "sent": publish_binary(bytes([42]))}})
`;
  for (const command of [
    [process.execPath, '--input-type=module', '-e', provider],
    [process.platform === 'win32' ? 'python' : 'python3', '-B', '-c', python],
  ]) {
    const output = await run(command, input);
    assert.deepEqual(output.slice(1), [
      [3, '7', { t: 'ready', sent: 0 }],
      [4, '7', Buffer.from([42])],
      [3, '8', { t: 'ready', sent: 1 }],
    ]);
  }
});

test('a slow binary source skips a closed page even when its channel is reused', async () => {
  const provider = `
    import { definePlugin, publishBinary } from './peek.mjs';
    let release, pending;
    const gate = new Promise(resolve => { release = resolve; });
    await definePlugin({
      app: { snapshot: () => ({ t: 'ready' }) },
      async onScreen(screen) {
        if (screen === 'active') pending = publishBinary(async () => {
          await gate;
          return Uint8Array.of(42);
        });
        else { release(); await pending; }
      },
    });
  `;
  const page = frame(1, 7, { from: 'page' });
  const input = Buffer.concat([
    page, frame(1, 8, { from: 'page' }), frame(3, 0, { t: 'event', screen: 'active' }),
    frame(2, 7, null), page, frame(3, 0, { t: 'event', screen: 'idle' }),
  ]);
  const output = await run([process.execPath, '--input-type=module', '-e', provider], input);
  assert.deepEqual(output.filter(([kind]) => kind === 4), [[4, '8', Buffer.from([42])]]);
});

test('Notes shares snapshots and refuses edits on a view-only machine', async () => {
  const file = fileURLToPath(new URL('../../examples/provider/frame/provider.mjs', import.meta.url));
  const input = Buffer.concat([
    frame(1, 9, { from: 'page' }),
    frame(3, 9, { t: 'do', do: { t: 'note', args: 'hello from SDK' }, ref: 'note' }),
  ]);
  for (const viewOnly of [false, true]) {
    const messages = await run([process.execPath, file], input, viewOnly);
    assert.deepEqual(messages[0], [7, '0', { places: ['card'], page: 'page' }]);
    assert.deepEqual(messages[1], [3, '9', { t: 'notes', notes: [], viewOnly }]);
    const replies = messages.filter(([kind]) => kind === 3).map(([, , m]) => m);
    assert.equal(replies[1].ref, 'note');
    if (viewOnly) {
      assert.equal(replies[1].why, 'This machine is view-only.');
      assert.equal(replies.length, 2);
    } else {
      assert.equal(replies[1].t, 'result');
      assert.equal(replies[2].notes[0].text, 'hello from SDK');
    }
  }
});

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

const refreshJs = `
  import { definePlugin, refresh, text, button } from './peek.mjs';
  let state = 'initial';
  await definePlugin({
    card: () => [], toolbar: () => [],
    stats: () => [text(state), button('Write', 'write')],
    app: { snapshot: () => ({ t: 'status', state }) },
    onScreen(next) { state = next; return refresh(); },
    onShutdown: refresh,
  });
`;
const refreshPy = `
from peek import define_plugin, refresh, text, button
state = 'initial'
def change(next_state):
    global state
    state = next_state
    refresh()
define_plugin(
    card=lambda: [], toolbar=lambda: [],
    stats=lambda: [text(state), button("Write", "write")],
    app={"snapshot": lambda: {"t": "status", "state": state}},
    on_screen=change, on_shutdown=refresh)
`;
for (const command of [
  [process.execPath, '--input-type=module', '-e', refreshJs], ['bun', '-e', refreshJs],
  [process.platform === 'win32' ? 'python' : 'python3', '-B', '-c', refreshPy],
]) {
  test(command[0] + ' refreshes only open Stats and app subscriptions and preserves view-only', async () => {
    const event = screen => frame(3, 0, { t: 'event', screen });
    const subscribe = (id, place) => Buffer.concat([frame(1, id, {}), frame(3, id, { t: 'view', place })]);
    const input = Buffer.concat([
      subscribe(1, 'card'), subscribe(2, 'toolbar'), subscribe(3, 'page'), frame(1, 4, { from: 'page' }),
      event('active'), frame(2, 4, null), event('idle'), frame(2, 3, null), event('active'),
    ]);
    const stats = text => [3, '3', { t: 'view', place: 'page', view: { items: [{ kind: 'text', text }] } }];
    const app = state => [3, '4', { t: 'status', state }];
    const output = await run(command, input, true);
    assert.deepEqual(output.slice(3), [
      stats('initial'), app('initial'), stats('active'), app('active'), stats('idle'),
    ]);
  });
}

test('async refresh coalesces bursts and drops results for a closed channel', async () => {
  const provider = `
    import { definePlugin, refresh, text } from './peek.mjs';
    let release, pass = 0, pending;
    const gate = new Promise(resolve => { release = resolve; });
    await definePlugin({
      async stats() {
        const current = ++pass;
        if (current === 3) await gate;
        return [text(current)];
      },
      async onScreen(screen) {
        if (screen === 'active') {
          pending = refresh();
          await Promise.resolve();
          pending = Promise.all([pending, refresh(), refresh()]);
        } else {
          release();
          await pending;
        }
      },
    });
  `;
  const input = Buffer.concat([
    frame(1, 1, {}), frame(3, 1, { t: 'view', place: 'page' }),
    frame(1, 2, {}), frame(3, 2, { t: 'view', place: 'page' }),
    frame(3, 0, { t: 'event', screen: 'active' }), frame(2, 1, null),
    frame(3, 0, { t: 'event', screen: 'idle' }),
  ]);
  const output = await run([process.execPath, '--input-type=module', '-e', provider], input);
  assert.deepEqual(output.slice(1).map(([, id, m]) => [id, m.view.items[0].text]), [
    ['1', '1'], ['2', '2'], ['2', '4'], ['2', '5'],
  ]);
});

for (const example of ['screen-blank', 'frame', 'drop', 'snapshots']) {
  test(`the standalone ${example} folder ships the current provider SDK`, () => {
    const local = new URL(`../../examples/provider/${example}/peek.mjs`, import.meta.url);
    assert.deepEqual(readFileSync(local), readFileSync(new URL('../peek.mjs', import.meta.url)));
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
    assert.deepEqual(action.do, { t: 'blank', args: { on: true } });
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

const fileJs = `
  import { definePlugin } from './peek.mjs';
  await definePlugin({ remote: { contract: 'example.v1', operations: {
    save: { label: 'Save', effect: 'write', file: true, run: (args, file) => [args.tag, file.name, file.size] },
  } } });
`;
const filePy = `
from peek import define_plugin
define_plugin(remote={"contract": "example.v1", "operations": {
    "save": {"label": "Save", "effect": "write", "file": True,
             "run": lambda args, file: [args["tag"], file["name"], file["size"]]},
}})
`;
for (const command of [
  [process.execPath, '--input-type=module', '-e', fileJs],
  ['bun', '-e', fileJs],
  [process.platform === 'win32' ? 'python' : 'python3', '-B', '-c', filePy],
]) {
  test(command[0] + ' handles a file only in a dedicated, writable operation frame', async () => {
    const request = { t: 'operation', contract: 'example.v1', name: 'save', effect: 'write', args: { tag: 'test' } };
    const file = { name: 'paper.pdf', size: 23, path: '/host/private/upload' };
    const input = Buffer.concat([
      remoteChannelOpen, frame(3, 9, { ...request, file }),
      frame(9, 9, { ...request, args: { ...request.args, file } }),
      frame(9, 9, { ...request, file: { ...file, path: '' } }),
      frame(9, 9, { ...request, file }),
    ]);
    const [about, ...output] = await run(command, input);
    assert.deepEqual(about[2].remote.operations.save, { label: 'Save', effect: 'write', file: true });
    assert.deepEqual(output.map(([, , msg]) => msg.t), ['error', 'error', 'error', 'result']);
    assert.deepEqual(output[3][2].value, ['test', 'paper.pdf', 23]);
    const locked = await run(command, input, true);
    assert.ok(locked.slice(1).every(([, , msg]) => msg.t === 'error'));
  });
}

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
