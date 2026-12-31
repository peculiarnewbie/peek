import {chromium} from '../../../blood-web/browser';
import {pathToFileURL} from 'node:url';
// The static Kit has no event loop. Run the live adapter's viewport
// placement for the open menu after layout.
const icon='data:image/svg+xml;base64,'+Buffer.from(await Bun.file(new URL('../../../../client/public/icon.svg',import.meta.url)).arrayBuffer()).toString('base64');
const app=await Bun.file(new URL('../app.js',import.meta.url)).text();
const placement=app.slice(app.indexOf('function placeKeys()'),app.indexOf('function resize()'));
const b=await chromium(['--disable-gpu','--hide-scrollbars','--host-resolver-rules=MAP * ~NOTFOUND']);
try {
  for (const [width,height] of [[1366,768],[390,844]]) {
    const p=await b.page({width,height});
    for (const name of Bun.argv.slice(2)) for (const site of ['shipping','blood']) {
      const url=pathToFileURL(process.cwd()+'/'+(site==='shipping'?'shipping/dist/index.html':name+'.html')).href;
      await p.go('about:blank');
      await p.until('location.href==="about:blank"');
      await p.go(url+'#'+name);
      await p.until('document.readyState==="complete" && !!document.querySelector("#root :is(#bar,#devices,#pairhere,#ppage)")',3000);
      await p.evaluate(`for (const img of document.querySelectorAll('img[src="/icon.svg"]')) img.src=${JSON.stringify(icon)};void 0`);
      if (site==='blood' && ['picker','approve'].includes(name)) {
        await p.evaluate('document.querySelector("dialog").showModal();document.querySelector(".operation-cancel").focus()');
      }
      if (name==='keys' && site==='blood') await p.evaluate(`(()=>{const $=s=>document.querySelector(s);${placement};placeKeys()})()`);
      await Bun.sleep(350);
      if (p.log.some(v=>v.startsWith('exception:'))) throw Error(name+' failed to render');
      await p.shot('screenshots/'+site+'-'+name+'-'+width+'.png');
    }
    await p.close();
  }
} finally { await b.stop(); }
