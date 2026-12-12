// Optional headless Chrome integration for bench/plugins.ts --browser and --hosted.
// Uses an isolated browser profile; never automates the user's browser.
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';

export async function verifyBrowser(host: { base: string; token: string }, restart: () => Promise<void>, screenPlugin = false, site?: string) {
  const profile = await mkdtemp(join(tmpdir(), 'peek-browser-'));
  assert.equal(dirname(profile), resolve(tmpdir()));
  const chrome = process.env.PEEK_TEST_CHROME || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome');
  const browser = Bun.spawn([chrome, '--headless', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdout: 'ignore', stderr: 'ignore' });
  let ws: WebSocket | undefined;
  async function until<T>(fn: () => Promise<T>, label: string): Promise<T> {
    for (let i = 0; i < 200; i++) {
      try { const value = await fn(); if (value) return value; } catch {}
      await Bun.sleep(50);
    }
    throw new Error(`Browser check timed out: ${label}`);
  }
  try {
    const port = await until(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0], 'debugger');
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as any[];
    ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => { ws!.onopen = () => resolve(); ws!.onerror = () => reject(new Error('debugger unavailable')); });
    let next = 0;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    const errors: string[] = [];
    let genericScreenSocket = false;
    let notesConnections = 0;
    ws.onmessage = e => {
      const m = JSON.parse(e.data as string);
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      if (m.method === 'Network.webSocketCreated' && new URL(m.params.url).pathname === '/api/frame/notes/ws') notesConnections++;
      if (m.method === 'Network.webSocketCreated' && m.params.url.includes('/api/frame/screen-experiment/ws?') && new URL(m.params.url).searchParams.has('ticket')) genericScreenSocket = true;
      if (m.id) {
        const p = pending.get(m.id); pending.delete(m.id);
        if (m.error) p?.reject(new Error(m.error.message)); else p?.resolve(m.result);
      }
    };
    const call = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
      const id = ++next; pending.set(id, { resolve, reject }); ws!.send(JSON.stringify({ id, method, params }));
    });
    async function evaluate(expression: string) {
      const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
      return response.result.value;
    }
    await call('Runtime.enable');
    await call('Network.enable');
    await call('Page.enable');
    await call('Page.bringToFront');
    await call('Emulation.setFocusEmulationEnabled', { enabled: true });
    await call('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('peek-pause','0')" });
    await call('Page.addScriptToEvaluateOnNewDocument', { source: `
      addEventListener('message', e => {
        if (e.source === parent && e.data?.t === 'peek-capabilities') window.peekClient = e.data.client;
      });
    ` });
    if (!site || process.argv.includes('--browser')) {
      await call('Page.navigate', { url: `${host.base}/#${host.token}` });
      await until(() => evaluate("document.querySelector('#screen')?.width > 16"), 'built-in screen renders').catch(async error => { console.log('Browser diagnostics:', await evaluate("({message:document.querySelector('#msg')?.textContent,sleep:document.querySelector('#sleep')?.className,canvas:document.querySelector('#screen')?.width,ready:document.readyState,focused:document.hasFocus(),hidden:document.hidden,live:!document.body.classList.contains('stale')})"), errors); throw error; });
      await until(() => evaluate("[...document.querySelectorAll('.pages button')].some(b=>b.textContent==='notes')"), 'plugin page navigation');
      await evaluate("[...document.querySelectorAll('.pages button')].find(b=>b.textContent==='notes').click()");
      await until(() => evaluate("!!document.querySelector('#frame iframe')?.contentDocument?.querySelector('#note')"), 'notes frame');
      await until(() => evaluate("document.querySelector('#frame iframe')?.contentWindow?.peekClient === 'direct'"), 'page capabilities');
      // Restart the host while the same browser tab and frame are open. Its old
      // ticket is now invalid; the parent must acquire and load a new one.
      await restart();
      await until(() => evaluate("document.querySelector('#frame iframe')?.contentDocument?.body.textContent.includes('Notes')"), 'frame after host restart');
      // The new frame must actually have a live, authorized socket, not merely
      // public HTML. The example exposes its status in #status.
      await until(() => evaluate("document.querySelector('#frame iframe')?.contentDocument?.querySelector('#status')?.textContent?.toLowerCase().includes('live')"), 'renewed page socket');
      await evaluate("document.querySelector('#frame-head button').click()");
      await until(() => evaluate("!document.querySelector('#frame iframe')"), 'frame closes');
      const inside = "document.querySelector('#frame iframe')?.contentDocument";
      for (const app of ['files', 'processes', 'sdk-demo']) {
        const button = `[...document.querySelectorAll('.pages button')].find(b=>b.textContent==='${app}')`;
        await until(() => evaluate(`!!${button}`), app + ' toolbar button');
        await evaluate(`${button}.click()`);
        if (app === 'sdk-demo') {
          await until(() => evaluate(`${inside}?.querySelector('#status')?.textContent === 'Connected'`), 'TypeScript starter');
          await evaluate(`${inside}.querySelector('#increment').click()`);
          await until(() => evaluate(`${inside}?.querySelector('#counter')?.textContent === 'Count: 1'`), 'counter update');
          await evaluate(`{ const doc = ${inside}; doc.querySelector('#message').value = 'hello'; doc.querySelector('#send').click(); }`);
          await until(() => evaluate(`${inside}?.querySelector('#reply')?.textContent === 'hello'`), 'correlated echo');
        } else {
          await until(() => evaluate(`${inside}?.querySelector('#rows tr') != null`), app + ' data');
        }
        await evaluate("document.querySelector('#frame-head button').click()");
        await until(() => evaluate("!document.querySelector('#frame iframe')"), app + ' closes');
      }
      console.log('PASS: Files, Processes and the TypeScript starter use the page SDK in Chromium');
      if (screenPlugin) {
        await evaluate("[...document.querySelectorAll('.pages button')].find(b=>b.textContent==='screen-experiment').click()");
        await until(() => evaluate("document.querySelector('#frame iframe')?.contentDocument?.querySelector('#screen')?.width > 16"), 'screen plugin renders');
        assert.ok(genericScreenSocket, 'screen plugin bypassed its generic socket');
        await evaluate("document.querySelector('#frame iframe').contentDocument.querySelector('#b-sleep').click()");
        await until(() => evaluate("document.querySelector('#frame iframe')?.contentDocument?.querySelector('#sleep')?.classList.contains('show')"), 'screen plugin pauses');
        await evaluate("document.querySelector('#frame iframe').contentDocument.querySelector('#b-sleep').click()");
        await until(() => evaluate("!document.querySelector('#frame iframe')?.contentDocument?.querySelector('#sleep')?.classList.contains('show')"), 'screen plugin resumes');
        console.log('PASS: experimental screen page renders through the generic ticketed socket and its pause/resume controls work');
      }
      assert.deepEqual(errors, []);
      console.log('PASS: headless Chrome renders built-in screen, opens a plugin frame, renews authorization after host restart, and closes the frame');
    }
    if (site) {
      const { id } = await (await fetch(`${host.base}/.well-known/peek`)).json() as { id: string };
      const machine = { id, host: 'desk.test', name: 'Desk', token: host.token, added: 1 };
      // Resolve the hosted client's HTTPS machine to the isolated HTTP host.
      // Real requests, tickets, frames and sockets, without Tailscale or TLS.
      await call('Page.setBypassCSP', { enabled: true });
      await call('Page.addScriptToEvaluateOnNewDocument', { source: `
        if (location.origin === ${JSON.stringify(site)} && window === top) {
          localStorage.setItem('peek-machines', JSON.stringify([${JSON.stringify(machine)}]));
          const base = ${JSON.stringify(host.base)};
          const local = url => typeof url === 'string' ? url.replace('https://desk.test/', base + '/') : url;
          const request = window.fetch;
          window.fetch = (url, options) => request(local(url), options);
          const proto = HTMLIFrameElement.prototype, src = Object.getOwnPropertyDescriptor(proto, 'src');
          Object.defineProperty(proto, 'src', { ...src, set(url) { src.set.call(this, local(url)); } });
          const attribute = proto.setAttribute;
          proto.setAttribute = function(k, v) { attribute.call(this, k, k === 'src' ? local(v) : v); };
          window.desktops = 0;
          window.WebSocket = class extends WebSocket {
            constructor(url, ...args) {
              if (String(url).startsWith('wss://desk.test/ws?')) window.desktops++;
              super(String(url).replace('wss://desk.test/', base.replace('http:', 'ws:') + '/'), ...args);
              const elapsed = () => Math.round(performance.now() - window.clicked);
              const timing = window.timing = { socket: elapsed(), active: new URL(url).searchParams.get('vis') };
              this.addEventListener('open', () => timing.open = elapsed(), { once: true });
              const received = e => { if (typeof e.data !== 'string') {
                timing.frame = elapsed();
                this.removeEventListener('message', received);
              } };
              this.addEventListener('message', received);
            }
            send(data) {
              if (typeof data === 'string' && data.includes('"t":"ack"')) window.drawn ??= performance.now();
              if (typeof data === 'string' && data.includes('"t":"vis"')) window.visible = JSON.parse(data).v;
              super.send(data);
            }
          };
        }
      ` });
      const opened = notesConnections;
      await call('Page.navigate', { url: site + '/screen/desk/notes' });
      const frame = "!!document.querySelector('#ppage iframe')?.src.includes('#ticket=')";
      await until(() => evaluate(frame), 'hosted app ticket');
      await until(async () => notesConnections > opened, 'hosted app socket').catch(async error => {
        console.log('Hosted frame', await evaluate("new URL(document.querySelector('#ppage iframe').src).origin"), errors);
        throw error;
      });
      assert.equal(await evaluate('window.desktops'), 0);
      await evaluate("document.querySelector('#ppage .dfav').click()");
      await until(() => evaluate("localStorage.getItem('peek-favorite')?.endsWith('/notes')"), 'favorite app');
      const firstFrame = () => until(() => evaluate("window.drawn && window.drawn - window.clicked"), 'hosted desktop first frame')
        .catch(async error => {
          console.log('Hosted screen', await evaluate(`({ path: location.pathname, sockets: window.desktops, visible: window.visible,
            paused: document.body.classList.contains('sleeping'), message: document.querySelector('#msg')?.textContent,
            width: document.querySelector('#screen')?.width, timing: window.timing })`), errors);
          throw error;
        });
      await evaluate("window.clicked = performance.now(); document.querySelector('#ppage .ptab').click()");
      const ms = await firstFrame();
      const fromApp = await evaluate("window.timing");
      assert.equal(fromApp.active, '1', 'desktop must request the first frame in the handshake');
      assert.equal(await evaluate('window.desktops'), 1);
      await evaluate('history.back()');
      await until(() => evaluate(frame), 'return to warm app');
      await until(() => evaluate("window.visible === false"), 'paused desktop');
      await evaluate("document.querySelector('#ppage .ptab').click()");
      await until(() => evaluate("location.pathname === '/screen/desk' && !document.querySelector('#ppage')"), 'return to screen');
      await until(() => evaluate("window.visible === true"), 'resumed desktop');
      assert.equal(await evaluate('window.desktops'), 1);
      console.log(`Hosted app to Screen: socket open ${fromApp.open} ms, frame received ${fromApp.frame} ms, drawn ${ms.toFixed(1)} ms`);
      await evaluate('history.back()');
      await until(() => evaluate(frame), 'app tabs');
      await evaluate("document.querySelector('#ppage-head button').click()");
      const open = "a[href='/screen/desk/notes']";
      const manage = "a[href='/screen/desk/plugins']";
      await until(() => evaluate(`!!document.querySelector("${open}") && !!document.querySelector("${manage}")`), 'machine Open and Manage');
      await evaluate("[...document.querySelectorAll('.pfilter .pill')].find(b=>b.textContent.startsWith('vitals')).click()");
      await until(() => evaluate("document.querySelector('.dviews .pasof')?.textContent.startsWith('Updated')"), 'filtered card and timestamp');
      await evaluate("[...document.querySelectorAll('.dtabs button')].find(b=>b.textContent==='Plugins').click()");
      for (const layout of ['.prows', '.pgrid']) {
        await until(() => evaluate(`!!document.querySelector("${layout} ${open}") && !!document.querySelector("${layout} ${manage}") &&
          !!document.querySelector("${layout} [title='Restart notes on Desk']")`), layout + ' actions');
        if (layout === '.prows') await evaluate("document.querySelector('.pseg button:last-child').click()");
      }
      await evaluate(`document.querySelector("${open}").click()`);
      await until(() => evaluate(frame), 'opening from Plugins');
      assert.equal(await evaluate('window.desktops'), 1);
      console.log('PASS: app favorite, filtered card timestamp, direct app links, management and recovery in both fleet layouts');
      await evaluate("document.querySelector('#ppage-head button').click()");
      await until(() => evaluate("!!document.querySelector('.dopen')"), 'machine list');
      // Let the host release capture before the regular machine click.
      await Bun.sleep(6000);
      await evaluate("window.drawn = null; window.clicked = performance.now(); document.querySelector('.dopen').click()");
      const direct = await firstFrame();
      const fromList = await evaluate("window.timing");
      assert.equal(fromList.active, '1');
      assert.deepEqual(errors, []);
      console.log(`Machine to Screen: socket open ${fromList.open} ms, frame received ${fromList.frame} ms, drawn ${direct.toFixed(1)} ms`);
      assert.ok(ms < 500 && direct < 500, `first frame took at least 500 ms (app ${ms.toFixed(1)}, machine ${direct.toFixed(1)})`);
      console.log('PASS: cold app opens without desktop, warm switching pauses and resumes one socket, both desktop paths draw in under 500 ms');
    }
  } finally {
    ws?.close(); browser.kill(); await browser.exited;
    for (let i = 0; ; i++) {
      try { await rm(profile, {recursive:true,force:true}); break; }
      catch (error) { if (i===30) throw error; await Bun.sleep(100); }
    }
  }
}
