// The actual opt-in Rust screen provider runs inside the host's bwrap and
// sees only the rig's fake Wayland socket, including for input.
import assert from 'node:assert/strict';
import {cpSync,copyFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {chromium} from '../../blood-web/browser';
import {rig,root,here,until} from '../../blood-host/tests/rig';

const rust=join(process.env.PEEK_BUILD_ROOT||root,'target/release/peek');
const bin=join(here,'../peek-blood');
const r=await rig(19589,[bin,'--bind','127.0.0.1','--no-clipboard']);
try {
  const dir=join(r.dir,'screen-experiment');
  mkdirSync(join(dir,'bin'),{recursive:true});
  copyFileSync(rust,join(dir,'bin/peek-screen'));
  cpSync(join(import.meta.dir,'../.out/plugin'),join(dir,'page'),{recursive:true});
  writeFileSync(join(dir,'peek-plugin.json'),JSON.stringify({manifest_version:1,provider_protocol:1,
    name:'screen-experiment',description:'Test',run:['bin/peek-screen','--provider','screen','--no-clipboard','--provider-page','page']}));
  const link=Bun.spawnSync([bin,'--port',String(r.port),'plugin','link',dir],{env:r.env});
  assert(link.success);
  await until('screen page',async()=> (await (await fetch(r.base+'/.well-known/peek')).json()).providers?.some((p:any)=>p.name==='screen-experiment' && p.frame));
  const response=await fetch(r.base+'/api/frame/screen-experiment',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({token:r.token})});
  assert.equal(response.status,200);
  const {ticket,path}=await response.json();
  assert.equal(path,'/p/screen-experiment/');
  const b=await chromium(['--disable-gpu']);
  try {
    const page=await b.page({width:1920,height:1200});
    try {
      await page.call('Page.addScriptToEvaluateOnNewDocument',{source:`
        localStorage.setItem('peek-token','unrelated');
        const read=Storage.prototype.getItem;
        Storage.prototype.getItem=function(k) {
          if(k==='peek-token'||k==='peek-machines') window.readSecret=true;
          return read.call(this,k);
        };
        const ticket=new URLSearchParams(location.hash.slice(1)).get('ticket');
        window.WebSocket=class extends WebSocket {
          constructor(address) {
            const url=new URL(address);
            window.ticketOnly=url.origin===location.origin.replace('http','ws') &&
              url.pathname==='/api/frame/screen-experiment/ws' && !url.searchParams.has('token') &&
              url.searchParams.get('ticket')===ticket;
            super(address);
            this.addEventListener("close",e=>window.closedCode=e.code);
            this.addEventListener("message",e=>{if (typeof e.data!=="string") window.binary=true;});
          }
        };`});
      await page.go(r.base+path+'#ticket='+encodeURIComponent(ticket));
      await page.until('window.ticketOnly && !!document.querySelector("#bar") && document.querySelector("#screen").width===1920',8000);
      assert(await page.evaluate("!window.readSecret && !location.hash && localStorage['peek-token']==='unrelated'"));
      r.tell('rect 10 10 300 200 4488cc');
      await page.until('Math.abs(document.querySelector("#screen").getContext("2d").getImageData(120,120,1,1).data[2]-204)<4',4000);
      console.log('frame ticket, first picture and real screen provider update passed');
    } catch(e) {
      console.log(await page.evaluate(`[window.ticketOnly,window.closedCode,window.binary,!!document.querySelector("#bar"),document.querySelector("#screen")?.width,document.querySelector("#stage")?.dataset.status,performance.getEntriesByType("resource").map(r=>[new URL(r.name).pathname,r.responseStatus])]`));
      throw e;
    } finally { await page.close(); }
  } finally { await b.stop(); }
} finally { await r.stop(); }
