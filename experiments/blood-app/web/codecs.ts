// The codec overlay: off until asked for, one color per codec, gone soon
// after the picture stops, and never part of the picture itself.
import assert from 'node:assert/strict';
import {chromium} from '../../blood-web/browser';
import {sleep} from '../../blood-host/tests/rig';
import {setup} from './rig';

const t=await setup();
const shot=process.env.SHOT;
const digest=`(async()=>{const c=document.querySelector('#screen');
const data=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
return [c.width,c.height,...new Uint8Array(await crypto.subtle.digest('SHA-256',data))].join('.')})()`;
// Names of the colors now on the overlay, by its fully inset pixels.
const colors=`(()=>{const c=document.querySelector('#codecs');
if (!c || !c.width) return [];
const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data, seen=new Set();
for (let i=0;i<d.length;i+=4) if (d[i+3]>100) {
  const near=(r,g,b)=>Math.abs(d[i]-r)+Math.abs(d[i+1]-g)+Math.abs(d[i+2]-b)<16;
  if (near(34,197,94)) seen.add('h264'); else if (near(6,182,212)) seen.add('vp8');
  else if (near(249,115,22)) seen.add('webp'); else if (near(59,130,246)) seen.add('still'); else seen.add('other');
}
return [...seen];})()`;
try {
  const b=await chromium(['--disable-gpu']);
  try {
    for (const codec of ['h264','vp8']) {
      const p=await b.page({width:1280,height:800});
      try {
        if (codec==='vp8') await p.call('Page.addScriptToEvaluateOnNewDocument',{source:'VideoDecoder.isConfigSupported=async()=>({supported:false})'});
        await p.go(t.url('index'));
        await p.until('!!document.querySelector("#dot.on")',8000);
        assert(await p.evaluate('!document.querySelector("#codecs,#codec-legend")'),'on by default');
        await p.evaluate('document.querySelector("#bar [data-action=stats]").click()');
        await p.until('!!document.querySelector("[data-action=codec-overlay]")');
        await p.evaluate('document.querySelector("[data-action=codec-overlay]").click()');
        await p.until('!!document.querySelector("#codecs") && document.querySelector("#codec-legend").childElementCount===4');
        assert.equal(await p.evaluate('document.querySelector("[data-action=codec-overlay]").getAttribute("aria-pressed")'),'true');
        const sent=t.inputs.filter(m=>'codecs' in m).length;
        assert.equal(sent,0,'the host was told');

        const seen=new Set<string>();
        async function watch(line:(i:number)=>string,n:number) {
          for (let i=1;i<=n;i++) {
            // Reading the overlay is slow. Too often and motion stops looking like video.
            t.r.tell(line(i)); await sleep(33);
            if (i%10===0) for (const c of await p.evaluate(colors)) seen.add(c);
          }
        }
        await watch(i=>'anim 128 128 960 540 '+i,60);
        if (shot) await p.shot(shot+'-'+codec+'.png');
        for (let i=0;i<10;i++) { await sleep(60); for (const c of await p.evaluate(colors)) seen.add(c); }
        console.log(codec,'colors',[...seen],'offered',t.videos,'video frames',t.counts.video);
        assert(seen.has(codec) && seen.has('still') && !seen.has('other'));
        assert(!seen.has(codec==='h264'?'vp8':'h264'));

        // Scroll copies read #screen back. With the overlay on they must
        // leave the same picture a fresh page gets without it.
        await watch(i=>'scroll 0 0 1280 768 '+i*24,10);
        await sleep(1500);
        assert.deepEqual(await p.evaluate(colors),[],'marks fade');
        const on=await p.evaluate(digest);
        await p.evaluate('document.querySelector("[data-action=codec-overlay]").click()');
        await p.until('!document.querySelector("#codecs,#codec-legend")');
        await p.evaluate('location.reload()'); await sleep(300);
        await p.until('!!document.querySelector("#dot.on")',8000); await sleep(1500);
        assert(await p.evaluate('!document.querySelector("#codecs")'));
        assert.equal(await p.evaluate(digest),on,'the picture changed');
        assert.deepEqual(p.log.filter(l=>/^exception|^error/.test(l)),[]);
        console.log(codec,'toggle, colors, fade and an untouched picture passed');
      } finally { await p.close(); }
    }
  } finally { await b.stop(); }
} finally { await t.stop(); }
