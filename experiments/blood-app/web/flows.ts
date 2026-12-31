// A real one-use code from the sandboxed host. No CLI pairing or Serve.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {chromium,firefox} from '../../blood-web/browser';
import {until,sleep} from '../../blood-host/tests/rig';
import {setup} from './rig';
const ff=Bun.argv.includes('firefox'), hosted=Bun.argv.includes('hosted');
// The shared BiDi driver uses default capabilities. Request the test TLS
// exception for this disposable Firefox profile only.
async function firefoxTLS() {
  const driver=readFileSync(new URL('../../blood-web/browser.ts',import.meta.url),'utf8');
  const source=driver.replace('capabilities: {}','capabilities: { alwaysMatch: { acceptInsecureCerts: true } }');
  assert(source!==driver);
  const code=new Bun.Transpiler({loader:'ts'}).transformSync(source);
  return (await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))).firefox();
}
const t=await setup(Bun.argv.includes('rust'),hosted,hosted);
try {
  const key=readFileSync(t.r.dir+'/config/local-secret','utf8').trim();
  const {code}=await (await fetch(t.r.base+'/api/pair-code',{method:'POST',headers:{Authorization:'Bearer '+key}})).json();
  assert(code);
  const browser=ff?await (hosted?firefoxTLS():firefox()):await chromium(['--disable-gpu','--ignore-certificate-errors',
    '--host-resolver-rules=MAP desk.localhost 127.0.0.1, MAP peer.localhost 127.0.0.1']);
  try {
    const p=await browser.page();
    const js=p.evaluate;
    const wait=(s:string)=>p.until(s,5000).catch(async e=>{ console.log(t.counts,await js('[location.pathname,document.querySelector("#app")?.firstElementChild?.id,document.querySelector("#bar a")?.getAttribute("href")]'));throw e; });
    const el=(s:string)=>'document.querySelector('+JSON.stringify(s)+')';
    const click=async(s:string)=>{ await wait('!!'+el(s)); await js(el(s)+'.click()'); };
    const bar=(s:string)=>click('#bar [data-action="'+s+'"]');
    const connected=async()=>{ await wait('!!document.querySelector("#dot.on") && document.querySelector("#screen").width>16'); };
    const fill=async(values:string[])=> {
      const ok=await js(`(()=>{for(const [i,v] of ${JSON.stringify(values)}.entries()){
        const e=document.querySelectorAll("form input")[i];e.value=v;e.dispatchEvent(new Event("input",{bubbles:true}));
      }return !document.querySelector("form button").disabled})()`);
      assert(ok);
      await click('form button');
    };
    try {
      if (hosted) {
        const scan=!ff && !Bun.argv.includes('rust');
        if (scan) await p.call('Page.addScriptToEvaluateOnNewDocument',{source:`(()=>{
          if (location.origin!==${JSON.stringify(t.base)})return;
          const stream=new MediaStream();
          stream.getTracks=()=>[{stop(){window.stopped=true}}];
          Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>stream}});
          HTMLMediaElement.prototype.play=async()=>{};
          window.BarcodeDetector=class {
            async detect(){return [{rawValue:location.origin+'/pair?host=desk.localhost:'+location.port+'#code='+${JSON.stringify(code)}}]}
          }
        })()`});
        await p.go(t.base+'/');
        await wait('!!document.querySelector("#devices form") && !!document.querySelector("[data-bw-hydrated]")');
        if (scan) {
          await click('.scan');
          await wait('window.stopped');
          console.log('simulated scan released the camera');
        } else await fill(['desk.localhost:'+new URL(t.base).port,code]);
      } else {
        await p.go(t.base+'/#wrong');
        await wait('!!document.querySelector("#pairhere input") && !location.hash');
        await fill([code]);
      }
      await connected();
      assert(await js(hosted?'location.pathname==="/screen/desk"':'!!localStorage.getItem("peek-token")'));
      console.log('code exchange, first frame');
      await p.click(310,275);
      if ('key' in p) await p.key('a','KeyA',65); else await p.type('a');
      await until('typed',()=>t.inputs.some(m=>m.t==='k' && m.c==='KeyA'));
      await bar('settings');
      await click('[data-setting="fps"] button:nth-child(2)');
      await until('30 fps',()=>t.inputs.some(m=>m.t==='cfg' && m.fps===30),3200);
      await click('#s-head button');
      await bar('sleep');
      await until('pause',()=>t.inputs.some(m=>m.t==='vis' && !m.v));
      await click('#sleep .btn');
      await connected();
      const sockets=t.counts.opens;
      t.close(4100);
      await until('reconnected',()=>t.counts.opens>sockets);
      await connected();
      const beforeRecovery=t.counts.opens;
      t.send(new Uint8Array([1]));
      await until('recovered from a truncated display packet',()=>t.counts.opens>beforeRecovery);
      await connected();
      await bar('keys');
      await click('.km-item:not(:disabled)');
      await until('send keys',()=>t.inputs.some(m=>m.t==='k' && m.c!=='KeyA'));
      await js('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
      await bar('kbd');
      await click('#kbd [data-code="KeyX"]');
      await until('dock',()=>t.inputs.some(m=>m.t==='k' && m.c==='KeyX'));
      await bar('kbd');
      await bar('stats');
      await click('#stats-head button');
      await wait('!!document.querySelector("#chart rect")');
      await js(`(()=>{const a=URL.createObjectURL; URL.createObjectURL=blob=>{blob.text().then(v=>{const d=JSON.parse(v);
        window.logged=d.events.map(r=>r.e);
        window.lastFrame=d.frames.at(-1)?.seq;
        window.downloaded=d.peek==='stats' && d.canvas.w>0 && d.seconds.length>0 && d.frames.length>0 && d.events.length>0 && !v.includes('Bearer ');});return a(blob)};
        const click=HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click=function(){if (this.download) window.filename=this.download;else click.call(this)};})()`);
      const ack=t.counts.acks;
      t.r.tell('rect 90 90 310 210 887744');
      await until('new frame for the partial second',()=>t.counts.acks>ack);
      const latest=t.counts.lastAck;
      await click('#stats [data-action="download"]');
      await wait('window.downloaded && window.filename.startsWith("peek-stats-")');
      // Earlier sessions can reuse sequence numbers. Check the tail,
      // rather than accepting a match anywhere in the recording.
      assert(latest>=0 && await js('window.lastFrame')>=latest,'download omitted the last acknowledged frame');
      const logged=await js('window.logged');
      for (const event of ['connect','open','hello','cfg','inactive','active','close','recover']) assert(logged.includes(event),event+' missing in '+logged.join(','));
      console.log('type, configure, pause, reconnect, send keys, dock, stats and download');
      if (!hosted) {
        await p.go('about:blank'); await sleep(110);
        await p.go(t.base+'/ship.html');
        await wait('document.querySelector("#screen")?.width>16 && !!document.querySelector("#b-settings")');
        await click('#b-settings');
        await js(`(()=>{const b=[...document.querySelectorAll("#settings .seg button")].find(b=>b.textContent==="15");
          if(!b)throw Error("missing fps"); b.click()})()`);
        await wait('JSON.parse(localStorage.getItem("peek-settings")).all.fps===15');
        await p.go('about:blank'); await sleep(100); await p.go(t.base+'/');
        await connected(); await bar('settings');
        await wait('document.querySelector(\'[data-setting="fps"] [aria-checked="true"]\')?.textContent==="15"');
        console.log('return via shipping, shared authentication and settings both ways');
      } else {
        await click('#bar a');
        await wait('!!document.querySelector(".dopen")');
        await click('[data-action="plugins"]');
        await wait('!!document.querySelector(".plugins")');
        await js('history.back()'); await wait('!!document.querySelector(".dopen")');
        await js('history.forward()'); await wait('!!document.querySelector(".plugins")');
        await js('history.back()'); await wait('!!document.querySelector(".dopen")');
        await click('.dfav'); await wait('!!localStorage.getItem("peek-favorite")');
        await p.go(t.base+'/?favorite'); await connected();
        await click('#bar a'); await wait('!!document.querySelector(".dopen")');
        await click('.dopen'); await connected(); await click('#bar a');
        if ('targetId' in p) {
          await wait('!!navigator.serviceWorker.controller');
          await p.call('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
          await p.go('about:blank'); await sleep(80); await p.go(t.base+'/');
          await wait('!!document.querySelector(".dopen")');
          await p.call('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
          console.log('offline list');
        }
        await click('.dforget'); await click('dialog [data-action="yes"]');
        await wait('!!document.querySelector(".intro") && !JSON.parse(localStorage.getItem("peek-machines")).length');
        console.log('list, plugins, back, forward, favorite, reopen, forget');
      }
    } finally { await p.close(); }
  } finally { await browser.stop(); }
} finally { await t.stop(); }
