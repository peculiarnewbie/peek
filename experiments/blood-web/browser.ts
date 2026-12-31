// Headless Chromium (DevTools protocol) and Firefox (WebDriver BiDi), each with a profile of its own that is
// removed afterwards. Never the user's browser.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function socket(url: string) {
  const ws = new WebSocket(url);
  await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error('no debugger at ' + url)); });
  let id = 0;
  const waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
  const listeners: ((m: any) => void)[] = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data as string);
    const p = waiting.get(m.id);
    if (!p) { for (const f of listeners) f(m); return; }
    waiting.delete(m.id);
    if (m.error) p.no(new Error(typeof m.error === 'string' ? `${m.error}: ${m.message}` : m.error.message)); else p.ok(m.result);
  };
  const call = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((ok, no) => {
    waiting.set(++id, { ok, no });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  return { call, on: (f: (m: any) => void) => listeners.push(f), close: () => ws.close() };
}

async function until<T>(f: () => Promise<T>, what: string, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await f(); if (v) return v; } catch {}
    if (Date.now() > end) throw new Error('timed out: ' + what);
    await Bun.sleep(25);
  }
}

export async function chromium(flags: string[] = []) {
  const profile = await mkdtemp(join(tmpdir(), 'blood-web-'));
  const proc = Bun.spawn(['chromium', '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, ...flags, 'about:blank'], { stdout: 'ignore', stderr: 'ignore' });
  const [port, path] = (await until(() => readFile(join(profile, 'DevToolsActivePort'), 'utf8'), 'chromium')).split('\n');
  const s = await socket(`ws://127.0.0.1:${port}${path}`);
  return {
    pid: proc.pid, call: s.call, on: s.on,
    async page(size = { width: 1000, height: 1100 }, scale = 1, mobile = false) {
      const { browserContextId } = await s.call('Target.createBrowserContext');
      const { targetId } = await s.call('Target.createTarget', { url: 'about:blank', browserContextId, ...size });
      const { sessionId } = await s.call('Target.attachToTarget', { targetId, flatten: true });
      const call = (method: string, params: object = {}) => s.call(method, params, sessionId);
      const log: string[] = [];
      s.on(m => {
        if (m.sessionId !== sessionId) return;
        if (m.method === 'Runtime.exceptionThrown') log.push('exception: ' + (m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text));
        if (m.method === 'Runtime.consoleAPICalled') log.push(m.params.type + ': ' + m.params.args.map((a: any) => a.value ?? a.description).join(' '));
        if (m.method === 'Log.entryAdded') log.push(m.params.entry.level + ': ' + m.params.entry.text);
      });
      for (const d of ['Page', 'Runtime', 'Log', 'Network']) await call(d + '.enable');
      await call('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: scale, mobile });
      await call('Emulation.setFocusEmulationEnabled', { enabled: true });
      const evaluate = async (expression: string) => {
        const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
      };
      return {
        call, log, evaluate, targetId,
        until: (js: string, ms?: number) => until(() => evaluate(js), js, ms),
        go: (url: string) => call('Page.navigate', { url }),
        async shot(file: string) { await Bun.write(file, Buffer.from((await call('Page.captureScreenshot', { format: 'png' })).data, 'base64')); },
        async click(x: number, y: number, more: object = {}) {
          for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
            await call('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...more });
        },
        async key(key: string, code = key, windowsVirtualKeyCode = 0, modifiers = 0, text?: string) {
          await call('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, modifiers, text });
          await call('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode, modifiers });
        },
        close: () => s.call('Target.disposeBrowserContext', { browserContextId }),
      };
    },
    async stop() { try { await Promise.race([s.call('Browser.close'), Bun.sleep(2000)]); } catch {} s.close(); proc.kill(); await proc.exited; await rm(profile, { recursive: true, force: true }); },
  };
}

export async function firefox(prefs: Record<string, unknown> = {}) {
  const profile = await mkdtemp(join(tmpdir(), 'blood-web-ff-'));
  await Bun.write(join(profile, 'user.js'), Object.entries({ 'app.update.enabled': false, 'browser.shell.checkDefaultBrowser': false,
    'datareporting.policy.dataSubmissionEnabled': false, 'toolkit.telemetry.reportingpolicy.firstRun': false, 'network.captive-portal-service.enabled': false,
    'network.connectivity-service.enabled': false, 'remote.active-protocols': 1, ...prefs }).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n'));
  const proc = Bun.spawn(['firefox', '--headless', '--no-remote', '--profile', profile, '--remote-debugging-port=0', '--width', '1000', '--height', '1100', 'about:blank'],
    { stdout: 'ignore', stderr: 'pipe' });
  let err = '';
  void (async () => { for await (const c of proc.stderr) err += new TextDecoder().decode(c); })();
  const base = await until(async () => /WebDriver BiDi listening on (ws:\S+)/.exec(err)?.[1], 'firefox', 30000);
  const s = await socket(base + '/session');
  await s.call('session.new', { capabilities: {} });
  await s.call('session.subscribe', { events: ['log.entryAdded'] });
  const log: string[] = [];
  s.on(m => { if (m.method === 'log.entryAdded') log.push(m.params.level + ': ' + m.params.text); });
  return {
    pid: proc.pid, log, call: s.call,
    async page() {
      const { userContext } = await s.call('browser.createUserContext');
      const { context } = await s.call('browsingContext.create', { type: 'tab', userContext });
      await s.call('browsingContext.setViewport', { context, viewport: { width: 1000, height: 1100 } });
      const evaluate = async (expression: string) => {
        const r = await s.call('script.evaluate', { expression: `(async()=>JSON.stringify(await (${expression})))()`, target: { context }, awaitPromise: true, userActivation: true });
        if (r.type === 'exception') throw new Error(r.exceptionDetails.text);
        return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
      };
      const act = (actions: object[]) => s.call('input.performActions', { context, actions });
      return {
        evaluate, context,
        until: (js: string, ms?: number) => until(() => evaluate(js), js, ms),
        go: (url: string, wait = 'none') => s.call('browsingContext.navigate', { context, url, wait }),
        async shot(file: string) { await Bun.write(file, Buffer.from((await s.call('browsingContext.captureScreenshot', { context })).data, 'base64')); },
        click: (x: number, y: number) => act([{ type: 'pointer', id: 'm', actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }]),
        type: (text: string) => act([{ type: 'key', id: 'k', actions: [...text].flatMap(value => [{ type: 'keyDown', value }, { type: 'keyUp', value }]) }]),
        close: () => s.call('browser.removeUserContext', { userContext }),
      };
    },
    async stop() { try { await Promise.race([s.call('browser.close'), Bun.sleep(3000)]); } catch {} s.close(); proc.kill(); await proc.exited; await rm(profile, { recursive: true, force: true }); },
  };
}
