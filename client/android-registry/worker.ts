import { Buffer } from 'node:buffer';
import { createHash, timingSafeEqual, verify } from 'node:crypto';
import { landing } from './landing.ts';

export type Artifact = { version: number; size: number; sha256: string };
export type Release =
  | { scope: 'dev.peek.preview/hosted/1'; apk: Artifact; viewer: Artifact }
  | { scope: 'dev.peek.mobile/native/1' | 'dev.peek.hosted/hosted/1'; apk: Artifact; name: string; certificate: string };

const preview = 'release.json';
const native = 'native.json';
const hosted = 'hosted.json';
const certificate = 'fc89805e98dfdbfc77db09616a3868b48aee646cc3488f3cf052cd16b7c6dfa8';
type Pointer = typeof preview | typeof native | typeof hosted;
const apkName = (pointer: Pointer, version: number) =>
  (pointer === native ? 'peek-android-' : pointer === hosted ? 'peek-hosted-' : 'peek-') + version + '.apk';

const prefix = '/android/';
const maxViewer = 2 * 1024 * 1024;
const maxApk = 8 * 1024 * 1024;
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
};

function problem(status: number, message: string) {
  return new Response(message, { status, headers });
}

function valid(item: Artifact, limit: number) {
  return item && Number.isInteger(item.version) && item.version > 0 && item.version <= 2100000000 &&
    Number.isInteger(item.size) && item.size > 0 && item.size <= limit &&
    typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256);
}

// This is the exact UTF-8 string verified by Android, including its field order.
function checked(raw: string, env: Env, pointer: Pointer): Release | null {
  const key = pointer === preview ? env.PUBLIC_KEY : env.NATIVE_KEY;
  try {
    if (Buffer.byteLength(raw) > 8192) return null;
    const { body, signature } = JSON.parse(raw);
    if (typeof body !== 'string' || typeof signature !== 'string' ||
        !verify('sha256', Buffer.from(body), { key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' },
          Buffer.from(signature, 'base64'))) return null;
    const release: Release = JSON.parse(body);
    if (!valid(release.apk, maxApk)) return null;
    if (pointer !== preview) {
      const scope = pointer === hosted ? 'dev.peek.hosted/hosted/1' : 'dev.peek.mobile/native/1';
      return release.scope === scope && !('viewer' in release) &&
        typeof release.name === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(release.name) &&
        release.certificate === certificate
        ? release : null;
    }
    return release.scope === 'dev.peek.preview/hosted/1' && valid(release.viewer, maxViewer) ? release : null;
  } catch { return null; }
}

async function latest(env: Env, pointer: Pointer) {
  const object = await env.RELEASES.get(pointer);
  if (!object) return null;
  const raw = await object.text();
  const release = checked(raw, env, pointer);
  if (!release) throw new Error('Invalid stored release');
  return { raw, release, etag: object.etag };
}

function authorized(request: Request, secret: string) {
  if (!secret) return false;
  const expected = Buffer.from('Bearer ' + secret);
  const received = Buffer.from(request.headers.get('authorization') ?? '');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function retained(before: Artifact, after: Artifact) {
  return after.version > before.version ||
    (before.version === after.version && before.sha256 === after.sha256 && before.size === after.size);
}

async function immutable(bucket: R2Bucket, key: string, item: Artifact, bytes: ArrayBuffer) {
  const existing = await bucket.head(key);
  if (existing) return existing.size === item.size && existing.checksums.toJSON().sha256 === item.sha256;
  return !!await bucket.put(key, bytes, { sha256: item.sha256, onlyIf: new Headers({ 'If-None-Match': '*' }) });
}

async function publish(request: Request, env: Env, pointer: Pointer) {
  if (!authorized(request, env.PUBLISH_TOKEN)) return problem(401, 'Unauthorized');
  const size = Number(request.headers.get('content-length'));
  if (!size || size > maxViewer + maxApk + 16384) return problem(413, 'Invalid release size');
  const form = await request.formData().catch(() => null);
  const raw = form?.get('manifest');
  const release = typeof raw === 'string' && checked(raw, env, pointer);
  if (!release) return problem(400, 'Invalid signed manifest');
  const current = await latest(env, pointer);
  if (current && (!retained(current.release.apk, release.apk) ||
      ('viewer' in current.release && (!('viewer' in release) || !retained(current.release.viewer, release.viewer)))))
    return problem(409, 'A published version cannot be replaced or downgraded');

  const files = [];
  for (const kind of ['apk', 'viewer'] as const) {
    const file = form?.get(kind);
    const item = kind === 'apk' ? release.apk : 'viewer' in release ? release.viewer : null;
    if (!item) {
      if (file != null) return problem(400, 'Unexpected viewer');
      continue;
    }
    if (!file || typeof file === 'string' || file.size !== item.size) return problem(400, 'Wrong size for ' + kind);
    const bytes = await file.arrayBuffer();
    if (createHash('sha256').update(new Uint8Array(bytes)).digest('hex') !== item.sha256)
      return problem(400, 'Wrong checksum for ' + kind);
    const key = kind === 'apk' ? apkName(pointer, item.version) : `viewer-${item.version}.html`;
    files.push({ key, item, bytes });
  }

  for (const { key, item, bytes } of files) {
    if (!await immutable(env.RELEASES, key, item, bytes)) return problem(409, 'Artifact conflict for ' + key);
  }
  // Two publishers may race. Only the one that observed this pointer can advance it.
  const onlyIf = current ? { etagMatches: current.etag } : new Headers({ 'If-None-Match': '*' });
  if (!await env.RELEASES.put(pointer, raw as string, { onlyIf })) return problem(409, 'Release changed. Retry.');
  return Response.json({ apk: release.apk.version, viewer: 'viewer' in release ? release.viewer.version : undefined }, { headers });
}

async function serve(request: Request, env: Env) {
  const path = new URL(request.url).pathname;
  if (path === '/.well-known/assetlinks.json') {
    if (!['GET', 'HEAD'].includes(request.method)) return problem(405, 'Method not allowed');
    const links = [{
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: 'dev.peek.hosted',
        sha256_cert_fingerprints: [certificate.toUpperCase().match(/../g)!.join(':')] },
    }];
    return new Response(request.method === 'HEAD' ? null : JSON.stringify(links), {
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  }
  if (!path.startsWith(prefix)) return problem(404, 'Not found');
  const name = path.slice(prefix.length);
  if (request.method === 'PUT' && name === 'publish') return publish(request, env, preview);
  if (request.method === 'PUT' && name === 'publish-hosted') return publish(request, env, hosted);
  if (request.method === 'PUT' && name === 'publish-native') return publish(request, env, native);
  if (!['GET', 'HEAD'].includes(request.method)) return problem(405, 'Method not allowed');
  const head = request.method === 'HEAD';
  if (/^(peek-(?:android-|hosted-)?[1-9]\d{0,9}\.apk|viewer-[1-9]\d{0,9}\.html)$/.test(name)) {
    const object = await env.RELEASES.get(name);
    if (!object) return problem(404, 'Unknown file');
    // Never run downloaded viewer HTML in the origin that holds real browser pairings.
    return new Response(head ? null : object.body, { headers: {
      ...headers,
      'Content-Type': name.endsWith('.apk') ? 'application/vnd.android.package-archive' : 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="' + name + '"',
      'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
      'Cache-Control': 'public, max-age=31536000, immutable, no-transform',
      'Content-Length': String(object.size),
      'ETag': object.httpEtag,
    } });
  }
  if (!['', 'apk', 'preview', 'native', preview, native, hosted].includes(name)) return problem(404, 'Not found');
  let pointer: Pointer = name === 'preview' || name === preview ? preview :
    name === 'native' || name === native ? native : hosted;
  let current = await latest(env, pointer);
  // Existing downloads remain primary until a signed hosted release is available.
  if (!current && (name === '' || name === 'apk')) {
    pointer = native;
    current = await latest(env, pointer);
    if (!current) {
      pointer = preview;
      current = await latest(env, pointer);
    }
  }
  if (!current) return problem(404, 'No release has been published yet.');
  if (name === 'apk') return new Response(null, { status: 302, headers: {
    ...headers, Location: prefix + apkName(pointer, current.release.apk.version),
  } });
  const json = name === pointer;
  const body = json ? current.raw : landing(current.release);
  return new Response(head ? null : body, { headers: {
    ...headers, 'Content-Type': (json ? 'application/json' : 'text/html') + '; charset=utf-8',
  } });
}

export default {
  async fetch(request: Request, env: Env) {
    try { return await serve(request, env); }
    catch { return problem(503, 'Registry unavailable'); }
  },
};
