// peek end to end: is what peek's own client draws, in headless
// Chromium, what the screen shows, and does what a viewer does arrive?
//
//   bun tests/e2e.ts [part ...]     parts run serially
//
// Every part has a host and a compositor of its own (tests/rig.ts).
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { here, link, rig, root, sleep, until, view, AS_CLIENT, type Rig } from './rig';

const COPIES = 16, RECALLS = 32;
const CDP = 9330;
const blood = [join(here, '../peek'), '--bind', '127.0.0.1'];
let failures = 0;
type Check = (what: string, ok: boolean, detail?: unknown) => void;

// ------------------------------------------------------------------- browser

const profile = mkdtempSync(join(tmpdir(), 'peek-chrome-'));
let chromium: ReturnType<typeof Bun.spawn> | undefined;
const startChromium = () => {
  chromium ??= Bun.spawn(['chromium', '--headless=new', '--disable-gpu', `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`, '--window-size=1920,1200', 'about:blank'], { stdout: 'ignore', stderr: 'ignore' });
};

async function tab() {
  startChromium();
  const page: any = await until('chromium', async () => (await fetch(`http://127.0.0.1:${CDP}/json/new?about:blank`, { method: 'PUT' })).json());
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise(r => { ws.onopen = r; });
  let id = 0;
  const waiting = new Map<number, (v: any) => void>();
  const errors: unknown[] = [];
  const frames: Buffer[] = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data as string);
    if (m.id) { waiting.get(m.id)!(m.result ?? m); waiting.delete(m.id); }
    else if (m.method === 'Network.webSocketFrameReceived' && m.params.response.opcode === 2) frames.push(Buffer.from(m.params.response.payloadData, 'base64'));
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text);
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a: any) => a.description ?? a.value));
  };
  const cdp = (method: string, params = {}) => new Promise<any>(r => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  const js = async (expression: string) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;
  for (const domain of ['Runtime', 'Page', 'Network']) await cdp(`${domain}.enable`);
  // The client pauses in a window without focus.
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1200, deviceScaleFactor: 1, mobile: false });
  // The screen's canvas is the biggest one.
  const CV = `[...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0]`;
  const at = async (points: number[][]): Promise<number[][]> => js(`(() => { const c = ${CV}.getContext('2d'); return ${JSON.stringify(points)}.map(([x, y]) => [...c.getImageData(x, y, 1, 1).data].slice(0, 3)); })()`);
  /** A number for all the pixels of an area. */
  const area = (x: number, y: number, w: number, h: number): Promise<number> => js(`(() => { let n = 0; for (const v of ${CV}.getContext('2d').getImageData(${x}, ${y}, ${w}, ${h}).data) n = (n * 31 + v) | 0; return n; })()`);
  const open = async (url: string) => {
    await cdp('Page.navigate', { url: 'about:blank' });
    await cdp('Page.navigate', { url });
    await until('a frame', () => js(`${CV}?.width === 1920 && ${CV}.height === 1080`));
  };
  return { cdp, js, at, area, open, errors, frames, CV };
}
const near = (a: number[], b: number[], by: number) => a.every((v, i) => Math.abs(v - b[i]) <= by);

// --------------------------------------------------------------------- parts

async function picture(r: Rig, check: Check) {
  const t = await tab();
  await t.open(`${r.base}/#${r.token}`);
  const want = (x: number, y: number) => x >= 960 ? (Math.floor(y / 8) % 2 ? [0x40, 0x30, 0x20] : [0xd0, 0xe0, 0xf0]) : [Math.floor(x * 255 / 1920), Math.floor(y * 255 / 1080), 128];
  const points: number[][] = [];
  for (let y = 3; y < 1080; y += 97) for (let x = 5; x < 1920; x += 131) points.push([x, y]);
  const wrong = async () => { const got = await t.at(points); return points.flatMap((p, i) => near(got[i], want(p[0], p[1]), p[0] >= 1024 ? 0 : 6) ? [] : [[p, got[i], want(p[0], p[1])]]); };
  await until('the whole picture', async () => (await wrong()).length === 0, 3000).catch(() => {});
  const bad = await wrong();
  check(`${points.length} pixels match, stripes exactly`, bad.length === 0, bad.slice(0, 3));

  r.tell('rect 300 200 200 100 ff0000');
  await until('the change', async () => near((await t.at([[400, 250]]))[0], [255, 0, 0], 4), 3000).catch(() => {});
  const got = await t.at([[400, 250], [290, 190], [510, 310], [1500, 800]]);
  check('a changed rectangle arrives, and only it', near(got[0], [255, 0, 0], 4) && near(got[1], want(290, 190), 8) && near(got[2], want(510, 310), 8) && near(got[3], want(1500, 800), 0), got);
  await sleep(300);
  const sharp = await t.at([[301, 201], [498, 298], [298, 250], [502, 250]]);
  check('its edges are sharp once still', near(sharp[0], [255, 0, 0], 12) && near(sharp[1], [255, 0, 0], 12) && near(sharp[2], want(298, 250), 12) && near(sharp[3], want(502, 250), 12), sharp);

  for (let i = 0; i < 60; i++) { r.tell(`rect ${600 + i * 4} 500 64 64 ${i % 2 ? '00ff00' : '0000ff'}`); await sleep(8); }
  r.tell('rect 600 500 400 64 123456');
  await sleep(500);
  const end = await t.at([[610, 510], [800, 530], [900, 560]]);
  check('the last of many quick changes is what stays', end.every(p => near(p, [0x12, 0x34, 0x56], 4)), end);
  check('the page logged no errors', t.errors.length === 0, t.errors);
}

async function scrolling(r: Rig, check: Check) {
  const t = await tab();
  const url = `${r.base}/#${r.token}`;
  const box = [64, 128, 832, 640] as const;
  const show = async (n: number) => { r.tell(`scroll ${box.join(' ')} ${n}`); await sleep(500); };
  const scroll = async () => { for (let n = 1; n <= 20; n++) { r.tell(`scroll ${box.join(' ')} ${n * 24}`); await sleep(50); } await sleep(500); };
  // The page as a fresh viewer gets it, to compare with.
  await show(480);
  await t.open(url);
  await sleep(500);
  const bottom = await t.area(...box);
  await show(0);
  const top = await t.area(...box);
  t.frames.length = 0;
  await scroll();
  const copies = t.frames.filter(f => f[16] & COPIES).length, bytes = t.frames.reduce((n, f) => n + f.length, 0);
  check('scrolling goes as copies', copies >= 15, { copies, of: t.frames.length });
  check('a scrolled page costs little', bytes < 250_000, bytes);
  check('and is exact to the pixel', (await t.area(...box)) === bottom && bottom !== top, { top, bottom });
  t.frames.length = 0;
  await show(0);
  const back = t.frames.reduce((n, f) => n + f.length, 0);
  check('what was seen before is recalled', t.frames.some(f => f[16] & RECALLS) && (await t.area(...box)) === top && back < 20_000, { back, flags: t.frames.map(f => f[16]) });
  check('the page logged no errors', t.errors.length === 0, t.errors);
}

/** Tiles the browser keeps on disk between visits. */
async function returning(r: Rig, check: Check) {
  const t = await tab();
  const url = `${r.base}/#${r.token}`, key = JSON.stringify(`peek-pcache:${r.base.replace('http', 'ws')}/ws`);
  const all = [0, 0, 1920, 1080] as const;
  const bytes = (fs = t.frames) => fs.reduce((n, f) => n + f.length, 0);
  const hint = () => t.js(`localStorage.getItem(${key})`);
  // The page has filed what it was last sent only a moment later, and one left
  // before that finds its file spoilt and starts over.
  const visit = async (meanwhile = '', ms = 700) => {
    await sleep(300);
    await t.cdp('Page.navigate', { url: 'about:blank' });
    await sleep(300);
    if (meanwhile) r.tell(meanwhile);
    t.frames.length = 0;
    await t.open(url);
    await sleep(ms);
    return t.area(...all);
  };
  r.tell('scroll 0 0 1920 1080 0');
  // Keep this first visit entirely lossless. Photos are sent again on return.
  await t.open(url);
  await t.js(`localStorage.setItem(${key}, 'on')`);
  const before = await visit();
  const full = bytes();
  await until('the browser to keep it', async () => (await hint()) === 'warm', 4000).catch(() => {});
  check('a browser that may keep tiles does', (await hint()) === 'warm', t.frames.map(f => [f[16], f.length]));

  const after = await visit();
  check('returning takes a few bytes a tile, and shows the very same', after === before && t.frames[0].length < 3000 && bytes() < 5000, { same: after === before, full, now: t.frames.map(f => [f[16], f.length]) });
  await visit('rect 100 100 200 100 336699');
  const [pixel] = await t.at([[200, 150]]);
  check('what changed meanwhile comes along, sharp', !(t.frames[0][16] & 4) && !!(t.frames[0][16] & RECALLS) && bytes() < 12_000 && near(pixel, [0x33, 0x66, 0x99], 3), { pixel, now: t.frames.map(f => [f[16], f.length]) });
  await visit('slide 0 0 960 1080 40');
  const half = t.frames.map(f => [f[16], f.length]);
  check('of a half new picture the known half is recalled, the rest a preview', (t.frames[0][16] & (4 | RECALLS)) === (4 | RECALLS), half);
  const fresh = await visit('', 1200);
  await t.js(`localStorage.removeItem(${key})`);
  check('what is recalled is what a new visitor sees', (await visit('', 1200)) === fresh);

  // Lists no browser of ours sends: each counts as none, once.
  const record = (key: number, slot: number) => { const b = Buffer.alloc(10); b.writeBigUInt64LE(BigInt(key)); b.writeUInt16LE(slot, 8); return b; };
  const lists = { cut: Buffer.alloc(25), gap: record(1, 5), twice: Buffer.concat([record(1, 0), record(1, 1)]), long: Buffer.alloc(90_000), strange: Buffer.concat([record(1, 0), record(2, 1)]) };
  const got = await Promise.all(Object.entries(lists).map(async ([name, list]) => {
    const v = view(r.base, r.token, { ...AS_CLIENT, pcache: '2' });
    await until('hello', () => v.messages.some(m => m.t === 'hello' && m.pcache === 1));
    await sleep(100);
    const early = v.frames.length;
    for (let i = 0; i < 2; i++) v.send(new Uint8Array([3, ...list]));
    v.send({ t: 'vis', v: true });
    const fine = await until('a picture', () => v.frames.some(f => f.flags & 2), 3000).catch(() => false);
    v.ws.close();
    return `${name} ${early} ${!!fine}`;
  }));
  check('nothing is sent before the list, and a bad one only costs the recall', got.every(g => g.endsWith(' 0 true')), got);
  check('the page logged no errors', t.errors.length === 0, t.errors);
}

async function pointer(r: Rig, check: Check) {
  const t = await tab();
  await t.open(`${r.base}/#${r.token}`);
  const box = await t.js(`(() => { const r = ${t.CV}.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
  const mouse = (type: string, more = {}) => t.cdp('Input.dispatchMouseEvent', { type, x: box.x + box.w / 4, y: box.y + box.h / 2, ...more });
  const buttons = () => r.log.filter(l => l.startsWith('button'));
  await mouse('mouseMoved');
  await mouse('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
  await mouse('mouseReleased', { button: 'left', buttons: 0, clickCount: 1 });
  await mouse('mouseWheel', { deltaX: 0, deltaY: 120 });
  await until('the wheel', () => r.log.some(l => /^(notch|axis)/.test(l)), 3000).catch(() => {});
  const move = r.log.find(l => l.startsWith('move'))?.split(' ').map(Number);
  check('the pointer lands where it was put', !!move && Math.abs(move[1] - 480) <= 3 && Math.abs(move[2] - 540) <= 3, r.log);
  check('a click is one press and one release', buttons().join() === 'button 0x110 1,button 0x110 0', r.log);
  check('the wheel scrolls down', r.log.some(l => /^(notch|axis) 0 [1-9]/.test(l)), r.log);
  await mouse('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
  await until('the press', () => buttons().length === 3, 3000).catch(() => {});
  await t.cdp('Page.navigate', { url: 'about:blank' });
  await until('the release', () => buttons().length === 4, 3000).catch(() => {});
  check('a button held when the viewer leaves is let go', buttons().at(-1) === 'button 0x110 0', r.log);
  await until('letting go of the capture', () => r.log.includes('release'), 7000).catch(() => {});
  check('the capture is released once nobody watches', r.log.includes('release'), r.log);

  await t.open(`${r.base}/#${r.token}`);
  await r.restartCompositor();
  r.tell('rect 0 0 1920 1080 ffffff');
  await until('its picture', async () => near((await t.at([[50, 50]]))[0], [255, 255, 255], 2), 5000).catch(() => {});
  check('it finds the compositor again after a restart', near((await t.at([[50, 50]]))[0], [255, 255, 255], 2));
  check('the page logged no errors', t.errors.length === 0, t.errors);
}

async function text(r: Rig, check: Check) {
  const v = view(r.base, r.token, { ...AS_CLIENT, img: '1', clipurl: '1' });
  const w = view(r.base, r.token, { ...AS_CLIENT, img: '1' });
  const clips = (x = v) => x.messages.filter(m => m.t === 'clip').map(m => m.s);
  const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex').slice(0, 16);
  await until('both', () => v.frames.length && w.frames.length);
  check('the clipboard is offered', v.messages.find(m => m.t === 'hello')?.clipboard === true, v.messages);

  const said = 'Grüße, 你好 🎉 "q"\n\tdone' + [...Array(400)].map((_, i) => String.fromCharCode(0x4e00 + i)).join('');
  v.send({ t: 'type', s: said });
  await until('the text', () => r.log.some(l => l.startsWith('modifiers')), 3000).catch(() => {});
  const typed = r.log.filter(l => l.startsWith('typed')).map(l => JSON.parse(l.slice(6)));
  check('typed text arrives, over several layouts, and the own one is put back', typed.join('') === said && r.log.includes('modifiers 0 0 0 0'), typed.join('').slice(0, 40));

  r.tell('copy "from the host \\u20ac"');
  await until('a copy', () => clips().length && clips(w).length, 2000).catch(() => {});
  check('text copied here reaches every viewer once', clips().join() === 'from the host €' && clips(w).join() === 'from the host €', [clips(), clips(w)]);
  const long = 'x'.repeat(300_000) + '€';
  v.send({ t: 'clip', s: long });
  await until('it is set', () => r.log.some(l => l.startsWith('set')), 3000).catch(() => {});
  check('text from a viewer is put on the clipboard whole', r.log.find(l => l.startsWith('set')) === `set text/plain;charset=utf-8 ${Buffer.byteLength(long)} ${sha(long)}`, r.log.filter(l => l.startsWith('set')));
  await sleep(300);
  check('and is not sent back', clips().length === 1 && clips(w).length === 1);

  const png = crypto.getRandomValues(new Uint8Array(60_000));
  r.tell(`copy-png ${Buffer.from(png).toString('base64')}`);
  await until('an image', () => v.messages.some(m => m.t === 'clipimg') && w.binary.length, 2000).catch(() => {});
  const { id } = v.messages.find(m => m.t === 'clipimg') ?? {};
  const got = new Uint8Array(await (await fetch(`${r.base}/api/clip/${id}`)).arrayBuffer());
  check('an image copied here is fetched, or comes in the socket', sha(got) === sha(png) && w.binary[0]?.[0] === 2 && sha(w.binary[0].slice(1)) === sha(png), { id, got: got.length });
  check('and is fetched only once', (await fetch(`${r.base}/api/clip/${id}`)).status === 404);
  const pasted = new Uint8Array(3_000_001);
  for (let i = 0; i < pasted.length; i += 65536) crypto.getRandomValues(pasted.subarray(i, i + 65536));
  pasted[0] = 1;
  r.log.length = 0;
  v.send(pasted);
  await until('it is set', () => r.log.some(l => l.startsWith('set')), 3000).catch(() => {});
  check('an image from a viewer is put on the clipboard whole', r.log.find(l => l.startsWith('set')) === `set image/png 3000000 ${sha(pasted.slice(1))}`, r.log.filter(l => l.startsWith('set')));
  for (let i = 0; i < 3; i++) v.send({ t: 'w', x: 0, y: 0, dx: 0, dy: -50 });
  await until('the wheel', () => r.log.some(l => l.startsWith('notch')), 2000).catch(() => {});
  check('small wheel steps add up to a notch', r.log.filter(l => /^(axis|notch)/.test(l)).join().replace(/\d{3,}/g, 'v') === 'axis 0 v,axis 0 v,notch 0 1', r.log);

  // In the browser too, both ways out.
  const t = await tab();
  await t.cdp('Browser.grantPermissions', { origin: r.base, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  await t.open(`${r.base}/#${r.token}`);
  await sleep(300);
  r.tell('copy "for the browser"');
  const seen = await until('the browser', async () => (await t.js('navigator.clipboard.readText()')) === 'for the browser', 3000).catch(() => false);
  check("the browser's clipboard follows", !!seen, await t.js('navigator.clipboard.readText()'));
  check('the page logged no errors', t.errors.length === 0, t.errors);
}

async function pairing(r: Rig, check: Check) {
  const web = 'https://peek.example';
  const run = (...args: string[]) => { const p = Bun.spawnSync([blood[0], ...args, '--port', String(r.port)], { env: r.env }); return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString().trim() }; };
  const post = (path: string, body: string, headers = {}) => fetch(r.base + path, { method: 'POST', body, headers });
  check('no browser is paired at first', run('clients').out.startsWith('No browsers'), run('clients'));
  const made = run('pair');
  const code = made.out.match(/[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}/)?.[0] ?? '';
  check('a command makes a code', code.length === 14, made);
  check('a wrong code is refused, and so is a strange page', (await post('/api/pair', '{"code":"AAAA-BBBB-CCCC"}')).status === 403 && (await post('/api/pair', JSON.stringify({ code }), { Origin: 'https://evil.example' })).status === 403);
  const answer = await post('/api/pair', JSON.stringify({ code: code.toLowerCase(), label: 'my "phone"' }), { Origin: web });
  const paired: any = await answer.json();
  check('a hosted page trades the code for a token, and may read it', answer.headers.get('access-control-allow-origin') === web && paired.token?.length === 64 && paired.name && paired.id, paired);
  check('the code works once', (await post('/api/pair', JSON.stringify({ code }))).status === 403);
  const ask = await fetch(`${r.base}/api/pair`, { method: 'OPTIONS', headers: { Origin: web, 'Access-Control-Request-Private-Network': 'true' } });
  check('it may ask first', ask.status === 204 && ask.headers.get('access-control-allow-private-network') === 'true');
  const v = view(r.base, paired.token, AS_CLIENT, undefined, web);
  await until('a frame', () => v.frames.length, 3000).catch(() => {});
  check('the hosted page connects with it', v.frames.length > 0, v.messages);
  check('a strange page does not, nor does a wrong token', (await view(r.base, paired.token, AS_CLIENT, undefined, 'https://evil.example').closed) === 4401 && (await view(r.base, 'f'.repeat(64)).closed) === 4403);
  v.send({ t: 'paircode' });
  const offer = await until('a code', () => v.messages.find(m => m.t === 'paircode'), 2000).catch(() => undefined);
  check('a viewer can ask for a code', /^[2-9A-Z-]{14}$/.test(offer?.code ?? '') && offer.expires === 300, offer);
  check('the list has it, without secrets', new RegExp(`^${paired.client}  my "phone" +paired \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d  last seen \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d$`).test(run('clients').out), run('clients'));
  check('others cannot ask for the list', (await fetch(`${r.base}/api/clients`)).status === 403 && (await post('/api/pair-code', '')).status === 403);
  const gone = run('unpair', paired.client);
  check('unpairing ends its connection and its token', gone.code === 0 && (await v.closed) === 4403 && (await view(r.base, paired.token).closed) === 4403, gone);
  check('and cannot be done twice', run('unpair', paired.client).code !== 0);
}

async function slow(r: Rig, check: Check) {
  // 4 Mbit/s and 40 ms, as on a relayed Tailscale link, and a big photo moving.
  const v = view(r.base, r.token, { ...AS_CLIENT, auto: '1' }, link(500_000, 40));
  await until('a frame', () => v.frames.length);
  await sleep(1500);
  const rate = async (ms: number) => {
    v.frames.length = 0;
    const t0 = performance.now();
    for (let i = 0; performance.now() - t0 < ms; i++) { r.tell(`slide 200 200 960 540 ${(i * 5) % 900}`); await sleep(16); }
    return { fps: v.frames.length / ms * 1000, bytes: v.frames.reduce((n, f) => n + f.bytes, 0) / ms * 1000 };
  };
  await rate(2500);
  const settled = await rate(2000);
  const stat = v.messages.filter(m => m.t === 'stat').at(-1);
  check('on a slow link motion backs off until it fits', settled.fps >= 12 && settled.bytes < 560_000 && stat?.bo >= 1, { settled, stat });
  check('and it measured the link', stat?.bw > 300_000 && stat.bw < 700_000, stat);
  v.frames.length = 0;
  await sleep(2500);
  check('once still it is sent sharp', v.frames.some(f => f.flags & 2) && v.frames.at(-1)!.at > 0, v.frames);
  v.ws.close();
}

/** Programs beside the host: what they show, their pages, and what becomes of them. */
async function providers(r: Rig, check: Check) {
  const config = join(r.dir, 'config'), plugin = join(r.dir, 'web');
  const run = async (...words: string[]) => {
    const p = Bun.spawn([blood[0], ...words, '--port', String(r.port)], { env: r.env, stdout: 'pipe', stderr: 'pipe' });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err };
  };
  // `--` ends the flags, so the port goes before it.
  const provider = (name: string, ...words: string[]) => Bun.spawnSync([blood[0], 'provider', 'add', name, '--port', String(r.port), '--', ...words], { env: r.env });
  const about = async () => (await (await fetch(`${r.base}/.well-known/peek`)).json()).providers as any[];
  const ask = async (name: string, body: object, headers: Record<string, string> = {}) => {
    const res = await fetch(`${r.base}/api/provider/${name}`, { method: 'POST', body: JSON.stringify({ token: r.token, ...body }), headers });
    return { status: res.status, body: await res.json() as any };
  };
  await until('vitals', async () => (await about()).find(p => p.name === 'vitals')?.places);
  const card = await ask('vitals', { t: 'view', place: 'card' });
  check('vitals describes this machine on its card', /^Processor \d+ % · Memory \d+ % · Storage \d+ %$/.test(card.body.view?.items[0].text), card);
  const strangers = await Promise.all([ask('vitals', { t: 'view', place: 'card', token: 'no' }), ask('vitals', { t: 'view', place: 'card' }, { Origin: 'https://evil.example' }), ask('none', {})]);
  check('and answers nobody without the token', strangers.map(s => s.status).join() === '403,403,404', strangers);

  const v = view(r.base, r.token);
  await until('hello', () => v.messages.length);
  v.send({ t: 'open', p: 'vitals' });
  v.send({ t: 'to', p: 'vitals', m: { t: 'view', place: 'page' } });
  const pages = () => v.messages.filter(m => m.t === 'from' && m.p === 'vitals' && m.m.view?.title === 'This machine');
  await until('its page, more than once', () => pages().length >= 2);
  check('its page comes on the viewer\'s socket, and again', true);
  const vitals = () => Bun.spawnSync(['pgrep', '-P', r.pid(), '-f', 'provider vitals']).stdout.toString().trim();
  const first = vitals(), had = pages().length;
  process.kill(Number(first), 'SIGKILL');
  await until('vitals again', () => vitals() && vitals() !== first && pages().length > had + 1, 6000);
  check('killed, it is started again, and goes on with the page', true);
  v.send({ t: 'close', p: 'vitals' });

  // A command, as `provider add` makes one of.
  const added = provider('hello', 'bun', join(root, 'examples/provider/hello.mjs'));
  await until('hello', async () => (await about()).find(p => p.name === 'hello')?.places);
  const pressed = await ask('hello', { t: 'do', do: { t: 'press' } });
  check('a command added while it runs is started, and its button works', added.exitCode === 0 && pressed.body.view?.items[0].text.includes('Pressed 1 times'), [added.stderr.toString(), pressed]);

  // A plugin in a folder of its own, with a page, a socket and a download.
  mkdirSync(join(plugin, 'page/sub'), { recursive: true });
  writeFileSync(join(plugin, 'page/index.html'), '<!doctype html><script type=module src=app.js></script>');
  writeFileSync(join(plugin, 'page/app.js'), 'document.title = "page"');
  writeFileSync(join(plugin, 'secret'), 'no');
  symlinkSync('../secret', join(plugin, 'page/leak'));
  const big = Buffer.alloc(9_000_000, 0).map((_, i) => (i * 7919) >> 3);
  writeFileSync(join(plugin, 'big é.bin'), big);
  writeFileSync(join(plugin, 'peek-plugin.json'), JSON.stringify({ name: 'web', run: ['python3', join(here, 'provider.py')], settings: { word: { label: 'Word', kind: 'text', default: 'one' } } }));
  const linked = await run('plugin', 'link', plugin);
  const web = await until('web', async () => (await about()).find(p => p.name === 'web' && p.frame));
  check('a linked plugin starts, and discovery hides what is ours', linked.code === 0 && !('page' in web) && !('remote' in web) && web.places?.[0] === 'card', [linked, web]);
  const told = (await ask('web', { t: 'what' })).body;
  check('it has its folder, settings, no secrets on its command line and none of our files open', told.cwd === plugin && told.settings.word === 'one' && told.data === join(config, 'plugin-data/web') && told.fds.join() === '0,1,2' && told.screen.join() === 'active', told);

  const ticketFor = async (name: string) => (await (await fetch(`${r.base}/api/frame/${name}`, { method: 'POST', body: JSON.stringify({ token: r.token }) })).json()) as any;
  const t = await ticketFor('web');
  const got = async (path: string) => (await fetch(r.base + path)).status;
  const page = await fetch(`${r.base}${t.path}`);
  const statuses = await Promise.all(['/p/web/app.js', '/p/web/leak', '/p/web/%2e%2e/secret', '/p/web/none', '/p/_sdk.js', '/p/plugins/', '/p/vitals/'].map(got));
  check('its page is served, and nothing outside its folder', page.headers.get('content-security-policy') === "frame-ancestors 'self' https://next.peek.peculiarnewbie.com https://peek.peculiarnewbie.com https://dev.peek.peculiarnewbie.com" && (await page.text()).includes('app.js') && statuses.join() === '200,404,404,404,200,200,404', [page.headers.get('content-security-policy'), statuses]);

  const socket = (name: string, ticket: string, origin = r.base) => {
    const ws = new WebSocket(`${r.base.replace('http', 'ws')}/api/frame/${name}/ws?ticket=${ticket}`, { headers: { Origin: origin } } as any);
    ws.binaryType = 'arraybuffer';
    const s = { ws, got: [] as any[], closed: new Promise<number>(done => { ws.onclose = e => done(e.code); }) };
    ws.onmessage = e => s.got.push(typeof e.data === 'string' ? JSON.parse(e.data) : new Uint8Array(e.data as ArrayBuffer));
    return s;
  };
  const codes = await Promise.all([socket('web', 'bad').closed, socket('web', t.ticket, 'https://evil.example').closed, socket('plugins', t.ticket).closed]);
  check('a ticket opens only its own page\'s socket, from this host', codes.join() === '4403,4403,4403', codes);
  const s = socket('web', t.ticket);
  await until('open', () => s.ws.readyState === 1);
  s.ws.send('{"t":"what"}');
  const noise = crypto.getRandomValues(new Uint8Array(60000)), sent = new Uint8Array(300_000).map((_, i) => noise[i % noise.length] ^ (i >> 8));
  s.ws.send(sent);
  const back = await until('both back', () => s.got.length === 2 && s.got);
  check('text and binary go both ways untouched', back[0].opened.from === 'page' && Buffer.compare(back[1], sent) === 0, back[0]);
  s.got.length = 0;
  s.ws.send(JSON.stringify({ t: 'offer', path: join(plugin, 'big é.bin'), ref: 5 }));
  const offer = await until('an offer', () => s.got[0]);
  const file = await fetch(r.base + offer.url);
  const whole = Buffer.from(await file.arrayBuffer());
  check('an offered file downloads whole, once', offer.ref === 5 && offer.size === big.length && whole.equals(big) && file.headers.get('content-disposition')!.includes("UTF-8''big%20%C3%A9.bin") && await got(offer.url) === 404, [offer, whole.length]);

  // The page that manages them.
  const manager = socket('plugins', (await ticketFor('plugins')).ticket);
  const list = await until('the list', () => manager.got[0]);
  const item = list.items.find((i: any) => i.name === 'web');
  manager.ws.send(JSON.stringify({ t: 'settings', name: 'web', values: { word: 'two' }, ref: 1 }));
  await until('ok', () => manager.got.find(m => m.ref === 1 && m.t === 'ok'));
  const code = await s.closed;
  await until('web again', async () => (await ask('web', { t: 'what' })).body.settings?.word === 'two');
  check('a setting changed there restarts the plugin, and its page is told to come back', item.linked && item.values.word === 'one' && item.status.running && code === 1012, [item, code]);
  await run('plugin', 'off', 'web');
  await until('it is gone', async () => !(await about()).some(p => p.name === 'web'));
  const lines = await run('plugin', 'list');
  check('turned off it ends, and the list says so', /^web +off/m.test(lines.out) && /^hello +on/m.test(lines.out), lines.out);

  provider('broken', 'echo', 'Server started on port 80, and more');
  await until('a complaint', () => r.hostLog().includes('its output is not peek messages'));
  provider('stuck', 'python3', join(here, 'provider.py'));
  await until('it runs', async () => (await about()).some(p => p.name === 'stuck' && p.places));
  const t0 = performance.now();
  const silent = await ask('stuck', { t: 'silence' });
  check('one that writes nonsense or never answers holds up nobody', silent.status === 503 && performance.now() - t0 > 9500 && v.ws.readyState === 1, silent);
  v.ws.close();
  await until('the news that nobody watches', async () => (await ask('stuck', { t: 'what' })).body.screen.at(-1) === 'idle');
  check('providers hear when the screen is watched, and when it is not', true);
}

/** Nothing a viewer or a stranger sends may bring the host down. */
async function abuse(r: Rig, check: Check) {
  const pid = r.pid();
  const raw = (bytes: Uint8Array | string) => new Promise<void>(done => {
    void Bun.connect({ hostname: '127.0.0.1', port: r.port, socket: { open: s => { s.write(bytes); setTimeout(() => { s.end(); done(); }, 30); }, data() {}, error: () => done(), close: () => done() } }).catch(() => done());
  });
  const noise = (n: number) => crypto.getRandomValues(new Uint8Array(n));
  const heads = ['GET', 'GET /', 'GET / HTTP/1.1\r\n\r\n', 'POST /api/pair HTTP/1.1\r\nContent-Length: 99999999999999999999\r\n\r\n', 'POST /api/pair HTTP/1.1\r\nContent-Length: 3\r\n\r\n{{{',
    'POST /api/pair HTTP/1.1\r\nContent-Length: 4\r\n\r\nnull', 'GET /ws?&&=&v=4&token HTTP/1.1\r\nUpgrade: websocket\r\nSec-WebSocket-Key: \r\n\r\n', 'GET /api/clip/ HTTP/1.1\r\n\r\n', `GET /${'a'.repeat(20000)}`, 'GET /ws HTTP/1.1\r\nUpgrade: websocket\r\nSec-WebSocket-Key: \u00ff\u00fe\r\n: \r\n\r\n',
    'POST /api/clients/revoke HTTP/1.1\r\nAuthorization: Bearer\r\nContent-Length: 0\r\n\r\n'];
  await Promise.all([...heads.map(raw), ...[1, 100, 5000, 70000].map(n => raw(noise(n)))]);
  const odd = [0, -1, 1, 2, 3, 0.5, 1e9, 4294967296, 18446744073709551615, -9e18, 1e308, null, true, '', 'x', '\ud800', [], {}, [[]]];
  const types = ['ack', 'ping', 'vis', 'cfg', 'clipimg', 'paircode', 'rel', 'k', 'type', 'clip', 'm', 'b', 'w', 'vp', '', 7];
  const names = ['s', 'n', 'v', 'mon', 'scale', 'fps', 'q', 'auto', 'copy', 'cache', 'x', 'y', 'dx', 'dy', 'b', 'd', 'c', 'on'];
  let sent = 0;
  for (let round = 0; round < 6; round++) {
    const v = view(r.base, r.token, { ...AS_CLIENT, mon: String(odd[round + 5]), scale: String(odd[round]), fps: String(odd[round + 7]) });
    await until('open', () => v.ws.readyState === 1, 2000);
    for (const t of types) for (const o of odd) {
      const m: any = { t };
      for (const n of names) m[n] = Math.random() < 0.5 ? o : odd[Math.floor(Math.random() * odd.length)];
      if (t === 'type' || t === 'clip') m.s = typeof m.s === 'string' ? m.s : 'ok';
      v.send(m);
      sent++;
    }
    for (const s of ['1e999', '{"t":"m","x":1e999,"y":-1e999}', '{"t":"w","dx":1e999,"dy":NaN}', '{"t":"ack","s":1e999}', '['.repeat(5000), '{"t":"cfg","mon":1e999}', '{"t"', '']) v.ws.send(s);
    v.ws.send(noise(round));
    r.tell(`rect ${round * 50} 0 500 500 00${round}0ff`);
    await sleep(60);
    v.ws.close();
  }
  // Frames no browser would send, after a good start.
  const open = `GET /ws?v=4&token=${r.token} HTTP/1.1\r\nHost: 127.0.0.1:${r.port}\r\nOrigin: ${r.base}\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`;
  for (const f of [[0x81, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], [0x80, 0x80, 1, 2, 3, 4], [0x01, 0x80, 0, 0, 0, 0, 0x01, 0x80, 0, 0, 0, 0], [0x88, 0xfe, 0, 200], [0x81, 0x05, 1, 2, 3, 4, 5], [0xf1, 0x80], [0x82, 0x80, 0, 0, 0, 0]])
    await raw(Buffer.concat([Buffer.from(open), Buffer.from(f)]));
  const v = view(r.base, r.token);
  const fine = await until('a frame', () => v.frames.length, 3000).catch(() => 0);
  check(`it withstands ${sent} odd messages, odd requests and odd frames`, !!fine && r.pid() === pid, r.hostLog());
}

// ---------------------------------------------------------------------- main

const PARTS: Record<string, [(r: Rig, check: Check) => Promise<void>, string[]]> = {
  picture: [picture, []], scrolling: [scrolling, []], returning: [returning, []], pointer: [pointer, []], text: [text, []],
  pairing: [pairing, ['--web', 'https://peek.example']], slow: [slow, ['--view-only']], abuse: [abuse, []], providers: [providers, []],
};
const wanted = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(PARTS);
const go = async (name: string) => {
  const lines: string[] = [];
  const check: Check = (what, ok, detail = '') => {
    if (!ok) failures++;
    lines.push(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `  ${JSON.stringify(detail)}`}`);
  };
  const [part, flags] = PARTS[name];
  const r = await rig(9331 + Object.keys(PARTS).indexOf(name), [...blood, ...flags]);
  try { await part(r, check); } catch (e) { check(String(e), false, r.hostLog()); }
  await r.stop();
  console.log(`${name}\n  ${lines.join('\n  ')}`);
};
for (const name of wanted) if (name !== 'slow') await go(name);
// Its link is made of timers, so it runs when nothing else does.
if (wanted.includes('slow')) await go('slow');
chromium?.kill();
await chromium?.exited;
await sleep(200);
rmSync(profile, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
