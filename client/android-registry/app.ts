// Peek itself: the app that runs the client natively. It is seven times the size of the others, so its
// files are streamed into the bucket one by one, and a signed manifest then makes them the release.
import { Buffer } from 'node:buffer';
import { verify } from 'node:crypto';
import { page } from './landing.ts';
import { authorized, certificate, headers, problem, valid, type Artifact } from './shared.ts';

type Patch = { from: number; fromSha256: string; size: number; sha256: string };
export type AppRelease = { scope: string; name: string; certificate: string; apk: Artifact; patches: Patch[] };

export const manifest = 'app.json';
export const appFile = /^peek-app-(?:[1-9]\d{0,9}\.apk|[1-9]\d{0,9}-[1-9]\d{0,9}\.patch)$/;
const maxApk = 90_000_000;
const digest = /^[a-f0-9]{64}$/;

// The app makes the same checks: android/solid/android/Release.java.
function checked(raw: string, env: Env): AppRelease | null {
  try {
    if (Buffer.byteLength(raw) > 8192) return null;
    const { body, signature } = JSON.parse(raw);
    if (typeof body !== 'string' || typeof signature !== 'string' ||
        !verify('sha256', Buffer.from(body), { key: Buffer.from(env.NATIVE_KEY, 'base64'), format: 'der', type: 'spki' },
          Buffer.from(signature, 'base64'))) return null;
    const release: AppRelease = JSON.parse(body);
    const { apk, patches } = release;
    return release.scope === 'dev.peek.app/app/1' && release.certificate === certificate &&
      typeof release.name === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(release.name) &&
      valid(apk, maxApk) && Array.isArray(patches) && patches.length <= 8 && patches.every(p =>
        valid({ version: p.from, size: p.size, sha256: p.sha256 }, apk.size - 1) && p.from < apk.version &&
        typeof p.fromSha256 === 'string' && digest.test(p.fromSha256))
      ? release : null;
  } catch { return null; }
}

export async function appRelease(env: Env) {
  const object = await env.RELEASES.get(manifest);
  if (!object) return null;
  const raw = await object.text();
  const release = checked(raw, env);
  if (!release) throw new Error('Invalid stored release');
  return { raw, release, etag: object.etag };
}

export async function publishApp(request: Request, env: Env, name: string) {
  if (!authorized(request, env.PUBLISH_TOKEN)) return problem(401, 'Unauthorized');
  if (name === manifest) return publishManifest(request, env);
  if (!appFile.test(name)) return problem(404, 'Not found');
  const size = Number(request.headers.get('content-length'));
  const sha256 = request.headers.get('x-sha256') ?? '';
  if (!request.body || !size || size > maxApk) return problem(413, 'Invalid file size');
  if (!digest.test(sha256)) return problem(400, 'Missing checksum');
  const existing = await env.RELEASES.head(name);
  if (existing) {
    return existing.size === size && existing.checksums.toJSON().sha256 === sha256
      ? new Response('Already there', { headers }) : problem(409, 'A published file cannot be replaced');
  }
  // R2 refuses the object when the bytes do not add up to the checksum.
  const put = await env.RELEASES.put(name, request.body, { sha256, onlyIf: new Headers({ 'If-None-Match': '*' }) })
    .catch(() => undefined);
  if (put === undefined) return problem(400, 'Wrong checksum');
  return put ? new Response('Stored', { headers }) : problem(409, 'A published file cannot be replaced');
}

async function publishManifest(request: Request, env: Env) {
  const raw = Number(request.headers.get('content-length')) <= 8192 ? await request.text() : '';
  const release = checked(raw, env);
  if (!release) return problem(400, 'Invalid signed manifest');
  const { apk, patches } = release;
  const current = await appRelease(env);
  const before = current?.release.apk;
  // The same APK may come again: a retry, or with more patches.
  if (before && apk.version <= before.version && !(apk.version === before.version && apk.sha256 === before.sha256))
    return problem(409, 'A published version cannot be replaced or downgraded');
  const files = [
    { key: `peek-app-${apk.version}.apk`, ...apk },
    ...patches.map(p => ({ key: `peek-app-${p.from}-${apk.version}.patch`, ...p })),
  ];
  for (const { key, size, sha256 } of files) {
    const stored = await env.RELEASES.head(key);
    if (!stored || stored.size !== size || stored.checksums.toJSON().sha256 !== sha256)
      return problem(400, 'Upload this file first: ' + key);
  }
  const onlyIf = current ? { etagMatches: current.etag } : new Headers({ 'If-None-Match': '*' });
  if (!await env.RELEASES.put(manifest, raw, { onlyIf })) return problem(409, 'Release changed. Retry.');
  return Response.json({ apk: apk.version, patches: patches.map(p => p.from) }, { headers });
}

export function appPage({ name, apk, certificate }: AppRelease) {
  return page({
    title: 'Peek for Android',
    intro: 'Peek’s own client, running natively instead of in a web view. It opens faster than Peek Hosted.',
    download: `peek-app-${apk.version}.apk`,
    size: `${(apk.size / 1e6).toFixed(0)} MB`,
    version: `Early access · ${name} · Build ${apk.version}`,
    checksums: `<small>APK</small><code>${apk.sha256}</code><small>Signing certificate</small><code>${certificate}</code>`,
    notes: `<p>Connect Tailscale on this device, then open a pairing link, scan its QR code or enter your machine’s
      full Tailscale name and one-time code. This app keeps its own machines, so pair once more even if you use
      Peek elsewhere. It finds its own updates.</p>`,
    manifest,
  });
}
