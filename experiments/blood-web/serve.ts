// A small static server for the measurements: Brotli 11 and gzip like a CDN, made once and kept in memory,
// `no-store` so that every load is a cold one, and the sizes it sent.
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { join, normalize } from 'node:path';

const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css',
  wasm: 'application/wasm', svg: 'image/svg+xml', wgsl: 'text/plain', png: 'image/png', webmanifest: 'application/manifest+json' };
const packed = new Map<string, Uint8Array>();

export function serve(dir: string, headers: Record<string, string> = {}, port = 0) {
  const sent: { path: string; bytes: number; raw: number }[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1', port,
    async fetch(req) {
      const path = normalize(new URL(req.url).pathname);
      const file = Bun.file(join(dir, path.endsWith('/') ? path + 'index.html' : path));
      if (!await file.exists()) return new Response(null, { status: 404 });
      const type = TYPES[file.name!.split('.').pop()!] ?? 'application/octet-stream';
      const h: Record<string, string> = { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers };
      const accepts = req.headers.get('accept-encoding') ?? '';
      const how = type === 'image/png' ? '' : accepts.includes('br') ? 'br' : accepts.includes('gzip') ? 'gzip' : '';
      const key = how + file.name + file.lastModified;
      let body = packed.get(key);
      if (!body) {
        const raw = await file.bytes();
        body = how === 'br' ? brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } })
          : how === 'gzip' ? gzipSync(raw, { level: 9 }) : raw;
        packed.set(key, body);
      }
      if (how) h['Content-Encoding'] = how;
      sent.push({ path, bytes: body.length, raw: file.size });
      return new Response(body, { headers: h });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, sent, stop: () => server.stop(true) };
}

if (import.meta.main) console.log(serve(process.argv[2], {}, Number(process.argv[3] ?? 0)).url);
