import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { Machine } from '../src/hosted';
import { clean, validThumbnail } from '../src/view-model';

const desk: Machine = {
  id: 'desk', name: 'Desk', host: 'desk.test', token: 'first', added: 1,
  providers: [{ name: 'jobs', places: ['card'] }],
};
const laptop = { ...desk, id: 'laptop', host: 'laptop.test' };
const machines = [desk, laptop];
const reach = { desk: 'up', laptop: 'up' };
const updates: Partial<Machine>[] = [];
const saved = new Map<string, string>();
const original = { fetch: globalThis.fetch, document: globalThis.document, localStorage: globalThis.localStorage };
mock.module('../src/hosted', () => ({
  machines: () => machines, reach, updateMachine: (_id: string, patch: Partial<Machine>) => updates.push(patch),
  about: async () => null, learn: () => {},
  // Named for connection-recovery.test.ts: the first file to mock a module sets its exports for the run.
  BLOCKED_HELP: '', HOSTED: false, current: () => null, localAccess: () => 'granted', requestRepair: () => {},
}));
Object.assign(globalThis, {
  document: { hidden: true },
  localStorage: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) },
});
const { cardItems, cardReport, dropCards, dropPages, dropProviderCard, fromProvider, pages, press, refreshCards, watchCards } = await import('../src/views');

const { refreshPlugins, clearPendingPlugins, canOpen, canRestart, health, offers, fetchTo, pluginError } = await import('../src/plugins');
let stop: () => void;
const requests: { url: string; body: Record<string, unknown>; reply: (answer: object) => void }[] = [];
const view = (text: string, again?: number) => ({ t: 'view', place: 'card', view: { items: [{ kind: 'text', text }] }, again });
const jpeg = (width: number, height: number) => btoa(String.fromCharCode(...Uint8Array.from([
  0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3,
  1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9,
])));
beforeEach(() => {
  requests.length = updates.length = 0;
  stop = watchCards(null);
  globalThis.fetch = ((url: string, init: RequestInit) => new Promise<Response>(resolve => {
    requests.push({ url, body: JSON.parse(String(init.body)), reply: answer => resolve(Response.json(answer)) });
  })) as typeof fetch;
});
afterEach(() => {
  stop();
  globalThis.fetch = original.fetch;
  Object.assign(document, { hidden: true });
  for (const m of machines) { dropCards(m.id); clearPendingPlugins(m.id); }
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

test('an older card reply or error after invalidation cannot replace a newer snapshot', async () => {
  refreshCards(desk);
  dropProviderCard(desk.id, 'jobs');
  refreshCards(desk);
  dropProviderCard(desk.id, 'jobs');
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

test('a scheduled refresh reads just the requesting card and coalesces overlapping probes', async () => {
  Object.assign(document, { hidden: false });
  for (const m of machines) {
    const both = { ...m, providers: [...m.providers!, { name: 'stats', places: ['card'] }] };
    refreshCards(both);
    refreshCards(both);
  }
  expect(requests).toHaveLength(4);
  requests.forEach((r, i) => r.reply(view('live', i === 0 ? 1 : 60)));
  await Bun.sleep(1100);
  expect(requests.slice(4).map(r => r.url)).toEqual(['https://desk.test/api/provider/jobs']);
  expect(cardItems(desk, 'jobs').map(i => i.provider)).toEqual(['jobs']);
  requests[4].reply(view('again'));
});

test('changed records invalidate only same-provider peer consumers', async () => {
  Object.assign(document, { hidden: false });
  laptop.providers = [{ name: 'jobs', places: ['card'], peers: true }];
  try {
    refreshCards(desk);
    requests[0].reply({ ...view('saved'), record: { state: 'active' } });
    await Bun.sleep(1100);
    expect(requests.slice(1).map(r => r.url)).toEqual(['https://laptop.test/api/provider/jobs']);
    requests[1].reply(view('updated'));
  } finally { laptop.providers = desk.providers; }
});

test('leaving the comparison cancels queued refreshes and rejects late responses', async () => {
  Object.assign(document, { hidden: false });
  stop();
  stop = watchCards('jobs');
  refreshCards({ ...desk, providers: [...desk.providers!, { name: 'stats', places: ['card'] }] });
  refreshCards(laptop);
  expect(requests).toHaveLength(2);
  requests[0].reply(view('queued', 1));
  await Bun.sleep(0);
  stop();
  requests[1].reply(view('late', 1));
  refreshCards(laptop);
  await Bun.sleep(1100);
  expect(requests).toHaveLength(2);
  expect(cardItems(laptop)).toEqual([]);
  expect(cardReport(desk.id, 'jobs')).toBeUndefined();
});

test('quiet cards have a successful timestamp, distinct from a failed read', async () => {
  refreshCards(desk);
  refreshCards(laptop);
  requests[0].reply({ t: 'view', view: { items: [] } });
  requests[1].reply({ t: 'error', why: 'not ready' });
  await Bun.sleep(0);
  expect(cardReport(desk.id, 'jobs')).toEqual({ at: expect.any(Number), failed: false });
  expect(cardReport(laptop.id, 'jobs')?.failed).toBe(true);
  expect(cardItems(desk)).toEqual([]);
});

test('thumbnail items are bounded, live-only and hidden after disconnect', async () => {
  const item = { kind: 'thumbnail', jpeg: jpeg(320, 200), alt: 'Desk preview' };
  expect(validThumbnail(item)).toBe(true);
  expect(validThumbnail({ ...item, jpeg: jpeg(321, 200) })).toBe(false);
  expect(validThumbnail({ ...item, jpeg: jpeg(320, 201) })).toBe(false);
  expect(validThumbnail({ ...item, jpeg: item.jpeg.slice(0, -1) })).toBe(false);
  expect(validThumbnail({ ...item, jpeg: 'AAAA'.repeat(12289) })).toBe(false);
  expect(validThumbnail({ ...item, jpeg: 'https://example.org/image.jpg' })).toBe(false);
  expect(clean({ items: [item] }).items).toEqual([item]);

  refreshCards(desk);
  requests[0].reply({ t: 'view', view: { items: [item] }, record: { preview: item, state: 'ready' } });
  await Bun.sleep(0);
  expect(cardItems(desk).map(s => s.item)).toEqual([item]);
  expect(saved.get('peek-cards')).not.toContain(item.jpeg);
  expect(JSON.stringify(updates)).not.toContain(item.jpeg);

  reach.desk = 'down';
  expect(cardItems(desk)).toEqual([]);
  reach.desk = 'up';
  stop();
  stop = watchCards(null);
  expect(cardItems(desk)).toEqual([]);
});

const plugin = { name: 'jobs', kind: 'a plugin', description: 'Jobs', on: true };
const machine = { ...desk, providers: [{ name: 'jobs', frame: true }],
  plugins: { items: [plugin], viewOnly: false, remoteInstall: false, at: 1 } };

test('health uses the live descriptor and runtime and keeps detailed responses out of inventory', async () => {
  const list = refreshPlugins(desk, true);
  expect(requests[0].body.summary).toBe(true);
  requests[0].reply({ t: 'list', items: [{ ...plugin, values: { secret: 'private' }, from: 'https://user:private@git.test/jobs',
    status: { running: true, ready: true, starts: 2, ended: 'exit code 1', log: ['private'] } }] });
  await list;
  await Bun.sleep(0);
  expect(JSON.stringify(updates)).not.toContain('private');
  expect(JSON.stringify(updates)).not.toContain('exit code');
  expect(health(machine, plugin)).toEqual({ label: 'Ready', starts: 2, ended: 'exit code 1' });
  expect(canOpen(machine, plugin)).toBe(true);
  expect(canOpen(desk, plugin)).toBe(false);
  expect(canOpen(machine, { ...plugin, on: false })).toBe(false);
  expect(canRestart(machine, plugin)).toBe(true);
  const viewer = { ...machine, plugins: { ...machine.plugins, viewOnly: true, remoteInstall: true } };
  expect(canOpen(viewer, plugin)).toBe(true);
  expect(canRestart(viewer, plugin)).toBe(false);
  expect(offers(viewer, plugin)).toEqual([]);
  const starting = refreshPlugins(desk, true);
  requests[1].reply({ t: 'list', items: [{ ...plugin, status: { running: true, ready: false } }] });
  await starting;
  await Bun.sleep(0);
  expect(health(machine, plugin).label).toBe('Starting');
  expect(canOpen(machine, plugin)).toBe(false);
  const denied = refreshPlugins(desk, true);
  requests[2].reply({ t: 'error', why: 'token' });
  await denied;
  await Bun.sleep(0);
  expect(canRestart(machine, plugin)).toBe(false);
  expect(offers(machine, plugin)).toEqual([]);
});

test('a different staged version cannot be installed as the advertised update', async () => {
  const result = fetchTo(machine, 'jobs-package', 'jobs', '2.0.0');
  requests[0].reply({ t: 'inspected', id: 'stage', name: 'jobs', version: '1.0.0' });
  await Bun.sleep(0);
  expect(requests.map(r => r.body.t)).toEqual(['inspect', 'list']);
  requests[1].reply({ t: 'list', items: [plugin] });
  await result;
  await Bun.sleep(0);
  expect(pluginError()).toContain('expected jobs 2.0.0');
});

test('update requires an ordered version and the same portable, non-linked source', () => {
  const column = { ...plugin, latest: { from: 'jobs', version: '2.0.0' } };
  const update = (version: string, from = 'jobs', linked = false) => {
    const items = [{ ...plugin, version, from, linked }];
    return offers({ ...machine, plugins: { ...machine.plugins, remoteInstall: true, items } }, column)
      .find(o => o.t === 'update');
  };
  expect(update('1.10.0')).toEqual({ t: 'update', source: 'jobs', version: '2.0.0' });
  expect(update('1.10.0', 'another-package')).toBeUndefined();
  expect(update('1.10.0', 'jobs', true)).toBeUndefined();
  expect(update('1.0.0-beta')).toBeUndefined();
  expect(update('stable')).toBeUndefined();
});

test('install from source requires confirmation and uses exactly the reviewed stage', async () => {
  const confirm = globalThis.confirm;
  const prompts: string[] = [];
  try {
    globalThis.confirm = question => { prompts.push(String(question)); return prompts.length === 2; };
    const inspected = { t: 'inspected', name: 'new-app', id: 'reviewed', runs: 'node index.js', version: '1.2' };
    const declined = fetchTo(machine, 'new-package');
    requests[0].reply(inspected);
    await declined;
    expect(requests).toHaveLength(1);
    expect(prompts[0]).toContain('Install new-app 1.2 on Desk');
    expect(prompts[0]).toContain('node index.js');
    const accepted = fetchTo(machine, 'new-package');
    requests[1].reply(inspected);
    await Bun.sleep(0);
    expect(requests[2].body).toMatchObject({ t: 'install', id: 'reviewed' });
    requests[2].reply({ t: 'ok' });
    await Bun.sleep(0);
    requests[3].reply({ t: 'list', items: [] });
    await accepted;
  } finally { globalThis.confirm = confirm; }
});

test('app links stay local, survive view cleanup, and never use the button transport', async () => {
  refreshCards(desk);
  const open = { kind: 'open', label: 'Inspect job', route: 'job-42' } as const;
  const items = [open, { ...open, about: laptop.id }, { ...open, route: '../other' }, { ...open, provider: 'other' },
    { ...open, do: { t: 'delete' } }, { ...open, label: '' }, { kind: 'meters', meters: [null] }, { kind: 'tiles', tiles: [{}] }];
  requests[0].reply({ t: 'view', place: 'card', view: { items } });
  fromProvider('jobs', { t: 'view', place: 'page', view: { items } });
  await Bun.sleep(0);
  expect(cardItems(desk).map(s => s.item)).toEqual([open]);
  expect(cardItems(laptop)).toEqual([]);
  expect(pages.jobs.items).toEqual([open]);
  await press(desk, cardItems(desk)[0]);
  expect(requests).toHaveLength(1);
});
