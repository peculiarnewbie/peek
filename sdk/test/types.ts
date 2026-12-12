/// <reference path="../page.d.ts" />
import { connect, type FileOffer } from '/p/_sdk.js';
import { definePlugin, text, button, openApp, offer, refresh, publishBinary } from '../peek.mjs';

const link = connect<
  { progress: { percent: number } },
  { add: (amount: number) => number; reset: () => void },
  { report: (id: string) => FileOffer }
>({
  onContext({ route, visible, viewOnly }) {
    if (visible && viewOnly === false) route?.toLowerCase();
  },
});
link.setRoute('active', { replace: true });
link.setRoute(null);
link.openSettings();
link.returnToScreen();
// @ts-expect-error Navigation only accepts an opaque route or null.
link.setRoute({ url: 'other' });
const unsubscribe = link.subscribe('progress', event => event.percent.toFixed());
unsubscribe();
const count: number = await link.call('add', 2, { timeoutMs: 1000 });
await link.call('reset');
const file: FileOffer = await link.query('report', 'today');
const result = await link.request<{ ok: boolean }>({ t: 'status' });
await link.invokeMachine('handle', null, { file: new File([], 'test.txt') });
await publishBinary(new Uint8Array([1]));
await publishBinary(() => new Uint8Array([2]));
await publishBinary(async () => new Uint8Array([3]));
// @ts-expect-error Only actions can be called.
await link.call('report', 'yesterday');
// @ts-expect-error Actions check argument types.
await link.call('add', '2');
// @ts-expect-error Subscribe only to declared events.
link.subscribe('missing', () => {});

await definePlugin({
  card: () => [text(count), openApp('Counter', 'detail'), button('Add one', 'add', 1),
    { kind: 'thumbnail', jpeg: 'base64', alt: 'Preview' }],
  toolbar: () => [button('Add one', 'add', 1, { icon: 'plus', active: false })],
  remote: {
    contract: 'peek.jobs.v1',
    operations: {
      summary: { label: 'Queue totals', effect: 'read', run: () => ({ waiting: count }) },
      receive: { label: 'Save file', effect: 'write', file: true, run: (_, file) => file.size },
    },
  },
  stats: () => ({ items: [text(result.ok)], again: 1 }),
  app: {
    snapshot: () => ({ t: 'progress', percent: 25 }),
    onBinary: data => ({ t: 'got', bytes: data.byteLength }),
  },
  queries: { report: () => offer('/data/report', file.name) },
  actions: { add: n => typeof n === 'number' && count + n },
  onScreen(state) { state satisfies 'active' | 'idle'; return refresh(); },
});
