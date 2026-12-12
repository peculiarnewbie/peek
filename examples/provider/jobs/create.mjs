// Package the example and the same local helpers that peek plugin init ships.
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const dir = process.argv[2] ?? 'jobs';
await mkdir(dir); // Refuse to modify an existing folder.
await mkdir(join(dir, 'page'));
for (const file of ['peek.mjs', 'peek.d.mts', 'page.d.ts']) {
  await copyFile(new URL('../../../sdk/' + file, import.meta.url), join(dir, file));
}
for (const file of ['provider.mjs', 'page/index.html']) {
  await copyFile(new URL(file, import.meta.url), join(dir, file));
}
const manifest = {
  name: 'jobs', manifest_version: 1, provider_protocol: 1, version: '0.1.0',
  description: 'Try app routes and toolbar shortcuts with a sample job queue.',
  run: ['node', 'provider.mjs'], needs: ['node'],
  settings: { label: { kind: 'text', label: 'Queue title', default: 'Sample jobs' } },
};
await writeFile(join(dir, 'peek-plugin.json'), JSON.stringify(manifest, null, 2) + '\n');
