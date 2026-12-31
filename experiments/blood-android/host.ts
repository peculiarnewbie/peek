// Loopback host for measure.py: pairs like android/solid/tests/host.ts, and sends one 1920x1080 picture
// of a desktop in JPEG tiles, as Peek's first frame comes. Prints what the app asks for.
//   bun host.ts & adb reverse tcp:19321 tcp:19321
// Pair Peek Test with peek.test:19321 and ABCD-EFGH-2345; Peek Blood takes "--ez test true".
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FMT_JPEG, PROTOCOL } from '../../client/src/screen-protocol';

const [W, H, TW, TH] = [1920, 1080, 240, 270];
const token = '0'.repeat(64);
const about = { name: 'Input recorder', id: 'cafecafe00001111', os: 'linux', protocol: PROTOCOL, providers: [] };

const dir = mkdtempSync(join(tmpdir(), 'peek-host-'));
const text = readFileSync(import.meta.path, 'utf8').replaceAll('%', '').replaceAll('\\', '').replaceAll('@', '');
const made = Bun.spawnSync(['magick', '-size', `${W}x${H}`, 'gradient:#294057-#135043',
  '-font', 'DejaVu-Sans-Mono', '-pointsize', '15', '-fill', '#0d0d0d', '-draw', 'rectangle 60,40 1000,1040',
  '-draw', 'rectangle 1040,40 1860,1040', '-fill', 'white', '-annotate', '+80+70', text, '-annotate', '+1060+70', text,
  '-quality', '80', '-crop', `${TW}x${TH}`, '+repage', join(dir, '%02d.jpg')]);
if (made.exitCode) throw new Error(made.stderr.toString());
const tiles: Buffer[] = [];
for (let i = 0; i < (W / TW) * (H / TH); i++) tiles.push(readFileSync(join(dir, String(i).padStart(2, '0') + '.jpg')));
rmSync(dir, { recursive: true });

const head = Buffer.alloc(17);
head[0] = 1;
head.writeUInt32LE(1, 1);
head.writeUInt16LE(W, 5);
head.writeUInt16LE(H, 7);
head.writeUInt16LE(tiles.length, 9);
head[15] = 80;
head[16] = 8;
const frame = Buffer.concat([head, ...tiles.flatMap((jpeg, i) => {
  const part = Buffer.alloc(13);
  part.writeUInt16LE((i % (W / TW)) * TW, 0);
  part.writeUInt16LE(Math.floor(i / (W / TW)) * TH, 2);
  part.writeUInt16LE(TW, 4);
  part.writeUInt16LE(TH, 6);
  part[8] = FMT_JPEG;
  part.writeUInt32LE(jpeg.length, 9);
  return [part, jpeg];
})]);
console.log(`frame ${tiles.length} tiles, ${frame.length} bytes`);

Bun.serve({
  hostname: '127.0.0.1',
  port: 19321,
  async fetch(req, server) {
    const url = new URL(req.url);
    console.log(req.method, url.pathname + url.search.replace(token, '…'));
    if (url.pathname === '/.well-known/peek') return Response.json(about);
    if (url.pathname === '/api/pair' && req.method === 'POST'
        && String((await req.json()).code || '').replace(/-/g, '').toUpperCase() === 'ABCDEFGH2345') {
      return Response.json({ ...about, token });
    }
    if (url.pathname === '/ws' && url.searchParams.get('token') === token
        && url.searchParams.get('v') === String(PROTOCOL) && server.upgrade(req)) return;
    return new Response('Unknown request', { status: 400 });
  },
  websocket: {
    open(ws) {
      ws.send(JSON.stringify({ t: 'hello', monitors: [{ w: W, h: H }], mon: 0, viewOnly: false, clipboard: true }));
      ws.sendBinary(frame);
    },
    message(_ws, data) { console.log(String(data).slice(0, 200)); },
  },
});
