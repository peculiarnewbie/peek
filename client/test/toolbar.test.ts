import { afterAll, beforeEach, expect, test } from 'bun:test';
import type { Machine } from '../src/hosted';

const saved = new Map<string, string>();
const machine: Machine = {
  id: 'desk', name: 'Desk', host: 'desk.test', token: 'secret', added: 1,
  providers: [
    { name: 'jobs', places: ['toolbar'] },
    { name: 'cards-only', places: ['card'] },
  ],
};
const requests: { url: string; body: Record<string, unknown> }[] = [];

const storage = globalThis.localStorage;
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  },
});

const { forgetToolbar, invokeToolbar, isToolbarPinned, loadToolbar, pinnedProviders, setToolbarPinned, toolbarShortcuts, toolbarView } = await import('../src/toolbar');
const originalFetch = globalThis.fetch;

beforeEach(() => {
  requests.length = 0;
  forgetToolbar(machine.id);
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url, body });
    if (body.t === 'view') {
      return Response.json({
        t: 'view', place: 'toolbar', view: { items: [{ kind: 'button', label: 'Run job', do: { t: 'run', id: 2 }, icon: 'play' }] },
      });
    }
    return Response.json({ t: 'ok' });
  }) as typeof fetch;
});

afterAll(() => { Object.assign(globalThis, { fetch: originalFetch, localStorage: storage }); });

test('loads only providers advertising toolbar actions', async () => {
  await loadToolbar(machine);
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe('https://desk.test/api/provider/jobs');
  expect(requests[0].body).toEqual({ token: 'secret', t: 'view', place: 'toolbar' });
});

test('the desktop loader does not discover an unpinned action and drops it when unadvertised', async () => {
  setToolbarPinned(machine.id, 'jobs', false);
  await loadToolbar(machine, pinnedProviders(machine));
  expect(requests).toHaveLength(0);
  setToolbarPinned(machine.id, 'jobs', true);
  await loadToolbar(machine, pinnedProviders(machine));
  expect(toolbarShortcuts(machine)).toHaveLength(1);
  const changed = { ...machine, providers: [{ name: 'jobs', places: ['card'] }] };
  await loadToolbar(changed, pinnedProviders(changed));
  expect(toolbarShortcuts(changed)).toEqual([]);
});

test('pinning is per machine and invokes one explicit action', async () => {
  await loadToolbar(machine);
  setToolbarPinned(machine.id, 'jobs', true);
  expect(isToolbarPinned(machine.id, 'jobs')).toBe(true);
  expect(toolbarShortcuts(machine)[0]).toMatchObject({ provider: 'jobs', item: { label: 'Run job' } });
  await invokeToolbar(toolbarShortcuts(machine)[0], machine);
  expect(requests.find(request => request.body.t === 'do')?.body).toEqual({ token: 'secret', t: 'do', do: { t: 'run', id: 2 } });
  setToolbarPinned(machine.id, 'jobs', false);
});

test('a stale shortcut cannot act on a different current machine', async () => {
  await loadToolbar(machine);
  setToolbarPinned(machine.id, 'jobs', true);
  const shortcut = toolbarShortcuts(machine)[0];
  const shown = { ...machine, id: 'laptop', host: 'laptop.test', token: 'other' };
  await expect(invokeToolbar(shortcut, shown)).rejects.toThrow('no longer shown');
  expect(requests.every(request => request.body.t !== 'do')).toBe(true);
  setToolbarPinned(machine.id, 'jobs', false);
});

test('a removed provider cannot receive a stale toolbar click', async () => {
  await loadToolbar(machine);
  setToolbarPinned(machine.id, 'jobs', true);
  const shortcut = toolbarShortcuts(machine)[0];
  const removed = { ...machine, providers: [] };
  await expect(invokeToolbar(shortcut, removed)).rejects.toThrow('no longer available');
  expect(requests.every(request => request.body.t !== 'do')).toBe(true);
  setToolbarPinned(machine.id, 'jobs', false);
});

test('an older in-flight read cannot replace a newer toolbar snapshot', async () => {
  setToolbarPinned(machine.id, 'jobs', true);
  let resolveFirst!: (response: Response) => void;
  let resolveSecond!: (response: Response) => void;
  let call = 0;
  globalThis.fetch = (async () => new Promise<Response>(resolve => {
    if (call++ === 0) resolveFirst = resolve; else resolveSecond = resolve;
  })) as typeof fetch;
  const first = loadToolbar(machine, pinnedProviders(machine));
  await Bun.sleep(0);
  const second = loadToolbar(machine, pinnedProviders(machine));
  await Bun.sleep(0);
  resolveSecond(Response.json({ t: 'view', place: 'toolbar', view: { items: [{ kind: 'button', label: 'New', do: { t: 'new' } }] } }));
  await second;
  resolveFirst(Response.json({ t: 'view', place: 'toolbar', view: { items: [{ kind: 'button', label: 'Old', do: { t: 'old' } }] } }));
  await first;
  expect(toolbarShortcuts(machine)[0].item.label).toBe('New');
  setToolbarPinned(machine.id, 'jobs', false);
});

test('refreshing a pin preserves unpinned settings, and forgetting drops both', async () => {
  const desk = { ...machine, providers: [...machine.providers!, { name: 'extra', places: ['toolbar'] }] };
  await loadToolbar(desk);
  setToolbarPinned(desk.id, 'jobs', true);
  await loadToolbar(desk, pinnedProviders(desk));
  expect(toolbarView(desk, 'extra')?.item?.label).toBe('Run job');
  expect(requests).toHaveLength(3);
  expect(toolbarShortcuts(desk)).toHaveLength(1);
  forgetToolbar(desk.id);
  expect(isToolbarPinned(desk.id, 'jobs')).toBe(false);
  expect(toolbarView(desk, 'extra')).toBeUndefined();
});

test('a changed token, refreshed action or removed pin invalidates the old click', async () => {
  await loadToolbar(machine);
  setToolbarPinned(machine.id, 'jobs', true);
  const shortcut = toolbarShortcuts(machine)[0];
  const pairedAgain = { ...machine, token: 'second' };
  expect(toolbarShortcuts(pairedAgain)).toEqual([]);
  await expect(invokeToolbar(shortcut, pairedAgain)).rejects.toThrow('no longer available');
  setToolbarPinned(machine.id, 'jobs', false);
  await expect(invokeToolbar(shortcut, machine)).rejects.toThrow('no longer available');
  setToolbarPinned(machine.id, 'jobs', true);
  await loadToolbar(machine);
  await expect(invokeToolbar(shortcut, machine)).rejects.toThrow('no longer available');
  expect(requests.every(request => request.body.t !== 'do')).toBe(true);
});

test('malformed or peer actions are ignored and a disabled shortcut cannot be invoked', async () => {
  const button = { kind: 'button', label: 'Run', do: { t: 'run' } };
  const view = { items: [
    { ...button, first: { peer: 'laptop' } }, { ...button, disabled: true },
    { ...button, label: 'Unavailable', disabled: 'Empty', icon: 'https://image.test' },
  ] };
  setToolbarPinned(machine.id, 'jobs', true);
  for (const place of ['card', 'toolbar']) {
    globalThis.fetch = (async () => Response.json({ t: 'view', place, view })) as typeof fetch;
    await loadToolbar(machine);
    if (place === 'card') expect(toolbarShortcuts(machine)).toEqual([]);
  }
  const shortcut = toolbarShortcuts(machine)[0];
  expect(shortcut.item.label).toBe('Unavailable');
  expect(shortcut.item.icon).toBeUndefined();
  await expect(invokeToolbar(shortcut, machine)).rejects.toThrow('no longer available');
});

test('two clicks while an action is pending send it once', async () => {
  setToolbarPinned(machine.id, 'jobs', true);
  await loadToolbar(machine);
  const shortcut = toolbarShortcuts(machine)[0];
  await Promise.all([invokeToolbar(shortcut, machine), invokeToolbar(shortcut, machine)]);
  expect(requests.filter(r => r.body.t === 'do')).toHaveLength(1);
});

test('a read during a write cannot prevent the post-action refresh', async () => {
  setToolbarPinned(machine.id, 'jobs', true);
  await loadToolbar(machine);
  const shortcut = toolbarShortcuts(machine)[0];
  let finish!: (response: Response) => void;
  let label = 'Before';
  globalThis.fetch = (async (_url, init) => {
    if (JSON.parse(String(init?.body)).t === 'do') return new Promise<Response>(resolve => { finish = resolve; });
    return Response.json({ t: 'view', place: 'toolbar', view: { items: [{ kind: 'button', label, do: { t: 'run' } }] } });
  }) as typeof fetch;
  const action = invokeToolbar(shortcut, machine);
  await loadToolbar(machine);
  label = 'After';
  finish(Response.json({ t: 'ok' }));
  await action;
  expect(toolbarShortcuts(machine)[0].item.label).toBe('After');
});
