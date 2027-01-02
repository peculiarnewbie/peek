// Loopback-only Peek protocol test host for Peek Test (frame, input recorder, clipboard and a mock
// plugin page), and its update feed: the files in .one/test-feed, which tests/feed.py makes.
// CLIP=image.png copies that image when a client connects, instead of a text.
//   [PORT=19322] bun tests/host.ts & adb reverse tcp:19321 tcp:19321
// Then pair with peek.test:19321 and ABCD-EFGH-2345.
import { resolve } from 'node:path';
import { PROTOCOL, FMT_JPEG } from '../../../client/src/screen-protocol';

const feed = resolve(import.meta.dir, '../.one/test-feed');

const about = {
  name: 'Input recorder',
  id: 'cafecafe00001111',
  os: 'linux',
  protocol: PROTOCOL,
  providers: [{ name: 'files', frame: true }],
};
const token = '0'.repeat(64);
const clipId = 'c'.repeat(32);
const image = Bun.spawnSync([
  'magick', '-size', '960x540', 'gradient:#294057-#135043',
  '-font', 'DejaVu-Sans', '-gravity', 'center', '-pointsize', '36', '-fill', 'white',
  '-annotate', '0', 'Input recorder', 'jpeg:-',
]).stdout;
if (!image.length) throw new Error('ImageMagick is needed to create the test frame');
const packet = Buffer.alloc(30 + image.length);
packet[0] = 1;
packet.writeUInt32LE(7, 1);
packet.writeUInt16LE(960, 5);
packet.writeUInt16LE(540, 7);
packet.writeUInt16LE(1, 9);
packet[16] = 8;
packet.writeUInt16LE(960, 21);
packet.writeUInt16LE(540, 23);
packet[25] = FMT_JPEG;
packet.writeUInt32LE(image.length, 26);
packet.set(image, 30);

const pluginHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;padding:18px;font:15px system-ui;background:var(--page,#0d0d0d);color:var(--ink,#ececec)}
.card{border:1px solid var(--line,#262626);background:var(--surface,#141414);border-radius:10px;padding:14px}
#status{color:var(--good,#4ade80);font-weight:600;margin-top:8px}
</style></head><body><div class="card"><strong>Files plugin page</strong>
<div id="status">Waiting for theme…</div></div><script>
window.addEventListener('message', e => {
  if (e.data && e.data.t === 'theme') {
    for (const [k, v] of Object.entries(e.data.vars || {})) document.documentElement.style.setProperty(k, v);
    document.getElementById('status').textContent = 'Theme received (' + (e.data.vars && e.data.vars['--page']) + ')';
  }
});
window.parent.postMessage({ t: 'peek-hello' }, '*');
</script></body></html>`;

/** A download as over a phone's connection, 6 MB/s, with time to see it and cancel it. */
function slowly(file: Blob) {
  let at = 0;
  return new Response(new ReadableStream({
    async pull(out) {
      await Bun.sleep(50);
      out.enqueue(new Uint8Array(await file.slice(at, at += 300_000).arrayBuffer()));
      if (at >= file.size) out.close();
    },
  }), { headers: { 'content-length': String(file.size) } });
}

Bun.serve({
  hostname: '127.0.0.1',
  port: Number(process.env.PORT ?? 19321),
  async fetch(req, server) {
    const url = new URL(req.url);
    const update = url.pathname.match(/^\/android\/((?:app\.json|peek-app-[\d-]+\.(?:apk|patch)))$/);
    if (update) {
      const file = Bun.file(resolve(feed, update[1]));
      const there = await file.exists();
      console.log(JSON.stringify({ t: 'feed', file: update[1], bytes: there ? file.size : null }));
      if (!there) return new Response('No such file', { status: 404 });
      return process.argv.includes('--slow') ? slowly(file) : new Response(file);
    }
    if (process.env.CLIP && url.pathname === `/api/clip/${clipId}`) return new Response(Bun.file(process.env.CLIP));
    if (url.pathname === '/.well-known/peek') return Response.json(about);
    if (url.pathname === '/api/pair' && req.method === 'POST'
        && String((await req.json()).code || '').replace(/-/g, '').toUpperCase() === 'ABCDEFGH2345') {
      return Response.json({ ...about, token });
    }
    if (url.pathname === '/api/frame/files' && req.method === 'POST') {
      const body = await req.json();
      if (body.token === token) return Response.json({ ticket: 'tok123', path: '/p/files/', viewOnly: false, remote: false });
      return Response.json({ error: 'unauthorized' }, { status: 403 });
    }
    if (url.pathname === '/p/files/' || url.pathname === '/p/files') {
      return new Response(pluginHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (url.pathname === '/ws' && url.searchParams.get('token') === token
        && url.searchParams.get('v') === String(PROTOCOL) && server.upgrade(req)) return;
    return new Response('Unknown request', { status: 400 });
  },
  websocket: {
    open(ws) {
      console.log(JSON.stringify({ t: 'ws-open' }));
      ws.send(JSON.stringify({ t: 'hello', monitors: [{ w: 960, h: 540 }], mon: 0, viewOnly: false, clipboard: true }));
      ws.sendBinary(packet);
      setTimeout(() => { try { ws.send(JSON.stringify(process.env.CLIP ? { t: 'clipimg', id: clipId } : { t: 'clip', s: 'copied-from-host' })); } catch {} }, 200);
    },
    message(ws, data) {
      if (typeof data !== 'string') {
        console.log(JSON.stringify({ t: 'binary', kind: data[0], bytes: data.length, png: data.subarray(1, 9).toString('hex') === '89504e470d0a1a0a',
          sha256: new Bun.CryptoHasher('sha256').update(data.subarray(1)).digest('hex') }));
        return;
      }
      const m = JSON.parse(data);
      if (['b', 'k', 'type', 'rel', 'w', 'm', 'ack', 'cfg'].includes(m.t)) console.log(JSON.stringify(m));
    },
  },
});
