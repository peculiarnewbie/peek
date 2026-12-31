// Run only with the isolated Wayland compositor from the Blood host's rig.
import { rig, view, AS_CLIENT, sleep, until } from '../../blood-host/tests/rig';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const binary = process.argv[2];
if (!binary) throw Error('Supply the path to peek-blood');
const r = await rig(19327, [resolve(binary), '--bind', '127.0.0.1', '--no-clipboard', '--view-only']);
try {
  const v = view(r.base, r.token, AS_CLIENT);
  const packets: Uint8Array[] = [];
  v.ws.addEventListener('message', e => {
    if (typeof e.data === 'string') return;
    const b = new Uint8Array(e.data as ArrayBuffer);
    if (b[0] === 1) packets.push(b);
  });
  await until('initial screen', () => packets.length);
  await sleep(650);
  const first = packets[0];
  r.tell('scroll 0 0 1920 1080 0');
  await sleep(700);
  r.tell('scroll 0 0 1920 1080 64');
  await sleep(600);
  r.tell('rect 0 0 64 64 ffffff');
  await sleep(500);
  v.ws.close();
  console.log(packets.map(b => [b[1], b.length, b[16]]));
  const scroll = packets.find(b => b[16] & 16);
  if (!scroll) throw Error('Missing scroll or sharp frame');
  for (const [name, bytes] of Object.entries({first, scroll, tile: packets.at(-1)!}))
    writeFileSync(import.meta.dir + '/fixtures/' + name + '.bin', bytes);
} finally { await r.stop(); }
