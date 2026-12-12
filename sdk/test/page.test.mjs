import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect } from '../../src/page_sdk.js';

function page(callbacks) {
  const sockets = [], messages = [], styles = {};
  globalThis.location = new URL('https://desk/p/sample/#ticket=secret');
  globalThis.parent = { postMessage: m => messages.push(m) };
  globalThis.window = new EventTarget();
  globalThis.document = { documentElement: { style: { setProperty: (k, v) => styles[k] = v } } };
  globalThis.WebSocket = class {
    static OPEN = 1;
    sent = [];
    readyState = 1;
    constructor(url) { this.url = url; sockets.push(this); }
    send(body) { this.sent.push(JSON.parse(body)); }
    receive(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
    close(code = 1000) { this.readyState = 3; this.onclose({ code }); }
  };
  const post = (data, source = parent) => window.dispatchEvent(Object.assign(new Event('message'), { source, data }));
  return { link: connect(callbacks), socket: sockets[0], sockets, messages, styles, post };
}

test('older parents, capability source, themes and cleanup', () => {
  const { link, socket, messages, post, styles } = page();
  assert.equal(socket.url, 'wss://desk/api/frame/sample/ws?ticket=secret');
  assert.deepEqual(messages, [{ t: 'peek-hello' }]);
  assert.equal(link.capabilities, null);
  const caps = { t: 'peek-capabilities', version: 1, client: 'hosted', features: ['theme'] };
  post(caps, {});
  post({ ...caps, version: 2 });
  assert.equal(link.capabilities, null);
  post(caps);
  assert.deepEqual(link.capabilities, { client: 'hosted', features: ['theme'] });
  post({ t: 'theme', vars: { '--ink': 'red', color: 'bad' } });
  assert.deepEqual(styles, { '--ink': 'red' });
  link.close();
  post({ t: 'theme', vars: { '--ink': 'blue' } });
  assert.equal(styles['--ink'], 'red');
});

test('concurrent calls resolve by ref, with subscriptions and legacy messages kept separate', async () => {
  const events = [], legacy = [];
  const { link, socket } = page({ onJson: m => legacy.push(m.t) });
  const off = link.subscribe('progress', m => events.push(m.done));
  const a = link.call('add', 2), b = link.query('download', 'today');
  const [first, second] = socket.sent;
  assert.deepEqual(first.do, { t: 'add', args: 2 });
  assert.deepEqual(second.query, { t: 'download', args: 'today' });
  socket.receive({ t: 'file', url: '/result', ref: second.ref });
  socket.receive({ t: 'progress', done: 1 });
  off();
  socket.receive({ t: 'progress', done: 2 });
  socket.receive({ t: 'result', value: 42, ref: first.ref });
  assert.equal(await a, 42);
  assert.equal((await b).url, '/result');
  assert.deepEqual(events, [1]);
  assert.deepEqual(legacy, ['progress', 'progress']);
  const denied = link.call('delete');
  socket.receive({ t: 'error', ref: socket.sent.at(-1).ref, why: 'view-only' });
  await assert.rejects(denied, /view-only/);
  link.close();
});

test('timeouts, cancellation and disconnect reject without replaying writes', async () => {
  const files = [];
  const { link, socket, sockets, messages } = page({ onFile: file => files.push(file) });
  await assert.rejects(link.request({ t: 'read' }, { timeoutMs: 1 }), /timed out/);
  socket.receive({ t: 'file', ref: socket.sent[0].ref, url: '/late' });
  assert.deepEqual(files, []);
  const controller = new AbortController();
  const request = link.request({ t: 'read' }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  const write = link.call('increment');
  socket.close(1012);
  await assert.rejects(write, /Disconnected/);
  await assert.rejects(link.call('again'), /Disconnected/);
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(sockets.length, 2);
  assert.deepEqual(sockets[1].sent, []);
  const read = link.query('read');
  sockets[1].close(4403);
  await assert.rejects(read, /Disconnected/);
  assert.deepEqual(messages.at(-1), { t: 'renew-ticket' });
  link.close();
});
