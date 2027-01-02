// bun checks.ts <hosted site's files> [chromium|firefox]    What a web client can't lose, tried on Blood's welcome
// and desktop screens and, where it says "solid", on the current client's. Prints what happened; asserts nothing.
import { chromium, firefox } from './browser';
import { serve } from './serve';

const [dir, which = 'chromium'] = process.argv.slice(2);
const blood = serve('.out/site'), solid = serve(dir!);
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; base-uri 'none'";
const strict = serve('.out/site', { 'Content-Security-Policy': CSP });
const loose = serve('.out/site', { 'Content-Security-Policy': CSP.replace("'unsafe-inline';", "'unsafe-inline' 'wasm-unsafe-eval';") });
const say = (what: string, got: unknown) => console.log(what.padEnd(34), typeof got === 'string' ? got : JSON.stringify(got));
const attempt = async (what: string, f: () => Promise<unknown>) => { try { say(what, await f()); } catch (e) { say(what, 'FAILED: ' + (e as Error).message.split('\n')[0]); } };
const FIELDS = "[...document.querySelectorAll('#access input')].map(i => i.value)";
const READY = "!!document.querySelector('#access button')";
const PASTE = (text: string) => `(() => { const d = new DataTransfer(); d.setData('text/plain', ${JSON.stringify(text)}); document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); })()`;
const TEXT = `({ find: window.find('Tailscale'), anchors: document.querySelectorAll('a[href]').length, bodyText: document.body.innerText.trim().length })`;
// Where each text was painted last: controls out of view are not in the page, so they can't tell how far it scrolled.
const TRACK = `(() => { window.painted = {}; const real = CanvasRenderingContext2D.prototype.fillText; CanvasRenderingContext2D.prototype.fillText = function (t, x, y) { painted[t.slice(0, 12)] = Math.round(y); return real.call(this, t, x, y); }; })()`;
const FOCUSED = "(document.activeElement.ariaLabel || document.activeElement.name || document.activeElement.textContent.trim() || document.activeElement.id || document.activeElement.tagName).slice(0, 24)";

if (which === 'chromium') {
  const b = await chromium();
  try {
    let p = await b.page();
    await p.go(blood.url + '/welcome.html'); await p.until(READY);
    const at = await p.evaluate("[...document.querySelectorAll('#access input, #access button')].map(e => { const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })") as number[][];
    const [host, code] = at as [number[], number[]];
    await attempt('click a field and type', async () => { await p.click(host[0]!, host[1]!); await p.call('Input.insertText', { text: 'my-pç 😀' }); return p.evaluate(FIELDS); });
    await attempt('undo (Ctrl+Z)', async () => { await p.key('z', 'KeyZ', 90, 2); return p.evaluate(FIELDS); });
    await attempt('compose, then commit (IME)', async () => {
      await p.click(code[0]!, code[1]!);
      await p.call('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
      const during = await p.evaluate(FIELDS);
      await p.call('Input.insertText', { text: '日本' });
      return { during, after: await p.evaluate(FIELDS) };
    });
    await attempt('select all, paste', async () => { await p.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] }); await p.evaluate(PASTE('AB12')); return p.evaluate(FIELDS); });
    await attempt('Tab order', async () => { await p.evaluate('document.activeElement.blur()'); const seen = []; for (let i = 0; i < 5; i++) { await p.key('Tab', 'Tab', 9); seen.push(await p.evaluate(FOCUSED)); } return seen; });
    await p.shot('.out/check-typed.png');
    for (const [name, url] of [['blood', blood.url + '/welcome.html'], ['solid', solid.url + '/']]) {
      const q = await b.page(); await q.go(url!); await q.until(name === 'blood' ? READY : "!!document.querySelector('.dadd')"); await Bun.sleep(300);
      await attempt(name + ': find, links, text', () => q.evaluate(TEXT));
      await attempt(name + ': drag over a paragraph', async () => {
        const y = name === 'blood' ? 114 : 88;
        await q.evaluate('getSelection().removeAllRanges()');
        await q.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 130, y, button: 'left', buttons: 1, clickCount: 1 });
        for (const x of [200, 300, 400]) await q.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
        await q.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 400, y, button: 'left', clickCount: 1 });
        return 'selected: "' + await q.evaluate('getSelection().toString()') + '"';
      });
      await attempt(name + ': accessibility tree', async () => {
        const { nodes } = await q.call('Accessibility.getFullAXTree');
        const roles: Record<string, number> = {};
        for (const n of nodes) if (!n.ignored && !['none', 'generic', 'InlineTextBox'].includes(n.role.value)) roles[n.role.value] = (roles[n.role.value] ?? 0) + 1;
        return roles;
      });
      await q.close();
    }
    await p.close();

    p = await b.page({ width: 390, height: 500 }, 3, true);
    await p.call('Emulation.setTouchEmulationEnabled', { enabled: true });
    await p.call('Page.addScriptToEvaluateOnNewDocument', { source: TRACK });
    await p.go(blood.url + '/welcome.html'); await p.until("painted['This site on']"); await Bun.sleep(300);
    const top = () => p.evaluate("painted['This site on']");
    const field = "document.querySelector('#access input')?.getBoundingClientRect().y ?? null";
    const touch = (type: string, x?: number, y?: number) => p.call('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y }] });
    await attempt('phone: canvas pixels', () => p.evaluate("[devicePixelRatio, document.querySelector('#labels').width, innerWidth]"));
    await attempt('controls out of view, in the page', () => p.evaluate("document.querySelectorAll('#access input, #access button').length"));
    await attempt('Tab reaches one out of view', async () => { for (let i = 0; i < 3; i++) await p.key('Tab', 'Tab', 9); return p.evaluate(FOCUSED); });
    await attempt('phone: drag to scroll', async () => {
      const before = await top();
      await touch('touchStart', 200, 400); for (let y = 380; y >= 100; y -= 20) { await touch('touchMove', 200, y); await Bun.sleep(16); } await touch('touchEnd'); await Bun.sleep(500);
      return { before, after: await top() };
    });
    await attempt('wheel to scroll', async () => { const before = await top(); await p.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 200, y: 200, deltaX: 0, deltaY: 450 }); await Bun.sleep(500);
      for (let i = 0; i < 8 && !((await p.evaluate(field) ?? 999) < 400); i++) { await p.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 200, y: 200, deltaX: 0, deltaY: 450 }); await Bun.sleep(300); }
      return { before, after: await top(), field: await p.evaluate(field) }; });
    await attempt('phone: tap a field', async () => {
      const y = await p.evaluate(field) as number | null; if (y === null || y > 480) return 'field out of view: ' + y;
      await touch('touchStart', 200, y + 17); await touch('touchEnd'); await Bun.sleep(200);
      return { focused: await p.evaluate(FOCUSED), fieldTop: y };
    });
    await attempt('phone: keyboard takes 250 px', async () => {
      // As interactive-widget=resizes-content does it: the page gets shorter.
      await p.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 250, deviceScaleFactor: 3, mobile: true }); await Bun.sleep(500);
      return { fieldRect: await p.evaluate("(({ x, y }) => [x, y])(document.activeElement.getBoundingClientRect())"), pageHeight: 250, focused: await p.evaluate(FOCUSED) };
    });
    await p.close();

    p = await b.page();
    await p.go(blood.url + '/welcome.html'); await p.until(READY);
    await attempt('zoom to 150%', async () => { await p.call('Emulation.setDeviceMetricsOverride', { width: 667, height: 733, deviceScaleFactor: 1.5, mobile: false }); await Bun.sleep(400); await p.shot('.out/check-zoom.png'); return p.evaluate("[document.querySelector('#labels').width, innerWidth * devicePixelRatio]"); });
    await p.close();

    for (const [name, s] of [["Peek's CSP", strict], ["with 'wasm-unsafe-eval'", loose]] as const) {
      const q = await b.page(); await q.go(s.url + '/welcome.html'); await Bun.sleep(700);
      say(name, { drew: await q.evaluate(READY), error: (await q.evaluate("document.querySelector('#error').textContent")).slice(0, 200) }); await q.close();
    }

    for (const kind of ['', '#strip']) {
      const q = await b.page(); await q.go(blood.url + '/desktop.html' + kind); await q.until(READY); await Bun.sleep(200);
      const name = 'desktop' + (kind && ' (strip)') + ': ';
      const seen = 'JSON.parse(JSON.stringify({ down: seen.down, move: seen.move, wheel: seen.wheel, keys: seen.keys }))';
      const [bx, by] = await q.evaluate("(() => { const r = document.querySelector('#access button').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()");
      await q.evaluate(`(() => { const real = CanvasRenderingContext2D.prototype.fillText; CanvasRenderingContext2D.prototype.fillText = function (t, ...a) { if (/taps/.test(t)) window.taps = t; return real.call(this, t, ...a); }; })()`);
      await attempt(name + 'click the canvas', async () => { await q.click(500, 600); return q.evaluate(seen); });
      await attempt(name + 'type to the desktop', async () => { await q.key('q', 'KeyQ', 81, 0, 'q'); return q.evaluate(seen); });
      await attempt(name + 'click the toolbar', async () => { await q.click(bx, by); await Bun.sleep(150); return { taps: await q.evaluate('window.taps'), ...await q.evaluate(seen) }; });
      await attempt(name + 'type after the toolbar', async () => { await q.key('w', 'KeyW', 87, 0, 'w'); return { ...await q.evaluate(seen), focused: await q.evaluate(FOCUSED) }; });
      await attempt(name + 'wheel over the canvas', async () => { await q.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 500, y: 600, deltaX: 0, deltaY: 100 }); await Bun.sleep(200); return q.evaluate(seen); });
      if (!kind) await q.shot('.out/check-desktop.png');
      await q.close();
    }
  } finally { await b.stop(); }
} else {
  const b = await firefox({ 'dom.webgpu.enabled': true, 'gfx.webgpu.ignore-blocklist': true });
  try {
    say('version', (await b.call('session.status', {})).message);
    const p = await b.page();
    await p.go(blood.url + '/welcome.html'); await p.until(READY); await Bun.sleep(300);
    await attempt('WebGPU adapter', () => p.evaluate('navigator.gpu ? navigator.gpu.requestAdapter().then(a => !!a) : "no navigator.gpu"'));
    await p.shot('.out/ff.png');
    const [x, y] = await p.evaluate("(() => { const r = document.querySelector('#access input').getBoundingClientRect(); return [Math.round(r.x + 100), Math.round(r.y + 17)]; })()");
    await attempt('click a field and type', async () => { await p.click(x, y); await p.type('pc-1'); return p.evaluate(FIELDS); });
    await attempt('paste (Ctrl+V)', async () => { await p.evaluate("navigator.clipboard.writeText('.ts.net').then(() => 1)"); await b.call('input.performActions', { context: p.context, actions: [{ type: 'key', id: 'k', actions: [{ type: 'keyDown', value: '\uE009' }, { type: 'keyDown', value: 'v' }, { type: 'keyUp', value: 'v' }, { type: 'keyUp', value: '\uE009' }] }] }); await Bun.sleep(200); return p.evaluate(FIELDS); });
    await attempt('Tab order', async () => { const seen = []; for (let i = 0; i < 3; i++) { await p.type('\uE004'); seen.push(await p.evaluate(FOCUSED)); } return seen; });
    await attempt('blood: find, links, text', () => p.evaluate(TEXT));
    await p.go(solid.url + '/'); await p.until("!!document.querySelector('.dadd')");
    await attempt('solid: find, links, text', () => p.evaluate(TEXT));
    await p.go(blood.url + '/desktop.html'); await p.until(READY); await Bun.sleep(300);
    const seen = "({ down: seen.down, move: seen.move, keys: seen.keys, steps: seen.steps, focus: document.activeElement.id || document.activeElement.ariaLabel })";
    const [bx, by] = await p.evaluate("(() => { const r = document.querySelector('#access button').getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()");
    await p.evaluate(`(() => { const real = CanvasRenderingContext2D.prototype.fillText; CanvasRenderingContext2D.prototype.fillText = function (t, ...a) { if (/taps/.test(t)) window.taps = t; return real.call(this, t, ...a); }; })()`);
    await attempt('desktop: click canvas, type', async () => { await p.click(500, 600); await p.type('q'); return p.evaluate(seen); });
    await attempt('desktop: click toolbar, type', async () => { await p.click(bx, by); await Bun.sleep(150); await p.type('w'); return { taps: await p.evaluate('window.taps'), ...await p.evaluate(seen) }; });
    say('log', b.log);
  } finally { await b.stop(); }
}
for (const s of [blood, solid, strict, loose]) s.stop();
