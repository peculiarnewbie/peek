// bun measure.ts <hosted site's files> [--loads 12] [--what load,throttled,firefox,memory,overlay,screencast] [--gpu]
// Cold loads of the welcome screen, Blood's (.out/site) and the current client's, taking turns. Each load has a
// browser context (cache, storage, renderer) of its own. Appends to loads.jsonl; prints medians.
import { appendFileSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { chromium, firefox } from './browser';
import { serve } from './serve';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { loads: { type: 'string', default: '12' },
  what: { type: 'string', default: 'load,throttled,memory,overlay' }, gpu: { type: 'boolean' } } });
const loads = Number(values.loads);
const GPU = values.gpu ? ['--enable-gpu', '--enable-unsafe-webgpu', '--enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan', '--use-angle=vulkan', '--ignore-gpu-blocklist'] : [];
const blood = serve('.out/site'), solid = serve(positionals[0]!);
const SITES = [['solid', solid, '/'], ['blood', blood, '/welcome.html']] as const;
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s.length % 2 ? s[s.length >> 1]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2; };
const rows: Record<string, any>[] = [];
const keep = (row: Record<string, any>) => { rows.push(row); appendFileSync('loads.jsonl', JSON.stringify({ ...row, gpu: values.gpu || undefined }) + '\n'); };
function sum(what: string, keys: string[]) {
  for (const site of ['solid', 'blood', 'blood-strip', 'html', 'bare']) {
    const mine = rows.filter(r => r.what === what && r.site === site);
    if (mine.length) console.log(what.padEnd(11), site, `n=${mine.length}`, keys.map(k => { const v = mine.map(r => r[k]); return `${k} ${Math.round(median(v) * 10) / 10} (${Math.round(Math.min(...v))}-${Math.round(Math.max(...v))})`; }).join('  '));
  }
}
// Blood paints everything in one go, text last: note the end of the frame its first text is in.
const HOOK = `(() => { const real = CanvasRenderingContext2D.prototype.fillText; let once = false;
  CanvasRenderingContext2D.prototype.fillText = function (...a) { if (!once) { once = true; requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => { window.bloodDrawn = performance.now(); }; c.port2.postMessage(0); }); } return real.apply(this, a); }; })()`;
const FCP = `performance.getEntriesByName('first-contentful-paint')[0]?.startTime`;

if (/load|throttled/.test(values.what)) {
  const b = await chromium(GPU);
  try {
    for (const what of ['load', 'throttled'].filter(w => values.what.split(',').includes(w))) for (let i = -1; i < loads; i++) {
      for (const [site, server, path] of i % 2 ? SITES : [...SITES].reverse()) {
        const p = await b.page();
        await p.call('Page.addScriptToEvaluateOnNewDocument', { source: HOOK });
        if (what === 'throttled') {
          await p.call('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8 });
          await p.call('Emulation.setCPUThrottlingRate', { rate: 4 });
        }
        server.sent.length = 0;
        await p.go(server.url + path);
        const drawn = await p.until(site === 'blood' ? 'window.bloodDrawn' : FCP, 30000);
        const fcp = await p.until(FCP);
        await Bun.sleep(what === 'load' ? 150 : 50);
        if (i >= 0) keep({ what, site, drawn, fcp, bytes: server.sent.reduce((n, r) => n + r.bytes, 0), requests: server.sent.length }); // the first pair warms the browser up
        await p.close();
      }
    }
  } finally { await b.stop(); }
  for (const what of ['load', 'throttled']) sum(what, ['drawn', 'fcp', 'bytes', 'requests']);
}

if (values.what.includes('screencast')) {
  // From the click on "go" to the first picture that has the page's text in it, by the browser's own clock.
  const b = await chromium(GPU);
  try {
    for (let i = -1; i < loads; i++) for (const [site, server, path] of i % 2 ? SITES : [...SITES].reverse()) {
      const p = await b.page();
      const frames: { at: number; size: number }[] = [];
      b.on(m => { if (m.method === 'Page.screencastFrame') { frames.push({ at: m.params.metadata.timestamp, size: m.params.data.length }); void p.call('Page.screencastFrameAck', { sessionId: m.params.sessionId }).catch(() => {}); } });
      await p.call('Page.startScreencast', { format: 'png' });
      await p.go(server.url + path);
      await Bun.sleep(700);
      const origin = await p.evaluate('performance.timeOrigin') / 1000;
      const full = Math.max(...frames.map(f => f.size)) * 0.9;
      const seen = (frames.find(f => f.at > origin && f.size > full)!.at - origin) * 1000;
      if (i >= 0) keep({ what: 'screencast', site, seen });
      await p.close();
    }
  } finally { await b.stop(); }
  sum('screencast', ['seen']);
}

if (values.what.includes('firefox')) {
  const b = await firefox(values.gpu ? { 'dom.webgpu.enabled': true, 'gfx.webgpu.ignore-blocklist': true } : {});
  try {
    await b.call('script.addPreloadScript', { functionDeclaration: `() => { ${HOOK} }` });
    for (let i = -1; i < loads; i++) for (const [site, server, path] of i % 2 ? SITES : [...SITES].reverse()) {
      const p = await b.page();
      server.sent.length = 0;
      await p.go(server.url + path);
      // Firefox counts a canvas with nothing on it yet as contentful, so only Blood's own time is of use.
      const fcp = await p.until(FCP, 20000), drawn = site === 'blood' ? await p.until('window.bloodDrawn') : fcp;
      const webgpu = site === 'blood' && server.sent.some(r => r.path.endsWith('.wgsl'));
      if (i >= 0) keep({ what: 'firefox', site, drawn, fcp, webgpu });
      await p.close();
    }
  } finally { await b.stop(); }
  sum('firefox', ['drawn', 'fcp']);
}

const pss = (pid: number) => Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))![1]) / 1024;
const processes = async (b: any) => (await b.call('SystemInfo.getProcessInfo')).processInfo as { type: string; id: number; cpuTime: number }[];
if (values.what.includes('memory')) {
  // A browser of its own each time: the page's renderer, and all of the browser's processes.
  for (let i = 0; i < Math.min(loads, 5); i++) for (const [site, server, path] of i % 2 ? SITES : [...SITES].reverse()) {
    const b = await chromium(GPU);
    try {
      const p = await b.page();
      await p.go(server.url + path);
      await Bun.sleep(2000);
      const heap = (await p.call('Performance.enable'), await p.call('Performance.getMetrics')).metrics.find((m: any) => m.name === 'JSHeapUsedSize').value / 1048576;
      const ps = await processes(b);
      const each = ps.map(x => { try { return { type: x.type, mb: pss(x.id) }; } catch { return { type: x.type, mb: 0 }; } });
      keep({ what: 'memory', site, renderer: Math.max(...each.filter(e => e.type === 'renderer').map(e => e.mb)), gpuProcess: each.find(e => e.type === 'GPU')?.mb ?? 0, all: each.reduce((n, e) => n + e.mb, 0), heap });
    } finally { await b.stop(); }
  }
  sum('memory', ['renderer', 'gpuProcess', 'all', 'heap']);
}

if (values.what.includes('overlay')) {
  // The same moving canvas with Blood's toolbar above it, over the whole page or only as tall as itself, with one
  // of HTML, and with nothing: CPU of all the browser's processes per frame. Headless Chromium composites in software.
  const b = await chromium(GPU);
  try {
    const kinds = ['blood', 'blood-strip', 'html', 'bare'];
    for (let i = 0; i < 4; i++) for (const site of i % 2 ? [...kinds].reverse() : kinds) {
      const p = await b.page({ width: 1920, height: 1080 });
      await p.go(blood.url + '/desktop.html' + '#' + site);
      await Bun.sleep(700);
      const cpu = async () => (await processes(b)).reduce((n, x) => n + x.cpuTime, 0) * 1000;
      const [c0, f0] = [await cpu(), await p.evaluate('({ ...seen })')];
      await Bun.sleep(2500);
      const [c1, f1] = [await cpu(), await p.evaluate('({ ...seen })')];
      keep({ what: 'overlay', site, fps: (f1.frames - f0.frames) / 2.5, cpuPerFrame: (c1 - c0) / (f1.frames - f0.frames), bloodSteps: (f1.steps ?? 0) - (f0.steps ?? 0) });
      await p.close();
    }
  } finally { await b.stop(); }
  sum('overlay', ['fps', 'cpuPerFrame', 'bloodSteps']);
}
blood.stop(); solid.stop();
