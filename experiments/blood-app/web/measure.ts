// Chromium only. One incognito context per pair of cold/returning visits.
// Hook the same canvas methods in each page, including the shipping preview.
import {readFileSync} from 'node:fs';
import {chromium} from '../../blood-web/browser';
import {setup,pair} from './rig';
import {root,rig,sleep,until} from '../../blood-host/tests/rig';
const hook = `(() => {
  const P = CanvasRenderingContext2D.prototype;
  const heaps=[];
  window.wasmMiB=()=>heaps.reduce((total,ref)=>total+(ref.deref()?.buffer.byteLength||0),0)/1048576;
  const instantiate=WebAssembly.instantiateStreaming;
  WebAssembly.instantiateStreaming=async(...args)=>{
    const result=await instantiate(...args);
    if (result.instance.exports.memory) heaps.push(new WeakRef(result.instance.exports.memory));
    return result;
  };
  const timings = window.timings = {first:0,arrivals:[],cost:[],video:0,bytes:0,opens:0};
  for(const method of ['putImageData','fillRect','drawImage']) {
    const original = P[method];
    P[method] = function(...args) {
      const result = original.apply(this,args);
      if (!timings.first && ['screen','early'].includes(this.canvas.id) && this.canvas.width>16)
        {
          timings.first = performance.now();
          requestAnimationFrame(()=>{
            const channel = new MessageChannel();
            channel.port1.onmessage = () => { timings.present = performance.now(); channel.port1.close(); };
            channel.port2.postMessage(null);
          });
        }
      return result;
    };
  }
  const WS = WebSocket;
  window.WebSocket = class extends WS {
    constructor(...args) {
      super(...args); timings.opens++;
      this.addEventListener('message',e=>{
        timings.bytes += typeof e.data==='string'?e.data.length:e.data.byteLength;
        if (typeof e.data!=='string') timings.arrivals.push(performance.now());
      });
    }
    send(m) {
      if (typeof m==='string' && m.startsWith('{"t":"ack"')) timings.cost.push(performance.now()-timings.arrivals.shift());
      super.send(m);
    }
  };
  if (window.VideoDecoder) {
    const configure=VideoDecoder.prototype.configure;
    VideoDecoder.prototype.configure=function(cfg){
      timings.codec=cfg.codec;
      timings.size=[cfg.codedWidth,cfg.codedHeight];
      return configure.call(this,cfg);
    };
    const real=VideoDecoder.prototype.decode;
    VideoDecoder.prototype.decode=function(chunk){timings.video++;return real.call(this,chunk)};
  }
})()`;
const results:any[] = [];
const median = (nums:number[]) => { nums.sort((a,b)=>a-b); return (nums[Math.floor(nums.length/2)]+nums[Math.floor((nums.length-1)/2)])/2; };
const hosted=Bun.argv.includes('hosted');
const rust=Bun.argv.includes('rust');
const own=!hosted && !Bun.argv.includes('compare') && !Bun.argv.includes('relay');
const t = await setup(rust,hosted,hosted);
let shipping:Awaited<ReturnType<typeof rig>>|undefined;
try {
  if (own && !rust) shipping=await rig(19588,[t.host,'--bind','127.0.0.1','--client',(process.env.PEEK_BUILD_ROOT||root)+'/client/dist']);
  // Rust has no override. Use its own page for shipping and the same
  // isolated host behind the loopback relay for the Blood modules.
  function address(site:string,warm=false) {
    if (!own || (rust && site==='index')) return warm?t.base+'/'+site+'.html':t.url(site);
    const r=site==='ship' && shipping?shipping:t.r;
    return r.base+'/'+(warm?'':'#'+r.token);
  }
  const browser = await chromium(['--disable-gpu','--ignore-certificate-errors','--host-resolver-rules=MAP desk.localhost 127.0.0.1']);
  let docId = '', clock = 0, bytes: {time:number,n:number}[] = [];
  browser.on(({method,params}) => {
    if (method === 'Network.requestWillBeSent' && params.type === 'Document') {
      docId = params.requestId; clock = (params.wallTime - params.timestamp)*1000;
    }
    if (method === 'Network.dataReceived' && params.requestId!==docId && params.encodedDataLength)
      bytes.push({time:clock+params.timestamp*1000,n:params.encodedDataLength});
  });
  const processes = async () => (await browser.call('SystemInfo.getProcessInfo')).processInfo;
  const cpu = async () => (await processes()).reduce((a:number,p:any)=>a+p.cpuTime*1000,0);
  async function memory() {
    return Math.max(...(await processes()).filter((p:any)=>p.type==='renderer').map((p:any)=>{
      try { return +/^Pss:\s+(\d+)/m.exec(readFileSync('/proc/'+p.id+'/smaps_rollup','utf8'))![1]/1024; } catch { return 0; }
    }));
  }
  const page = async (slow:boolean) => {
    const p = await browser.page({width:1920,height:1080});
    await p.call('Page.addScriptToEvaluateOnNewDocument',{source:hook});
    await p.call('Network.setBypassServiceWorker',{bypass:true});
    if (slow) {
      await p.call('Network.emulateNetworkConditions',{offline:false,latency:150,downloadThroughput:200000,uploadThroughput:93750});
      await p.call('Emulation.setCPUThrottlingRate',{rate:4});
    }
    return p;
  };
  const sites = Bun.argv.includes('compare')?['ship','combined','index','preview']:['ship','index'];
  try {
    if (hosted) {
      const machines=[{host:'desk.localhost:'+new URL(t.base).port,name:'Desk',added:Date.now(),...await pair(t.r,t.base)}];
      for (let i=0;i<Number(process.env.LOADS||10);i++) for (const site of i%2?sites.toReversed():sites) {
        t.shipping(site==='ship');
        const p=await page(false);
        await p.call('Network.setBypassServiceWorker',{bypass:true});
        await p.call('Page.addScriptToEvaluateOnNewDocument',{source:`(()=>{
          localStorage.setItem('peek-machines',JSON.stringify(${JSON.stringify(machines)}));
          const mo=new MutationObserver(()=>{
            if(!document.querySelector('.dopen')) return;
            mo.disconnect();
            requestAnimationFrame(()=>setTimeout(()=>timings.list=performance.now(),0));
          });
          mo.observe(document,{childList:true,subtree:true});
        })()`});
        await p.go(t.base+'/');
        await p.until('window.timings?.list',8000);
        await p.evaluate('timings.click=performance.now();document.querySelector(".dopen").click()');
        await p.until('window.timings?.present',8000);
        const row=await p.evaluate(`(()=>{
          const size=t=>[...performance.getEntriesByType('navigation'),...performance.getEntriesByType('resource')]
            .reduce((n,r)=>n+(r.responseEnd<=t && r.transferSize?r.encodedBodySize:0),0);
          return {list:timings.list,click:timings.present-timings.click,listBytes:size(timings.list),total:size(timings.present)};
        })()`);
        console.log(JSON.stringify({site,...row,pss:await memory()}));
        await p.close();
      }
    } else if (Bun.argv.includes('frames')) {
      for (let i=0;i<Number(process.env.SCENES||2);i++) for (const site of i%2?sites.toReversed():sites) {
        const p = await page(false);
        await p.go(address(site)); await p.until('window.timings?.first'); await sleep(400);
        const idle=await cpu(), startIdle=performance.now();
        await sleep(2000);
        console.log(JSON.stringify({scene:'idle',site,cpu:100*(await cpu()-idle)/(performance.now()-startIdle),pss:await memory()}));
        for (const scene of ['scroll','anim']) {
          const step = async (j:number) => {
            const before = await p.evaluate('timings.cost.length');
            const host=site==='ship' && shipping?shipping:t.r;
            host.tell(scene+' 0 0 1920 1080 '+(scene==='scroll'?j*24:j));
            await p.until('timings.cost.length>'+before,3000);
          };
          for(let j=0;j<6;j++) await step(j);
          await p.evaluate('timings.cost.length=timings.video=0');
          const c = await cpu(), start = performance.now();
          for(let j=6;j<46;j++) await step(j);
          const elapsed = performance.now()-start, used = await cpu()-c;
          const {cost,video,codec,size} = await p.evaluate('timings');
          const wasm=await p.evaluate('wasmMiB()');
          console.log(JSON.stringify({scene,site,n:cost.length,video,codec,size,wasm,ms:median(cost),cpu:used/cost.length,interval:elapsed/cost.length,pss:await memory()}));
        }
        await p.close();
      }
    } else {
      const count = Number(process.env.LOADS || 10);
      const conditions=Bun.argv.includes("fast")?[false]:[false,true];
      for(const slow of conditions) for(let i=0;i<count;i++) for(const site of i%2?sites.toReversed():sites) {
        const p = await page(slow);
        for(const warm of [false,true]) {
          if (warm) { await p.go('about:blank'); await p.until('location.href==="about:blank"'); }
          bytes = [];
          await p.go(address(site,warm));
          await p.until('window.timings?.present',10000);
          await p.until(site==='ship'?'window.timings?.cost.length':'!!document.querySelector("#bar button")',15000);
          await sleep(80);
          const row = await p.evaluate(`(() => {
            const files=[...performance.getEntriesByType('navigation'),...performance.getEntriesByType('resource')];
            let total=0,before=0;
            // Chromium counts 300 bytes of headers for revalidations.
            // encodedBodySize on a 304 reports the cached representation.
            for (const r of files) if(r.transferSize>300) {
              total+=r.encodedBodySize;
              if(r.responseEnd<=timings.first) before+=r.encodedBodySize;
            }
            return {first:timings.first,present:timings.present,epoch:performance.timeOrigin,html:files[0].transferSize>300?files[0].encodedBodySize:0,before,total,ws:timings.bytes,opens:timings.opens};
          })()`);
          const arrived=bytes.reduce((sum,e)=>sum+(e.time<=row.epoch+row.first?e.n:0),0);
          // CDP may attach the document body to loadingFinished rather than
          // dataReceived. ResourceTiming supplies that complete response.
          delete row.epoch;
          const result = {site,slow,warm,...row,received:Math.min(row.total,Math.max(row.before,arrived+row.html)),pss:await memory()};
          results.push(result);
          console.log(JSON.stringify(result));
        }
        await p.close();
      }
      for (const slow of conditions) for (const warm of [false,true]) for (const site of sites) {
        const rows=results.filter(r=>r.slow===slow && r.warm===warm && r.site===site);
        console.error(site,slow?'slow':'fast',warm?'warm':'cold',...['present','first','received','total','ws','pss'].map(k=>median(rows.map(r=>r[k])).toFixed(1)),Math.max(...rows.map(r=>r.present)).toFixed(1));
      }
    }
  } finally {await browser.stop();}
} finally {await shipping?.stop();await t.stop();}
