import {chromium} from '../../../blood-web/browser';
import {pathToFileURL} from 'node:url';
const b=await chromium(['--disable-gpu','--hide-scrollbars','--host-resolver-rules=MAP * ~NOTFOUND']);
try {
  for (const [width,height] of [[1366,768],[390,844]]) {
    const p=await b.page({width,height});
    for (const name of Bun.argv.slice(2)) for (const site of ['shipping','blood']) {
      const url=pathToFileURL(process.cwd()+'/'+(site==='shipping'?'shipping/dist/index.html':name+'.html')).href;
      await p.go('about:blank');
      await p.until('location.href==="about:blank"');
      await p.go(url+'#'+name);
      await p.until('document.readyState==="complete" && !!document.querySelector("#root :is(#bar,#devices)")',3000);
      await Bun.sleep(350);
      if (p.log.some(v=>v.startsWith('exception:'))) throw Error(name+' failed to render');
      await p.shot('screenshots/'+site+'-'+name+'-'+width+'.png');
    }
    await p.close();
  }
} finally { await b.stop(); }
