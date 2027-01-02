// End-to-end verification and bandwidth comparison for:
//   1. Lossy WebP motion encoding (webp=1) vs JPEG (webp=0)
//   2. Hybrid hot-region inter-frame VP8 video (vid=1) in real Chromium WebCodecs
//   3. 2D window-drag copy detection (FLAG_COPY)
//   4. Viewport hints capability (hello.viewport === 2)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { here, rig, root, sleep, until, view, AS_CLIENT } from './rig';

const blood = [join(here, '../peek'), '--bind', '127.0.0.1', '--client', join(root, 'client/dist')];
const COPIES = 16;
const FMT_VIDEO = 4;

function videoCodecInFrame(buf: Buffer): number {
  if (buf.length < 17 || buf[0] !== 1) return -1;
  const n = buf.readUInt16LE(9);
  const flags = buf[16];
  if (!(flags & 8)) return -1;
  let off = 17;
  if (flags & 16) {
    const count = buf.readUInt16LE(off);
    off += 2 + count * 12;
  }
  if (flags & 32) {
    const hdr = buf[off++];
    const persistent = (hdr & 4) !== 0;
    const hits = buf.readUInt16LE(off); off += 2 + hits * 4;
    const puts = buf.readUInt16LE(off); off += 2 + puts * (persistent ? 12 : 4);
  }
  for (let i = 0; i < n && off + 13 <= buf.length; i++) {
    const fmt = buf[off + 8];
    const len = buf.readUInt32LE(off + 9);
    if (fmt === FMT_VIDEO && len >= 11 && off + 13 + len <= buf.length) {
      return (buf[off + 13] >> 1) & 7;
    }
    off += 13 + len;
  }
  return -1;
}

async function measureMode(port: number, label: string, query: Record<string, string>) {
  const r = await rig(port, [...blood, '--view-only']);
  try {
    const v = view(r.base, r.token, { ...AS_CLIENT, ...query });
    await until('first frame', () => v.frames.length >= 1);
    const startIdx = v.frames.length;
    const pid = r.pid();
    const cpu = () => {
      const s = Bun.spawnSync(['cat', `/proc/${pid}/stat`]).stdout.toString().split(') ')[1].split(' ');
      return (Number(s[11]) + Number(s[12])) / 100;
    };
    // Warm up 5 frames (so VP8 hot-region kicks in on frame 3) then measure 25 moving frames.
    for (let i = 1; i <= 5; i++) {
      r.tell(`anim 0 0 1920 1080 ${i}`);
      await until(`warm ${i}`, () => v.frames.length >= startIdx + i);
    }
    const measStart = v.frames.length;
    const c0 = cpu();
    const N = 25;
    for (let i = 1; i <= N; i++) {
      r.tell(`anim 0 0 1920 1080 ${5 + i}`);
      await until(`frame ${i}`, () => v.frames.length >= measStart + i);
    }
    const dtCpuMs = (cpu() - c0) * 1000;
    const slice = v.frames.slice(measStart);
    const avgKB = slice.reduce((a, f) => a + f.bytes, 0) / slice.length / 1024;
    const avgCpu = dtCpuMs / slice.length;
    v.ws.close();
    console.log(`  ${label.padEnd(22)}  ${avgKB.toFixed(1).padStart(6)} KB/frame   ${avgCpu.toFixed(2).padStart(5)} ms CPU/frame  (${slice.length} frames)`);
    return { avgKB, avgCpu };
  } finally {
    await r.stop();
  }
}

let bad = 0;
const check = (what: string, ok: boolean, detail: unknown = '') => {
  if (!ok) { bad++; console.log(`  FAIL  ${what}  ${detail ? JSON.stringify(detail) : ''}`); }
  else console.log(`  ok    ${what}`);
};

console.log('1) 1080p animated video bandwidth comparison (Blood 0.0.28)');
const mJpeg = await measureMode(9361, 'JPEG (webp=0, vid=0)', { webp: '0', vid: '0', copy: '1' });
const mWebp = await measureMode(9362, 'Lossy WebP (webp=1)', { webp: '1', vid: '0', copy: '1' });
const mVp8  = await measureMode(9363, 'Hybrid VP8 (vid=1)', { webp: '1', vid: '1', copy: '1' });
const mH264 = await measureMode(9366, 'Hybrid H.264 (vid=2)', { webp: '1', vid: '2', copy: '1' });
check('lossy WebP cuts moving video size well below JPEG', mWebp.avgKB < mJpeg.avgKB * 0.75, { mJpeg, mWebp });
check('hybrid VP8 cuts moving video size well below lossy WebP', mVp8.avgKB < mWebp.avgKB * 0.5, { mWebp, mVp8 });
check('hybrid H.264 cuts moving video size well below lossy WebP', mH264.avgKB < mWebp.avgKB * 0.5, { mWebp, mH264 });

console.log('2) 2D window-drag copy detection + viewport capability');
{
  const r = await rig(9364, [...blood, '--view-only']);
  try {
    const v = view(r.base, r.token, { ...AS_CLIENT, copy: '1', webp: '1' });
    await until('hello', () => v.messages.find(m => m.t === 'hello'));
    const hello = v.messages.find(m => m.t === 'hello');
    check('hello advertises viewport: 2', hello?.viewport === 2, hello);
    await until('initial frame', () => v.frames.length >= 1);
    // Draw a flat background + textured 384x320 window at (128, 128).
    r.tell('rect 0 0 1920 1080 202020');
    await sleep(30);
    r.tell('slide 128 128 384 320 0');
    await sleep(100);
    const n1 = v.frames.length;
    // Atomically drag window diagonally by (+137, +73) to (265, 201)!
    r.tell('drag 128 128 265 201 384 320 202020');
    await until('window dragged', () => v.frames.length > n1);
    const dragFrame = v.frames[v.frames.length - 1];
    check('diagonal 2D window drag goes as FLAG_COPY', (dragFrame.flags & COPIES) !== 0, dragFrame);
    v.ws.close();
  } finally {
    await r.stop();
  }
}

console.log('3) Real Chromium WebCodecs hybrid VP8 hot-region end-to-end');
{
  const r = await rig(9365, [...blood, '--view-only']);
  const prof = mkdtempSync(join(tmpdir(), 'peek-vc-e2e-'));
  const cdpPort = 9338;
  const chrome = Bun.spawn([
    'chromium', '--headless=new', '--disable-gpu',
    `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${prof}`,
    '--window-size=1920,1200', 'about:blank',
  ], { stdout: 'ignore', stderr: 'ignore' });
  try {
    const page: any = await until('chromium', async () =>
      (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' })).json());
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise(res => { ws.onopen = res; });
    let id = 0;
    const waiting = new Map<number, (v: any) => void>();
    const errors: unknown[] = [];
    const binFrames: Buffer[] = [];
    ws.onmessage = e => {
      const m = JSON.parse(e.data as string);
      if (m.id) { waiting.get(m.id)?.(m.result ?? m); waiting.delete(m.id); }
      else if (m.method === 'Network.webSocketFrameReceived' && m.params.response.opcode === 2) {
        binFrames.push(Buffer.from(m.params.response.payloadData, 'base64'));
      } else if (m.method === 'Runtime.exceptionThrown') {
        errors.push(m.params.exceptionDetails.text);
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        errors.push(m.params.args.map((a: any) => a.description ?? a.value));
      }
    };
    const cdp = (method: string, params = {}) => new Promise<any>(res => { waiting.set(++id, res); ws.send(JSON.stringify({ id, method, params })); });
    const js = async (expression: string) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;
    for (const domain of ['Runtime', 'Page', 'Network']) await cdp(`${domain}.enable`);
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1200, deviceScaleFactor: 1, mobile: false });

    // Open via http://localhost so WebCodecs VideoDecoder runs in a secure context!
    await cdp('Page.navigate', { url: `http://localhost:${r.port}/#${r.token}` });
    const CV = `[...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0]`;
    await until('canvas ready', () => js(`${CV}?.width === 1920 && ${CV}.height === 1080`));
    check('Chromium has WebCodecs VideoDecoder in secure context', await js(`isSecureContext && typeof VideoDecoder === 'function'`) === true);

    // Stream 12 consecutive frames of a 960x540 hot video region beside static stripes!
    await sleep(60); // let probeH264() upgrade vid=2 before hot region starts
    const beforeCount = binFrames.length;
    for (let i = 1; i <= 12; i++) {
      r.tell(`anim 128 128 960 540 ${i}`);
      await until(`hot frame ${i}`, () => binFrames.length >= beforeCount + i);
      await sleep(25);
    }
    const codecs = binFrames.slice(beforeCount).map(videoCodecInFrame).filter(c => c >= 0);
    const h264Frames = codecs.filter(c => c === 1).length;
    check('Chromium received and decoded FMT_VIDEO H.264 hot-region frames', h264Frames >= 6, { total: binFrames.length - beforeCount, codecs });

    // Wait for sharp refine pass after motion stops, then verify static UI stripes outside the region!
    await sleep(300);
    const stripe = await js(`(() => { const d = ${CV}.getContext('2d').getImageData(1500, 10, 1, 1).data; return [d[0], d[1], d[2]]; })()`);
    const hotPx = await js(`(() => { const d = ${CV}.getContext('2d').getImageData(400, 300, 1, 1).data; return [d[0], d[1], d[2]]; })()`);
    check('static UI outside hot region stays exact', stripe[0] === 0x40 && stripe[1] === 0x30 && stripe[2] === 0x20, stripe);
    check('hot video region rendered non-black pixels on canvas', hotPx[0] + hotPx[1] + hotPx[2] > 20, hotPx);
    check('zero Chromium console/runtime errors during VP8 WebCodecs decode', errors.length === 0, errors);
    ws.close();
  } finally {
    chrome.kill();
    await chrome.exited;
    rmSync(prof, { recursive: true, force: true });
    await r.stop();
  }
}

process.exit(bad ? 1 : 0);
