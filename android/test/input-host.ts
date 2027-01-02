// A loopback-only input recorder. Never injects events or accesses a user's desktop.
// Pair from the device with 127.0.0.1:19324 and ABCD-EFGH-2345 after adb reverse.
import { PROTOCOL, FMT_JPEG } from '../../client/src/screen-protocol';

const about = { name: 'Input recorder', id: 'cafecafe00001111', os: 'test', protocol: PROTOCOL };
const token = '0'.repeat(64);
const image = Bun.spawnSync(['magick', '-size', '960x540', 'gradient:#294057-#135043',
  '-font', 'DejaVu-Sans', '-gravity', 'center', '-pointsize', '36', '-fill', 'white',
  '-annotate', '0', 'Input recorder', 'jpeg:-']).stdout;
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

Bun.serve({
  hostname: '127.0.0.1', port: 19324,
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === '/.well-known/peek') return Response.json(about);
    if (url.pathname === '/api/pair' && req.method === 'POST' && (await req.json()).code === 'ABCDEFGH2345')
      return Response.json({ ...about, token });
    if (url.pathname === '/ws' && url.searchParams.get('token') === token &&
        url.searchParams.get('v') === String(PROTOCOL) && server.upgrade(req)) return;
    return new Response('Unknown request', { status: 400 });
  },
  websocket: {
    open(ws) {
      ws.send(JSON.stringify({ t: 'hello', monitors: [{ w: 960, h: 540 }], mon: 0, viewOnly: false, clipboard: false }));
      ws.sendBinary(packet);
    },
    message(ws, data) {
      const m = JSON.parse(String(data));
      if (m.t === 'type') m.s = m.s === 'PeekTest' ? 'matched' : 'other';
      if (['b', 'k', 'type', 'rel', 'w', 'm', 'ack', 'cfg'].includes(m.t)) console.log(JSON.stringify(m));
    },
  },
});
