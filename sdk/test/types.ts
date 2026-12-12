/// <reference path="../page.d.ts" />
import { connect, type FileOffer } from '/p/_sdk.js';
import { definePlugin, text, button, offer } from '../peek.mjs';

const link = connect<
  { progress: { percent: number } },
  { add: (amount: number) => number; reset: () => void },
  { report: (id: string) => FileOffer }
>();
const unsubscribe = link.subscribe('progress', event => event.percent.toFixed());
unsubscribe();
const count: number = await link.call('add', 2, { timeoutMs: 1000 });
await link.call('reset');
const file: FileOffer = await link.query('report', 'today');
const result = await link.request<{ ok: boolean }>({ t: 'status' });
// @ts-expect-error Only actions can be called.
await link.call('report', 'yesterday');
// @ts-expect-error Actions check argument types.
await link.call('add', '2');
// @ts-expect-error Subscribe only to declared events.
link.subscribe('missing', () => {});

await definePlugin({
  card: () => [text(count), button('Add one', 'add', 1)],
  stats: () => ({ items: [text(result.ok)], again: 1 }),
  app: { snapshot: () => ({ t: 'progress', percent: 25 }) },
  queries: { report: () => offer('/data/report', file.name) },
  actions: { add: n => typeof n === 'number' && count + n },
  onScreen(state) { state satisfies 'active' | 'idle'; },
});
