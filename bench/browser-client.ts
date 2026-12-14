// Optional headless Chrome integration for bench/plugins.ts --browser and --hosted.
// Uses an isolated browser profile; never automates the user's browser.
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';

type PairedHost = { base: string; id: string; name: string; host: string; token: string };

export async function verifyBrowser(host: { base: string; token: string }, restart: () => Promise<void>, processStart: string, screenPlugin = false, site?: string, fleet: PairedHost[] = []) {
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
    let notesConnections = 0, jobConnections = 0;
    let frameContext: number | undefined;
    ws.onmessage = e => {
      const m = JSON.parse(e.data as string);
      if (m.method === 'Runtime.executionContextCreated') {
        const context = m.params.context;
        if (context.auxData?.isDefault && context.origin === host.base) frameContext = context.id;
      }
      if (m.method === 'Runtime.executionContextDestroyed' && m.params.executionContextId === frameContext) frameContext = undefined;
      if (m.method === 'Network.webSocketCreated' && new URL(m.params.url).pathname === '/api/frame/jobs/ws') jobConnections++;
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
    async function evaluate(expression: string, contextId?: number, userGesture = false) {
      const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, contextId, userGesture });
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
        if (e.source !== parent) return;
        if (e.data?.t === 'peek-capabilities') window.peekClient = e.data.client;
        if (e.data?.t === 'peek-context') window.peekContext = e.data;
        if (e.data?.t === 'peek-machine-result') (window.machineReplies ??= []).push(e.data);
      });
    ` });
    if (!site || process.argv.includes('--browser')) {
      await call('Page.navigate', { url: `${host.base}/#${host.token}` });
      await until(() => evaluate("document.querySelector('#screen')?.width > 16"), 'built-in screen renders').catch(async error => { console.log('Browser diagnostics:', await evaluate("({message:document.querySelector('#msg')?.textContent,sleep:document.querySelector('#sleep')?.className,canvas:document.querySelector('#screen')?.width,ready:document.readyState,focused:document.hasFocus(),hidden:document.hidden,live:!document.body.classList.contains('stale')})"), errors); throw error; });
      await until(() => evaluate("[...document.querySelectorAll('.pages button')].some(b=>b.textContent==='notes')"), 'plugin page navigation');
      await evaluate("[...document.querySelectorAll('.pages button')].find(b=>b.textContent==='notes').click()");
      await until(() => evaluate("!!document.querySelector('#frame iframe')?.contentDocument?.querySelector('#note')"), 'notes frame');
      await until(() => evaluate("document.querySelector('#frame iframe')?.contentWindow?.peekClient === 'direct'"), 'page capabilities');
      const notesDoc = "document.querySelector('#frame iframe')?.contentDocument";
      await until(() => evaluate(`${notesDoc}?.querySelector('#status')?.textContent.includes('live') && !${notesDoc}?.querySelector('#note')?.disabled`), 'writable Notes page');
      await evaluate(`(() => {
        const doc = ${notesDoc};
        doc.querySelector('#note').value = 'from Chromium';
        doc.querySelector('#form').requestSubmit();
      })()`);
      await until(() => evaluate(`${notesDoc}?.querySelector('#notes')?.textContent.includes('from Chromium') && !${notesDoc}?.querySelector('#note')?.value`), 'Notes action and live snapshot');
      // Restart the host while the same browser tab and frame are open. Its old
      // ticket is now invalid; the parent must acquire and load a new one.
      await restart();
      await until(() => evaluate("document.querySelector('#frame iframe')?.contentDocument?.body.textContent.includes('Notes')"), 'frame after host restart');
      // The new frame must actually have a live, authorized socket, not merely
      // public HTML. The example exposes its status in #status.
      await until(() => evaluate("document.querySelector('#frame iframe')?.contentDocument?.querySelector('#status')?.textContent?.toLowerCase().includes('live')"), 'renewed page socket');
      await evaluate("document.querySelector('#frame-head button').click()");
      await until(() => evaluate("!document.querySelector('#frame iframe')"), 'frame closes');
      // Exercise the real manager inside Settings. Drop the first switch
      // request on its way to the host and verify the SDK never replays it.
      await evaluate("document.querySelector('#b-settings').click()");
      const pluginsTab = "[...document.querySelectorAll('#s-nav button')].find(b=>b.textContent==='Plugins')";
      await until(() => evaluate(`!!${pluginsTab}`), 'Plugins settings');
      await evaluate(`${pluginsTab}.click()`);
      const manager = "document.querySelector('.sp-frame iframe')?.contentWindow";
      const toggle = `${manager}?.document.querySelector('[aria-label="notes on"]')`;
      const enabled = (value: boolean) => evaluate(`${toggle}?.getAttribute('aria-checked') === '${value}' && !${toggle}.disabled`);
      await until(() => enabled(true), 'initial live plugin list');
      await evaluate(`{
        const frame = ${manager}, original = frame.WebSocket.prototype.send;
        frame.writes = 0;
        frame.WebSocket.prototype.send = function(body) {
          if (JSON.parse(body).t === 'on' && ++frame.writes === 1) return this.close();
          original.call(this, body);
        };
        ${toggle}.click();
      }`);
      await until(() => evaluate(`${manager}.document.querySelector('#toast').textContent.includes('Check the current state')`), 'lost write warning');
      await until(() => enabled(true), 'fresh list on reconnect');
      assert.equal(await evaluate(`${manager}.writes`), 1);
      await evaluate(`${toggle}.click()`);
      await until(() => enabled(false), 'disable notes in the manager');
      await evaluate(`${toggle}.click()`);
      await until(() => enabled(true), 'enable notes in the manager');
      await evaluate("document.querySelector('[aria-label=\"Close settings\"]').click()");
      console.log('PASS: plugin manager reconnects without replay and updates switches from the host');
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
      await evaluate("[...document.querySelectorAll('.pages button')].find(b=>b.textContent==='jobs').click()");
      const panel = "document.querySelector('#frame iframe')?.contentWindow";
      await until(() => evaluate(`${panel}?.peekContext?.viewOnly === false`), 'direct page context');
      assert.equal(await evaluate(`${inside}.querySelector('section').hidden`), true, 'direct client stays local');
      await evaluate(`${inside}.querySelector('#completed').click()`);
      await until(() => evaluate(`${panel}?.peekContext?.route === 'completed'`), 'in-panel navigation');
      await evaluate(`${inside}.querySelector('#screen').click()`, undefined, true);
      await until(() => evaluate("!document.querySelector('#frame iframe')"), 'return to direct screen');
      console.log('PASS: Files, Processes and TypeScript starter render, and Jobs can navigate in a direct panel');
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
          const paired = ${JSON.stringify(fleet)};
          const saved = ['/screen/desk/jobs/completed', '/screen/desk/drop'].includes(location.pathname)
            ? paired.map(({ base, ...m }) => ({ ...m, added: 1 })) : [${JSON.stringify(machine)}];
          localStorage.setItem('peek-machines', JSON.stringify(saved));
          const base = ${JSON.stringify(host.base)};
          const local = url => typeof url !== 'string' ? url : paired.reduce((u, m) =>
            u.replace('https://' + m.host + '/', m.base + '/'), url);
          // Keep postMessage's origin check intact when the iframe goes to the
          // isolated loopback machine in place of the production HTTPS origin.
          window.URL = class extends URL {
            constructor(input, ...rest) { super(input === 'https://desk.test' ? base : input, ...rest); }
          };
          const request = window.fetch;
          window.toolbarReads = 0;
          window.operations = [];
          window.fetch = (url, options) => {
            if (typeof url === 'string' && url.includes('/api/operations/')) {
              window.operations.push(options.body instanceof File ? 'file' : JSON.parse(options.body).t);
            }
            if (options?.body?.includes?.('"place":"toolbar"')) window.toolbarReads++;
            return request(local(url), options);
          };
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
      await until(() => evaluate("document.querySelector('.dviews .thumbnail img')?.naturalWidth === 12"), 'synthetic Snapshots thumbnail');
      assert.equal(await evaluate(`(() => {
        const jpeg = document.querySelector('.thumbnail img').src.split(',')[1];
        return Object.values(localStorage).some(value => value.includes(jpeg));
      })()`), false);
      console.log('PASS: hosted Machines renders a synthetic JPEG and keeps it out of browser storage');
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

      const inApp = async (expression: string, gesture = false) => {
        if (frameContext == null) throw new Error('No machine frame');
        return evaluate(expression, frameContext, gesture);
      };
      assert.equal(await evaluate('window.toolbarReads'), 0, 'no discovery before opting in');
      await evaluate(`document.querySelector('#b-pin[aria-pressed="false"]')?.click()`);
      await evaluate("document.querySelector('#b-settings').click()");
      await evaluate("[...document.querySelectorAll('#s-nav button')].find(b => b.textContent.trim() === 'Shortcuts').click()");
      const pin = `[...document.querySelectorAll('.toolbar-settings-provider[data-provider="jobs"] button')].find(b => b.textContent === 'On')`;
      await until(() => evaluate(`!!${pin}`), 'Jobs pin control');
      await evaluate(`${pin}.click()`);
      await until(() => evaluate(`${pin}?.getAttribute('aria-checked') === 'true'`), 'Jobs is pinned');
      await evaluate(`document.querySelector('[aria-label="Close settings"]').click()`);
      const shortcut = `[...document.querySelectorAll('#bar .toolbar-action')].find(b => b.textContent.includes('Run next'))`;
      await until(() => evaluate(`!!${shortcut}`), 'opted-in toolbar button');
      await evaluate(`${shortcut}.click()`);
      await until(() => evaluate(`${shortcut}?.title.includes('Index photos')`), 'toolbar state after one action')
        .catch(async error => {
          console.log('Shortcut state', await evaluate(`({ reads: window.toolbarReads,
            title: ${shortcut}?.title, disabled: ${shortcut}?.disabled,
            error: document.querySelector('.toolbar-error')?.textContent })`), errors);
          throw error;
        });
      await evaluate("document.querySelector('#b-machines').click()");
      const jobs = "[...document.querySelectorAll('.pfilter .pill')].find(b => b.textContent.startsWith('jobs'))";
      await until(() => evaluate(`!!${jobs}`), 'Jobs card filter');
      await evaluate(`${jobs}.click()`);
      const queue = "a[href='/screen/desk/jobs/queue']";
      await until(() => evaluate(`!!document.querySelector("${queue}")`), 'queue card link');
      await evaluate(`document.querySelector("${queue}").click()`);
      await until(() => inApp("window.peekContext?.route === 'queue' && document.querySelectorAll('li').length === 2"), 'queue context and single write');
      const openedJobs = jobConnections;
      await inApp("document.querySelector('#completed').click()", true);
      await until(() => evaluate("location.pathname === '/screen/desk/jobs/completed'"), 'page-owned route');
      await until(() => inApp("document.querySelectorAll('li').length === 1"), 'one completed job');
      await evaluate("document.querySelector('#ppage .dfav').click()");
      await until(() => evaluate("localStorage.getItem('peek-favorite')?.endsWith('/jobs/completed')"), 'favorite keeps app route');
      await evaluate('history.back()');
      await until(() => inApp("window.peekContext?.route === 'queue'"), 'Back into queue');
      assert.equal(await evaluate("document.querySelector('#ppage .dfav').getAttribute('aria-pressed')"), 'false');
      await evaluate('history.forward()');
      await until(() => inApp("window.peekContext?.route === 'completed'"), 'Forward into completed jobs');
      assert.equal(jobConnections, openedJobs, 'route changes must reuse the app socket');
      frameContext = undefined;
      await call('Page.reload');
      await until(() => inApp("window.peekContext?.route === 'completed' && document.querySelectorAll('li').length === 1"), 'bookmarked app state');
      assert.equal(await evaluate('window.desktops'), 0);
      assert.equal(await evaluate('window.toolbarReads'), 0, 'even a pinned action must leave a cold app alone');
      assert.equal(await evaluate("document.querySelector('#ppage .dfav').getAttribute('aria-pressed')"), 'true');
      await until(() => inApp("!document.querySelector('section').hidden"), 'paired Jobs capabilities');
      assert.deepEqual(await evaluate('window.operations'), [], 'no background operation probes');
      const pick = async (button: 'summary' | 'run-other' | 'send', name: string) => {
        await inApp(`document.querySelector('#${button}').click()`, true);
        const choice = `[...document.querySelectorAll('dialog .op-choice')].find(b => b.textContent.includes('${name}'))`;
        await until(() => evaluate(`${choice}?.disabled === false`), 'compatible ' + name).catch(async error => {
          console.log('Picker state', await evaluate("document.querySelector('dialog')?.textContent"),
            await inApp("document.querySelector('output').textContent"), errors);
          throw error;
        });
        if (button === 'run-other') {
          await until(() => evaluate("!![...document.querySelectorAll('.op-choice:disabled')].find(b => b.textContent.includes('Laptop') && b.textContent.includes('View only'))"), 'read-only write target disabled');
        }
        await evaluate(`${choice}.click()`);
      };
      const result = (text: string) => until(() => inApp(`document.querySelector('output').textContent.includes('${text}')`), text);
      await pick('summary', 'Laptop');
      await result('3 waiting · 0 completed');
      await pick('run-other', 'Studio');
      await until(() => evaluate("!!document.querySelector('dialog .operation-approve')"), 'explicit write approval');
      await evaluate("document.querySelector('dialog .operation-cancel').click()");
      await result('cancelled');
      assert.equal(await evaluate("window.operations.filter(t => t === 'grant').length"), 1, 'no grant for cancelled write');
      await pick('run-other', 'Studio');
      await until(() => evaluate("!!document.querySelector('dialog .operation-approve')"), 'second write approval');
      await evaluate("document.querySelector('dialog .operation-approve').click()");
      await result('2 waiting · 1 completed');
      await pick('summary', 'Studio');
      await result('2 waiting · 1 completed');
      const replies = await inApp('window.machineReplies');
      assert.equal(replies.length, 8);
      for (const m of fleet) for (const privateValue of [m.host, m.token, m.id]) {
        assert.ok(!JSON.stringify(replies).includes(privateValue), 'frame reply leaked machine details');
      }
      assert.equal(await evaluate('window.desktops'), 0);
      console.log('PASS: picker with three paired hosts, read-only totals, cancellation, explicit one-job approval and private handles');
      await inApp("document.querySelector('#settings').click()", true);
      await until(() => evaluate("location.pathname === '/screen/desk/plugins/jobs'"), 'open own settings');
      await until(() => inApp("location.pathname === '/p/plugins/' && document.querySelector('.row.open')?.textContent.includes('jobs')"), 'Jobs settings expanded');
      assert.equal(await evaluate('window.desktops'), 0);
      console.log('PASS: opt-in shortcut, scoped card link, Back, Forward, reload and own settings with no replay or desktop connection');

      const inspect = site + '/screen/desk/processes/cpu-' + process.pid + '-';
      await call('Page.navigate', { url: inspect + processStart });
      await until(() => inApp(`document.querySelector('tr[aria-selected=true] .pid')?.textContent === '${process.pid}'`), 'specific process selected');
      await call('Page.navigate', { url: inspect + '0' });
      await until(() => inApp("document.querySelector('#route-status')?.textContent.includes('reused')"), 'stale PID rejected');
      assert.equal(await inApp("!!document.querySelector('tr[aria-selected=true]')"), false);
      assert.equal(await evaluate('window.desktops'), 0);
      assert.deepEqual(errors, []);
      console.log('PASS: Processes verifies the start time before selecting a PID');

      frameContext = undefined;
      await call('Page.navigate', { url: site + '/screen/desk/drop' });
      await until(() => inApp("location.pathname === '/p/drop/' && document.querySelector('form')?.hidden === false"), 'Drop ready');
      await inApp(`document.querySelector('[data-mode=source]').click()`);
      await until(() => inApp("document.querySelector('#source').options.length === 2"), 'shared folder listing');
      await inApp(`(() => {
        const list = document.querySelector('#source');
        list.selectedIndex = 1;
        list.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await pick('send', 'Studio');
      await until(() => evaluate("document.querySelector('dialog .operation-approve') && document.querySelector('dialog').textContent.includes('outgoing.txt')"), 'file name in approval');
      assert.equal(await evaluate("window.operations.includes('file')"), false);
      await evaluate("document.querySelector('dialog .operation-approve').click()");
      await result('Saved to');
      assert.equal(await evaluate("window.operations.filter(t => t === 'file').length"), 1);
      assert.equal(await evaluate('window.desktops'), 0);
      assert.deepEqual(errors, []);
      console.log('PASS: hosted Drop chooses a second machine, shows the file for approval and uploads it once');
    }
  } finally {
    ws?.close(); browser.kill(); await browser.exited;
    for (let i = 0; ; i++) {
      try { await rm(profile, {recursive:true,force:true}); break; }
      catch (error) { if (i===30) throw error; await Bun.sleep(100); }
    }
  }
}
