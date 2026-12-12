import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { Machine } from '../src/hosted';

const desk: Machine = {
  id: 'desk', name: 'Desk', host: 'desk.test', token: 'first', added: 1,
  providers: [{ name: 'jobs', places: ['card'] }],
};
const laptop = { ...desk, id: 'laptop', host: 'laptop.test' };
const machines = [desk, laptop];
const updates: Partial<Machine>[] = [];
const saved = new Map<string, string>();
const original = { fetch: globalThis.fetch, document: globalThis.document, localStorage: globalThis.localStorage };
mock.module('../src/hosted', () => ({
  machines: () => machines, reach: { desk: 'up', laptop: 'up' }, updateMachine: (_id: string, patch: Partial<Machine>) => updates.push(patch),
  about: () => {}, learn: () => {},
}));
Object.assign(globalThis, {
  document: { hidden: true },
  localStorage: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) },
});
const { cardItems, dropCards, dropPages, fromProvider, pages, press, refreshCards } = await import('../src/views');

const { refreshPlugins, clearPendingPlugins } = await import('../src/plugins');
const requests: { url: string; reply: (answer: object) => void }[] = [];
const view = (text: string, again?: number) => ({ t: 'view', place: 'card', view: { items: [{ kind: 'text', text }] }, again });
beforeEach(() => {
  requests.length = updates.length = 0;
  globalThis.fetch = ((url: string) => new Promise<Response>(resolve => {
    requests.push({ url, reply: answer => resolve(Response.json(answer)) });
  })) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original.fetch;
  for (const m of machines) dropCards(m.id);
  dropPages();
});
afterAll(() => { Object.assign(globalThis, original); mock.restore(); });

test('a forced plugin list supersedes a pending probe and forget invalidates the last one', async () => {
  const old = refreshPlugins(desk);
  const current = refreshPlugins(desk, true);
  requests[1].reply({ t: 'list', items: [{ name: 'jobs', on: true }] });
  await current;
  requests[0].reply({ t: 'list', items: [] });
  await old;
  const removed = refreshPlugins(desk, true);
  clearPendingPlugins(desk.id);
  requests[2].reply({ t: 'list', items: [] });
  await removed;
  expect(updates).toHaveLength(1);
  expect(updates[0].plugins?.items[0].name).toBe('jobs');
});

test('an older card reply or error cannot replace a newer snapshot', async () => {
  refreshCards(desk);
  refreshCards(desk);
  refreshCards(desk);
  requests[2].reply(view('current'));
  await Bun.sleep(0);
  requests[1].reply(view('stale'));
  requests[0].reply({ t: 'error', why: 'old error' });
  await Bun.sleep(0);
  expect(cardItems(desk).map(i => i.item)).toEqual(view('current').view.items);
  expect(saved.get('peek-cards')).toContain('current');
});

test('removing a provider or dropping a pairing invalidates even the first in-flight read', async () => {
  refreshCards(desk);
  refreshCards(laptop);
  refreshCards({ ...desk, providers: [] });
  dropCards(laptop.id);
  for (const r of requests) r.reply(view('removed'));
  await Bun.sleep(0);
  expect(cardItems(desk)).toEqual([]);
  expect(cardItems(laptop)).toEqual([]);
  expect(saved.get('peek-cards') ?? '').not.toContain('removed');
});

test('a button result wins over a read that began before the action', async () => {
  refreshCards(desk);
  const write = press(desk, { from: desk, provider: 'jobs', item: { kind: 'button', label: 'Run', do: {} } });
  refreshCards(desk);
  expect(requests).toHaveLength(2);
  requests[1].reply(view('running'));
  await write;
  requests[0].reply(view('idle'));
  await Bun.sleep(0);
  expect(cardItems(desk).map(i => i.item)).toEqual(view('running').view.items);
});

test('forgetting a pairing while a write is pending cannot repopulate its card', async () => {
  const write = press(desk, { from: desk, provider: 'jobs', item: { kind: 'button', label: 'Run', do: {} } });
  dropCards(desk.id);
  requests[0].reply(view('forgotten'));
  await write;
  expect(cardItems(desk)).toEqual([]);
  expect(saved.get('peek-cards') ?? '').not.toContain('forgotten');
});

test('Stats displays a provider refusal until its next view', async () => {
  fromProvider('jobs', { t: 'error', why: 'view-only' });
  await Bun.sleep(0);
  expect(pages.jobs.items).toEqual([{ kind: 'text', tone: 'error', text: 'view-only' }]);
  fromProvider('jobs', { ...view('ready'), place: 'page' });
  await Bun.sleep(0);
  expect(pages.jobs.items).toEqual(view('ready').view.items);
});
