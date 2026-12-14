import { afterAll, beforeEach, expect, test } from 'bun:test';
import type { Machine } from '../src/hosted';

const desk: Machine = {
  id: 'first', name: 'Desk', host: 'desk.example.test', token: 'secret', added: 1,
  providers: [
    { name: 'files', frame: true }, { name: 'jobs', places: ['toolbar', 'page'] },
    { name: 'plugins', frame: true }, { name: '../bad', frame: true },
    { name: 'off', frame: true }, { name: 'missing', frame: true },
  ],
  plugins: {
    at: 1, viewOnly: false, remoteInstall: false,
    items: [
      { name: 'off', on: false, kind: 'a plugin', description: '' },
      { name: 'missing', on: true, missing: ['tool'], kind: 'a plugin', description: '' },
    ],
  },
};
const laptop: Machine = { id: 'second', name: 'Laptop', host: 'book.example.test', token: 'other', added: 2 };
const saved = new Map<string, string>();
const original = { localStorage: globalThis.localStorage, location: globalThis.location };
Object.assign(globalThis, {
  location: { pathname: '/' },
  localStorage: {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  },
});
afterAll(() => { Object.assign(globalThis, original); });

beforeEach(() => {
  saved.clear();
  saved.set('peek-machines', JSON.stringify([desk, laptop]));
});

// Read the persisted choices just as a new app window would.
let session = 0;
const open = (): Promise<typeof import('../src/hosted')> => import(`../src/hosted.ts?launcher=${++session}`);

test('only exact launcher queries can select a saved destination', async () => {
  saved.set('peek-favorite', 'first/files/Path_42-x');
  saved.set('peek-shortcut-a', 'second');
  saved.set('peek-shortcut-b', 'first/files');
  const { launcherPath } = await open();
  expect(launcherPath('?favorite')).toBe('/screen/desk/files/Path_42-x');
  expect(launcherPath('?shortcut=a')).toBe('/screen/book');
  expect(launcherPath('?shortcut=b')).toBe('/screen/desk/files');
  for (const query of ['', '?favorite=', '?shortcut=A', '?shortcut=first', '?shortcut=a&shortcut=b',
    '?shortcut=%61', '?favorite&shortcut=a', '?shortcut=b&host=desk']) {
    expect(launcherPath(query)).toBe('/');
  }
});

test('the star and slots persist independently, with Machines as the default', async () => {
  const h = await open();
  for (const query of ['?favorite', '?shortcut=a', '?shortcut=b']) expect(h.launcherPath(query)).toBe('/');
  h.setFavorite('first', 'files', 'dir_42');
  h.setShortcut('a', 'first/files');
  h.setShortcut('b', 'second');
  expect(saved.get('peek-favorite')).toBe('first/files/dir_42');
  expect(saved.get('peek-shortcut-a')).toBe('first/files');
  expect(saved.get('peek-shortcut-b')).toBe('second');
  const reopened = await open();
  expect(reopened.launcherPath('?favorite')).toBe('/screen/desk/files/dir_42');
  reopened.setShortcut('a', '');
  reopened.setFavorite('second');
  expect(reopened.launcherPath('?shortcut=a')).toBe('/');
  expect(reopened.launcherPath('?favorite')).toBe('/screen/book');
  reopened.setFavorite(null);
  expect(saved.has('peek-favorite')).toBe(false);
  expect(saved.has('peek-shortcut-a')).toBe(false);
  expect(reopened.launcherPath('?shortcut=b')).toBe('/screen/book');
});

test('only cached app pages can be assigned, with no reachability check', async () => {
  const h = await open();
  expect(h.shortcutApps(desk)).toEqual(['files']);
  expect(h.shortcutApps(laptop)).toEqual([]);
  h.setShortcut('a', 'first');
  for (const key of ['unknown', 'first/jobs', 'first/plugins', 'first/../bad', 'first/off', 'first/missing',
    'first/files/route', 'first/files/', 'second/files', 'first/', 'https://example.test']) {
    h.setShortcut('a', key);
    expect(h.shortcut('a')).toBe('first');
  }
});

test('invalid stored destinations and unavailable pages fall back to Machines', async () => {
  saved.set('peek-shortcut-a', 'first/files/route');
  saved.set('peek-shortcut-b', 'unknown');
  saved.set('peek-favorite', 'first/../bad');
  const h = await open();
  for (const query of ['?favorite', '?shortcut=a', '?shortcut=b']) expect(h.launcherPath(query)).toBe('/');
  h.setShortcut('a', 'first/files');
  h.updateMachine('first', { providers: [] });
  expect(h.launcherPath('?shortcut=a')).toBe('/');
  h.updateMachine('first', { providers: desk.providers, host: 'new.example.test' });
  expect(h.launcherPath('?shortcut=a')).toBe('/screen/new/files');
  h.setFavorite('second', 'files', 'route');
  expect(h.launcherPath('?favorite')).toBe('/screen/book/files/route');
});

test('forgetting a machine clears only its own launchers, even with matching host slugs', async () => {
  const h = await open();
  h.updateMachine('second', { host: 'desk.other.test' });
  h.setFavorite('first');
  h.setShortcut('a', 'first/files');
  h.setShortcut('b', 'second');
  expect(h.launcherPath('?shortcut=a')).toBe('/screen/first/files');
  expect(h.launcherPath('?shortcut=b')).toBe('/screen/second');
  h.forget('first');
  expect(saved.has('peek-favorite')).toBe(false);
  expect(saved.has('peek-shortcut-a')).toBe(false);
  expect(h.launcherPath('?shortcut=a')).toBe('/');
  expect(h.launcherPath('?shortcut=b')).toBe('/screen/desk');
});

test('a renamed host cannot redirect a saved shortcut to a different paired machine', async () => {
  const h = await open();
  h.setShortcut('a', 'second');
  h.updateMachine('second', { host: 'first.example.test' });
  expect(h.launcherPath('?shortcut=a')).toBe('/');
  h.updateMachine('second', { host: 'laptop.example.test' });
  expect(h.launcherPath('?shortcut=a')).toBe('/screen/laptop');
});
