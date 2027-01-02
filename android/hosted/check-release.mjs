// Verify an actual staged release through the built registry, entirely in local R2.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const root = new URL('../../client/android-registry/', import.meta.url);
process.chdir(fileURLToPath(root)); // Keep the CLI cache alongside the registry's other local files.
const { Miniflare, convertV4MiniflareOptions } = createRequire(root.href + 'package.json')('miniflare');
const local = new URL('../.local/', import.meta.url);
const raw = await readFile(new URL('hosted.json', local), 'utf8');
const release = JSON.parse(JSON.parse(raw).body);
const file = 'peek-hosted-' + release.apk.version + '.apk';
const apk = await readFile(new URL(file, local));
const config = await readFile(new URL('cloudflare.config.ts', root), 'utf8');
const key = config.match(/NATIVE_KEY: bindings.text\('([^']+)'\)/)[1];
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  scriptPath: fileURLToPath(new URL('.cloudflare/output/v0/workers/default/bundle/index.js', root)),
  compatibilityDate: '2026-11-01',
  compatibilityFlags: ['nodejs_compat'],
  r2Buckets: ['RELEASES'],
  bindings: { NATIVE_KEY: key, PUBLISH_TOKEN: 'local' },
}));
const site = 'https://peek.peculiarnewbie.com/android/';
async function upload(bytes) {
  const form = new FormData();
  form.append('manifest', raw);
  form.append('apk', new Blob([bytes]), file);
  const req = new Request(site + 'publish-hosted', {
    method: 'PUT', body: form, headers: { authorization: 'Bearer local' },
  });
  return mf.dispatchFetch(req.url, { method: req.method, body: await req.arrayBuffer(),
    headers: Object.fromEntries(req.headers) });
}
try {
  await mf.ready;
  const damaged = Buffer.from(apk);
  damaged[42] ^= 1;
  assert.equal((await upload(damaged)).status, 400);
  const result = await upload(apk);
  assert.equal(result.status, 200, await result.text());
  assert.equal(await (await mf.dispatchFetch(site + 'hosted.json')).text(), raw);
  const redirect = await mf.dispatchFetch(site + 'apk', { redirect: 'manual' });
  assert.equal(redirect.headers.get('location'), '/android/' + file);
  assert.deepEqual(Buffer.from(await (await mf.dispatchFetch(site + file)).arrayBuffer()), apk);
  assert.match(await (await mf.dispatchFetch(site)).text(), /Peek Hosted for Android/);
  console.log('Staged APK and manifest verified using the production public key in local R2.');
} finally {
  await mf.dispose();
}
