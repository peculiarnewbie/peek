import assert from 'node:assert/strict';
import {chromium} from '../../blood-web/browser';
import {setup} from './rig';
import {sleep,until} from '../../blood-host/tests/rig';
const t = await setup(Bun.argv.includes('rust'),true);
try {
  const b = await chromium(['--disable-gpu','--ignore-certificate-errors']);
  try {
    const p = await b.page({width:1920,height:1080});
    const key = JSON.stringify('peek-pcache:'+t.base.replace('https','wss')+'/ws');
    const visit = async () => {
      await p.go('about:blank'); await sleep(250);
      const before = t.counts;
      await p.go(t.url('index'));
      await until('picture',()=>t.counts.acks>before.acks,4000);
      await sleep(550);
      console.log('visit',t.counts.total-before.total,t.counts.opens-before.opens,t.offers,await p.evaluate('localStorage.getItem('+key+')'));
      return await p.evaluate('document.querySelector("#screen").toDataURL()');
    };
    try {
      t.r.tell('scroll 0 0 1920 1080 0');
      t.r.tell('slide 1100 500 700 400 0');
      await visit();
      await p.evaluate("localStorage.setItem("+key+",'on')");
      const cold = await visit();
      await p.until("localStorage.getItem("+key+")==='warm'",3000);
      const before = t.counts;
      const warm = await visit();
      assert.equal(cold===warm,true);
      assert(t.offers.at(-1)!>1);
      assert(t.counts.hits>before.hits);
      if (!Bun.argv.includes('rust')) assert(t.counts.total-before.total<6000);
      console.log('OPFS return matches the original canvas');
      // Same origin and browser context, a second document and stream.
      await p.evaluate(`window.second=window.open('/index.html','second');void 0`);
      await p.until('!!window.second?.document.querySelector("#bar [data-action=settings]")',6000);
      const click=async(selector:string)=>{
        const q='second.document.querySelector('+JSON.stringify(selector)+')';
        await p.until('!!'+q);
        await p.evaluate(q+'.click()');
      };
      await click('#bar [data-action=settings]');
      await click('.s-tab:last-child');
      await click('[data-action=tiles]');
      await p.until('!localStorage.getItem('+key+')');
      await p.until(`(async()=>{for await(const dir of (await navigator.storage.getDirectory()).keys())
        if(dir.startsWith('peek-tiles-'))return false;return true})()`,6500);
      await p.evaluate('second.close()');
      console.log('turning off storage in another tab cleared the live tile directory');
    } catch(e) {
      console.log(t.counts,t.offers); throw e;
    } finally { await p.close(); }
  } finally { await b.stop(); }
} finally { await t.stop(); }
