// Runs .out/site in headless Chromium at a phone's size, with two made-up machines, one of which answers.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const site = join(import.meta.dir, '../.out/site');
let sent = 0;
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
  const path = new URL(req.url).pathname;
  const file = Bun.file(site + (path === '/' || path.startsWith('/screen/') ? '/index.html' : path));
  if (!await file.exists()) return new Response('', { status: 404 });
  const small = Bun.spawnSync(['brotli', '-q', '11', '-c'], { stdin: file }).stdout;
  sent += small.length; console.log(path, small.length);
  return new Response(small, { headers: { 'content-type': file.type, 'content-encoding': 'br' } });
} });
const dir = mkdtempSync(join(tmpdir(), 'peek-spike-'));
const chrome = Bun.spawn(['chromium', '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + dir, '--no-first-run', 'about:blank'], { stderr: 'pipe', stdout: 'ignore' });
let log = ''; const read = chrome.stderr.getReader();
while (!/ws:\/\/\S+/.test(log)) log += new TextDecoder().decode((await read.read()).value);
const list = await (await fetch(`http://${new URL(log.match(/ws:\/\/\S+/)![0]).host}/json`)).json();
const ws = new WebSocket(list.find((t: any) => t.type === 'page').webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
let n = 0; const waiting = new Map<number, (v: any) => void>();
const call = (method: string, params = {}) => new Promise<any>(r => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id) waiting.get(m.id)?.(m.result ?? m);
  if (m.method === 'Runtime.exceptionThrown' || m.method === 'Runtime.consoleAPICalled') console.log('page:', JSON.stringify(m.params).slice(0, 300));
  if (m.method === 'Fetch.requestPaused') void call('Fetch.fulfillRequest', { requestId: m.params.requestId,
    responseCode: m.params.request.url.includes('hp-book') ? 200 : 502, body: btoa('{}'), responseHeaders: [{ name: 'access-control-allow-origin', value: '*' }] });
};
const run = async (expression: string) => (await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;
await call('Runtime.enable'); await call('Page.enable');
await call('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
await call('Emulation.setDeviceMetricsOverride', { width: 400, height: 640, deviceScaleFactor: 2, mobile: true });
const url = `http://127.0.0.1:${server.port}/`;
await call('Page.navigate', { url }); await Bun.sleep(700);
await run(`localStorage.setItem('spike-machines', 'hp-book\\thp-book.tail1234.ts.net\\ndesk\\tdesk.tail1234.ts.net')`);
sent = 0; await call('Page.navigate', { url: url + '?2' }); await Bun.sleep(1200);
console.log('sent', sent, 'text:', await run('document.body.innerText'), '\nlinks:', await run(`[...document.querySelectorAll('a')].map(a => a.getAttribute('href')).join(' ')`), 'found:', await run(`find('desk.tail')`));
writeFileSync(join(site, '../list.png'), Buffer.from((await call('Page.captureScreenshot')).data, 'base64'));
await run(`document.querySelector('.dopen').click()`); await Bun.sleep(300);
console.log('opened:', await run(`location.pathname + ' desktop=' + document.documentElement.dataset.desktop + ' ' + document.body.innerText`));
await run('history.back()'); await Bun.sleep(300);
console.log('back:', await run(`location.pathname + ' desktop=' + document.documentElement.dataset.desktop + ' cards=' + document.querySelectorAll('.dcard').length`));
ws.close(); chrome.kill(); await chrome.exited; server.stop(true); rmSync(dir, { recursive: true, force: true });
