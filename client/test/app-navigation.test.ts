import { expect, test } from 'bun:test';
import { isRoute, pageNavigation, screenParts } from '../src/app-navigation';

test('the optional app route is a single bounded token, including in history and bookmarks', () => {
  expect(screenParts('/')).toEqual([]);
  expect(screenParts('/screen/desk')).toEqual(['desk']);
  expect(screenParts('/screen/desk/jobs%2Felsewhere')).toEqual([]);
  expect(screenParts('/screen/desk/jobs')).toEqual(['desk', 'jobs']);
  expect(screenParts('/screen/desk/jobs/job_42-A/')).toEqual(['desk', 'jobs', 'job_42-A']);
  expect(screenParts('/screen/desk/jobs/other/part')).toEqual(['desk', 'jobs']);
  expect(screenParts('/screen/desk/jobs/%2Fother')).toEqual(['desk', 'jobs']);
  expect(screenParts('/screen/desk/jobs//other')).toEqual(['desk', 'jobs']);
  expect(isRoute('a'.repeat(96))).toBe(true);
  for (const route of ['', '.', '..', '/', '../app', '%23', 'a?b', 'a#b', 'a'.repeat(97), true, undefined]) {
    expect(isRoute(route)).toBe(false);
    expect(pageNavigation({ t: 'peek-navigate', to: 'route', route, replace: false })).toBeNull();
  }
});

test('a page can only address its own route, its own settings or Screen', () => {
  const t = 'peek-navigate';
  expect(pageNavigation({ t, to: 'screen' })).toEqual({ to: 'screen' });
  expect(pageNavigation({ t, to: 'settings' })).toEqual({ to: 'settings' });
  for (const route of [null, 'queue']) {
    expect(pageNavigation({ t, to: 'route', route, replace: true })).toEqual({ to: 'route', route, replace: true });
  }
  for (const request of [null, {}, ['screen'], { t, to: 'settings', name: 'other' }, { t, to: 'screen', machine: 'elsewhere' },
    { t, to: 'route', route: 'ok', replace: 'true' }, { t, to: 'route', route: 'ok', replace: true, do: {} },
    { t, to: 'url', url: 'https://example.com' }]) {
    expect(pageNavigation(request)).toBeNull();
  }
});
