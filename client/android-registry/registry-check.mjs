import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const native = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const url = 'https://peek.peculiarnewbie.com/android/';
const token = 'test-token';
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  scriptPath: '.cloudflare/output/v0/workers/default/bundle/index.js',
  compatibilityDate: '2026-11-01',
  compatibilityFlags: ['nodejs_compat'],
  r2Buckets: ['RELEASES'],
  bindings: {
    NATIVE_KEY: native.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    PUBLIC_KEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), PUBLISH_TOKEN: token },
}));
const get = (name, method = 'GET') => mf.dispatchFetch(url + name, { method, redirect: 'manual' });
const item = (version, bytes) => ({ version, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });

async function put({ av = 1, vv = 1, apk = 'APK', viewer = 'js', wrongBytes, wrongSignature, scope, auth = token } = {}) {
  const body = JSON.stringify({ apk: item(av, apk), viewer: item(vv, viewer), scope: scope ?? 'dev.peek.preview/hosted/1' });
  const signature = sign('sha256', Buffer.from(body), privateKey).toString('base64');
  const form = new FormData();
  form.append('manifest', JSON.stringify({ body: wrongSignature ? body + ' ' : body, signature }));
  form.append('apk', new Blob([apk]), 'app.apk');
  form.append('viewer', new Blob([wrongBytes ?? viewer]), 'web.html');
  const req = new Request(url + 'publish', { method: 'PUT', body: form, headers: { authorization: 'Bearer ' + auth } });
  const res = await mf.dispatchFetch(req.url, { method: req.method, body: await req.arrayBuffer(), headers: Object.fromEntries(req.headers) });
  return { status: res.status, text: await res.text() };
}

before(async () => { await mf.ready; });
after(() => mf.dispose());

test('the initial registry is empty and rejects unauthorized, incompatible and damaged uploads', async () => {
  assert.equal((await get('')).status, 404);
  assert.equal((await put({ auth: 'not-allowed' })).status, 401);
  assert.equal((await put({ wrongSignature: true })).status, 400);
  assert.equal((await put({ scope: 'dev.peek.preview/usb/1' })).status, 400);
  assert.equal((await put({ wrongBytes: 'xx' })).status, 400);
  assert.equal((await get('peek-1.apk')).status, 404);
  assert.equal((await get('release.json')).status, 404);
});

test('a verified release is downloadable and its viewer cannot run on the PWA origin', async () => {
  const res = await put();
  assert.equal(res.status, 200, res.text);
  assert.match(await (await get('')).text(), /Signature verified/);
  const manifest = await get('release.json');
  assert.equal(manifest.headers.get('cache-control'), 'no-store');
  assert.equal(JSON.parse((await manifest.json()).body).apk.version, 1);
  assert.equal((await get('apk')).headers.get('location'), '/android/peek-1.apk');
  assert.equal(await (await get('peek-1.apk')).text(), 'APK');
  const viewer = await get('viewer-1.html');
  assert.equal(await viewer.text(), 'js');
  assert.match(viewer.headers.get('content-type'), /octet-stream/);
  assert.match(viewer.headers.get('content-security-policy'), /sandbox/);
  assert.match(viewer.headers.get('content-disposition'), /attachment/);
  assert.match(viewer.headers.get('cache-control'), /immutable/);
  assert.equal(await (await get('viewer-1.html', 'HEAD')).text(), '');
  assert.equal((await get('other-key')).status, 404);
  assert.equal((await get('release.json', 'DELETE')).status, 405);
});

test('versions advance independently and reject collisions, replay and changed bytes', async () => {
  assert.equal((await put({ viewer: 'zz' })).status, 409);
  const next = await put({ vv: 2, viewer: 'js2' });
  assert.equal(next.status, 200, next.text);
  assert.equal((await put()).status, 409);
  assert.equal((await put({ vv: 3, wrongBytes: 'xx' })).status, 400);
  assert.equal(JSON.parse((await (await get('release.json')).json()).body).viewer.version, 2);
  assert.equal(await (await get('viewer-1.html')).text(), 'js');
  assert.equal(await (await get('viewer-2.html')).text(), 'js2');
});

test('a corrupt stored manifest fails closed for every current-release URL', async () => {
  const bucket = await mf.getR2Bucket('RELEASES');
  const old = await (await get('release.json')).text();
  await bucket.put('release.json', '{"body":"corrupt"}');
  for (const path of ['', 'apk', 'release.json']) assert.equal((await get(path)).status, 503);
  await bucket.put('release.json', old);
});

async function putNative({ version = 1, bytes = 'mobile', upload = bytes, key = native.privateKey,
                           name = '0.1.0', viewer, scope = 'dev.peek.mobile/native/1', endpoint = 'publish-native' } = {}) {
  const body = JSON.stringify({ apk: item(version, bytes), scope, name, viewer,
    certificate: 'fc89805e98dfdbfc77db09616a3868b48aee646cc3488f3cf052cd16b7c6dfa8' });
  const signature = sign('sha256', Buffer.from(body), key).toString('base64');
  const form = new FormData();
  form.append('manifest', JSON.stringify({ body, signature }));
  form.append('apk', new Blob([upload]), 'app.apk');
  const req = new Request(url + endpoint, { method: 'PUT', body: form, headers: { authorization: 'Bearer ' + token } });
  const res = await mf.dispatchFetch(req.url, { method: req.method, body: await req.arrayBuffer(), headers: Object.fromEntries(req.headers) });
  await res.text();
  return res.status;
}

test('native releases require a separate signer and cannot carry an HTML viewer', async () => {
  assert.equal(await putNative({ key: privateKey }), 400);
  assert.equal(await putNative({ upload: 'broken' }), 400);
  assert.equal(await putNative({ scope: 'dev.peek.preview/hosted/1' }), 400);
  assert.equal(await putNative({ viewer: item(1, 'x') }), 400);
  assert.equal(await putNative({ name: '<script>' }), 400);
  assert.equal((await get('native.json')).status, 404);
  assert.equal((await get('peek-android-1.apk')).status, 404);
});

test('native downloads are primary, immutable and isolated from the preview feed', async () => {
  const old = await (await get('release.json')).text();
  assert.equal(await putNative(), 200);
  assert.equal(await putNative(), 200);
  assert.equal(await putNative({ bytes: 'other' }), 409);
  assert.equal((await get('apk')).headers.get('location'), '/android/peek-android-1.apk');
  const page = await (await get('')).text();
  assert.match(page, /Peek for Android/);
  assert.match(page, /native.json/);
  assert.doesNotMatch(page, /USB test desktop/);
  assert.match(await (await get('preview')).text(), /USB test desktop/);
  assert.equal(await (await get('release.json')).text(), old);
  assert.equal(await (await get('peek-1.apk')).text(), 'APK');
  assert.equal(await (await get('peek-android-1.apk')).text(), 'mobile');
  assert.equal(await putNative({ version: 2 }), 200);
  assert.equal(await putNative(), 409);
  assert.equal(JSON.parse((await (await get('native.json')).json()).body).apk.version, 2);
  const bucket = await mf.getR2Bucket('RELEASES');
  const saved = await (await get('native.json')).text();
  await bucket.put('native.json', old);
  for (const path of ['', 'apk', 'native.json']) assert.equal((await get(path)).status, 503);
  assert.equal(await (await get('release.json')).text(), old);
  await bucket.put('native.json', saved);
});

test('separate hosted channel becomes primary only after a valid signed upload', async () => {
  const native = await (await get('native.json')).text();
  const preview = await (await get('release.json')).text();
  const hosted = { endpoint: 'publish-hosted', scope: 'dev.peek.hosted/hosted/1',
                   version: 2, name: '0.2.0', bytes: 'hosted' };
  assert.equal((await get('hosted.json')).status, 404);
  assert.equal(await putNative({ ...hosted, scope: 'dev.peek.mobile/native/1' }), 400);
  assert.equal(await putNative({ ...hosted, endpoint: 'publish-native' }), 400);
  assert.equal(await putNative({ ...hosted, key: privateKey }), 400);
  assert.equal(await putNative({ ...hosted, upload: 'altered' }), 400);
  assert.equal((await get('apk')).headers.get('location'), '/android/peek-android-2.apk');
  assert.equal(await putNative(hosted), 200);
  assert.equal(await putNative(hosted), 200);
  assert.equal(await putNative({ ...hosted, version: 1 }), 409);
  assert.equal(await putNative({ ...hosted, bytes: 'other' }), 409);
  assert.match(await (await get('')).text(), /Peek Hosted for Android/);
  assert.match(await (await get('native')).text(), /href="\/android\/peek-android-2.apk"/);
  assert.equal((await get('apk')).headers.get('location'), '/android/peek-hosted-2.apk');
  assert.equal(await (await get('peek-hosted-2.apk')).text(), 'hosted');
  assert.equal((await get('peek-hosted-2.apk', 'HEAD')).headers.get('content-length'), '6');
  assert.equal(await (await get('native.json')).text(), native);
  assert.equal(await (await get('release.json')).text(), preview);
  const bucket = await mf.getR2Bucket('RELEASES');
  await bucket.put('hosted.json', native);
  for (const path of ['', 'apk', 'hosted.json']) assert.equal((await get(path)).status, 503);
  assert.equal((await get('native')).status, 200);
});

test('Android links bind to both apps and the release cert, leaving other routes alone', async () => {
  const endpoint = new URL('/.well-known/assetlinks.json', url).href;
  const res = await mf.dispatchFetch(endpoint);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  const links = await res.json();
  assert.deepEqual(links.map(link => link.target.package_name), ['dev.peek.app', 'dev.peek.hosted']);
  for (const link of links) {
    assert.deepEqual(link.relation, ['delegate_permission/common.handle_all_urls']);
    assert.equal(link.target.sha256_cert_fingerprints[0].toLowerCase().replaceAll(':', ''),
      'fc89805e98dfdbfc77db09616a3868b48aee646cc3488f3cf052cd16b7c6dfa8');
  }
  assert.equal((await mf.dispatchFetch(endpoint + 'x')).status, 404);
  assert.equal((await mf.dispatchFetch(endpoint, { method: 'PUT' })).status, 405);
});

const appUrl = url + 'app/';
const auth = { authorization: 'Bearer ' + token };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const upload = (name, bytes, headers = {}) => mf.dispatchFetch(appUrl + name, { method: 'PUT', body: Buffer.from(bytes),
  headers: { ...auth, 'x-sha256': sha(bytes), ...headers } }).then(async res => { await res.text(); return res.status; });
function appManifest({ version = 4, apk = 'app4', patches = [], key = native.privateKey, ...more } = {}) {
  const body = JSON.stringify({ scope: 'dev.peek.app/app/1', name: '0.4.0', apk: item(version, apk), patches,
    certificate: 'fc89805e98dfdbfc77db09616a3868b48aee646cc3488f3cf052cd16b7c6dfa8', ...more });
  return JSON.stringify({ body, signature: sign('sha256', Buffer.from(body), key).toString('base64') });
}

test('Peek app: files first, then the signed manifest that names them', async () => {
  assert.equal((await get('app')).status, 404);
  const old = await get('solid');
  assert.deepEqual([old.status, old.headers.get('location')], [302, '/android/app']);
  assert.equal((await get('app.json')).status, 404);
  assert.equal(await upload('peek-app-4.apk', 'app4', { authorization: 'Bearer no' }), 401);
  assert.equal(await upload('peek-app-4.apk', 'app4', { 'x-sha256': sha('other') }), 400);
  assert.equal(await upload('peek-app-4.apk', 'app4', { 'x-sha256': '' }), 400);
  for (const name of ['peek-hosted-9.apk', 'hosted.json', 'peek-app-04.apk', 'x/peek-app-4.apk', ''])
    assert.equal(await upload(name, 'app4'), 404, name);
  assert.equal(await upload('app.json', appManifest()), 400, 'the APK is not there yet');
  assert.equal(await upload('peek-app-4.apk', 'app4'), 200);
  assert.equal(await upload('peek-app-4.apk', 'app4'), 200, 'a retry is fine');
  assert.equal(await upload('peek-app-4.apk', 'other'), 409);
  assert.equal((await get('app.json')).status, 404, 'no release until the manifest');
  for (const bad of [{ key: privateKey }, { scope: 'dev.peek.hosted/hosted/1' }, { certificate: sha('x') },
    { name: '<b>' }, { apk: 'other' }, { patches: null }])
    assert.equal(await upload('app.json', appManifest(bad)), 400, JSON.stringify(bad));
  assert.equal(await upload('app.json', appManifest()), 200);
  assert.equal(await (await get('peek-app-4.apk')).text(), 'app4');
  const page = await (await get('app')).text();
  assert.match(page, /Peek for Android/);
  assert.match(page, /href="\/android\/peek-app-4.apk"/);
});

test('Peek app: a patch is part of the release, and nothing goes backwards', async () => {
  const patch = { from: 4, fromSha256: sha('app4'), size: 2, sha256: sha('p5') };
  const next = { version: 5, apk: 'app5', name: '0.5.0', patches: [patch] };
  assert.equal(await upload('peek-app-5.apk', 'app5'), 200);
  assert.equal(await upload('app.json', appManifest(next)), 400, 'the patch is not there yet');
  assert.equal(await upload('peek-app-4-5.patch', 'p5'), 200);
  assert.equal(await upload('app.json', appManifest({ ...next, patches: [{ ...patch, from: 5 }] })), 400);
  assert.equal(await upload('app.json', appManifest({ ...next, patches: [{ ...patch, size: 6 }] })), 400);
  assert.equal(await upload('app.json', appManifest(next)), 200);
  assert.equal(await upload('app.json', appManifest(next)), 200, 'a retry is fine');
  assert.equal(await upload('app.json', appManifest()), 409);
  assert.equal(await (await get('peek-app-4-5.patch')).text(), 'p5');
  const manifest = await get('app.json');
  assert.equal(manifest.headers.get('cache-control'), 'no-store');
  assert.equal(JSON.parse((await manifest.json()).body).apk.version, 5);
  // The other channels do not notice.
  assert.equal((await get('native')).status, 200);
  const bucket = await mf.getR2Bucket('RELEASES');
  await bucket.put('app.json', await (await get('native.json')).text());
  for (const path of ['app', 'app.json']) assert.equal((await get(path)).status, 503);
});
