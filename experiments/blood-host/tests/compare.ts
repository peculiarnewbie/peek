// peek beside the Rust host, on the same made-up screen and with what
// peek's client asks for: time to the first frame, and what still, moving,
// scrolling and typing pictures cost.
//
//   bun tests/compare.ts [--rust PATH] [--only rust|blood] [--times N] [--jpeg]
//
// Each host runs alone, for half a minute. --jpeg turns off everything but
// JPEG, for the encoders alone.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { here, link, rig, root, sleep, view, AS_CLIENT, type Rig } from './rig';

const arg = (name: string) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const HOSTS: Record<string, string[]> = {
  rust: [resolve(arg('--rust') ?? join(root, 'target/release/peek')), '--view-only', '--no-clipboard', '--bind', '127.0.0.1'],
  blood: [join(here, '../peek'), '--view-only', '--no-clipboard', '--bind', '127.0.0.1', '--client', join(root, 'client/dist')],
};
const QUERY: Record<string, string> = process.argv.includes('--jpeg') ? { q: 'med', scale: '1', fps: '60', soft: '0', lossless: '0', mon: '0', vis: '1' } : { ...AS_CLIENT, auto: '1' };
const TICKS = 100;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function measure(command: string[]) {
  const r = await rig(9341, command);
  try {
    const pid = r.pid();
    const cpu = () => { const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return (Number(f[11]) + Number(f[12])) / TICKS * 1000; };
    const memory = (k: string) => Number(readFileSync(`/proc/${pid}/status`, 'utf8').match(new RegExp(`${k}:\\s+(\\d+)`))![1]) / 1024;
    const first = async () => {
      const v = view(r.base, r.token, QUERY);
      while (!v.frames.length) await sleep(0);
      const { at, bytes } = v.frames[0];
      v.ws.close();
      return { at, bytes };
    };
    r.tell('scroll 960 0 960 1080 0');
    const cold = [await first()];
    const warm: number[] = [];
    for (let i = 0; i < 15; i++) { await sleep(60); warm.push((await first()).at); }
    await sleep(5700);
    cold.push(await first());

    const v = view(r.base, r.token, QUERY);
    while (!v.frames.length) await sleep(5);
    await sleep(1200);
    let at = cpu();
    await sleep(3000);
    const still = (cpu() - at) / 3000 * 100;
    const run = async (w: typeof v, every: number, ms: number, line: (i: number) => string) => {
      await sleep(400);
      at = cpu();
      w.frames.length = 0;
      const t0 = performance.now();
      for (let i = 0; performance.now() - t0 < ms; i++) { r.tell(line(i)); await sleep(Math.max(0, t0 + (i + 1) * every - performance.now())); }
      await sleep(250);
      const n = w.frames.length;
      return { fps: n / ms * 1000, cpu: (cpu() - at) / n, kb: w.frames.reduce((s, f) => s + f.bytes, 0) / n / 1024 };
    };
    const photo = await run(v, 1000 / 60, 4000, i => `slide 200 200 960 540 ${(i * 5) % 1800}`);
    const scroll = await run(v, 1000 / 60, 4000, i => `scroll 64 64 1280 960 ${i * 12}`);
    const typing = await run(v, 100, 2000, i => `scroll ${400 + i * 8} 400 8 16 ${i * 16}`);
    v.ws.close();
    await sleep(200);
    const s = view(r.base, r.token, QUERY, link(500_000, 40));
    await sleep(2500);
    await run(s, 1000 / 60, 2500, i => `slide 200 200 960 540 ${(i * 5) % 1800}`);
    const slow = await run(s, 1000 / 60, 3000, i => `slide 200 200 960 540 ${(i * 5) % 1800}`);
    s.ws.close();
    return { cold, warm, still, photo, scroll, typing, slow, rss: memory('VmRSS'), peak: memory('VmHWM') };
  } finally {
    await r.stop();
    await sleep(300);
  }
}

const results: Record<string, Awaited<ReturnType<typeof measure>>[]> = { rust: [], blood: [] };
const only = arg('--only');
for (let n = 0; n < Number(arg('--times') ?? 1); n++) {
  for (const name of only ? [only] : n % 2 ? ['blood', 'rust'] : ['rust', 'blood']) results[name].push(await measure(HOSTS[name]));
}
for (const [name, rs] of Object.entries(results)) {
  if (!rs.length) continue;
  const all = (f: (r: typeof rs[0]) => number, digits = 1) => rs.map(r => f(r).toFixed(digits)).join(' / ');
  const cold = rs.flatMap(r => r.cold), warm = rs.flatMap(r => r.warm);
  const moving = (what: 'photo' | 'scroll' | 'typing' | 'slow') => `${all(r => r[what].fps, 0)} frames/s, ${all(r => r[what].cpu)} ms CPU and ${all(r => r[what].kb)} KB a frame`;
  console.log(`${name}
  first frame, cold  ${cold.map(c => c.at.toFixed(1)).join(' / ')} ms, ${(cold[0].bytes / 1024).toFixed(0)} KB
  first frame, warm  median ${median(warm).toFixed(1)} ms, most ${Math.max(...warm).toFixed(1)} ms
  still              ${all(r => r.still)} % of a core
  photo moving       ${moving('photo')}
  text scrolling     ${moving('scroll')}
  typing             ${moving('typing')}
  photo, 4 Mbit/s    ${moving('slow')}
  memory             ${all(r => r.rss, 0)} MB, most ${all(r => r.peak, 0)} MB`);
}
