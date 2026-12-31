// Record one sequence in memory and feed exactly the same host packets to
// both pages. Comparing two live encodes would test timing and JPEG quality.
import assert from 'node:assert/strict';
import {chromium,firefox} from '../../blood-web/browser';
import {sleep,until} from '../../blood-host/tests/rig';
import {setup} from './rig';

const ff = Bun.argv.includes('firefox'), vp8 = ff || Bun.argv.includes('vp8');
const t = await setup(Bun.argv.includes('rust'));
type Packet = string | Buffer;
const scenes = new Map<string,Packet[]>();
const base = t.r.base;
async function record() {
  const q = new URLSearchParams({v:'4',token:t.r.token,q:'med',scale:'1',auto:'0',fps:'60',soft:'0',lossless:'1',
    copy:'1',strip:'1',pal:'1',cache:'1',webp:'1',mon:'0',vis:'1',vid:vp8?'1':'2'});
  const ws = new WebSocket(base.replace('http','ws')+'/ws?'+q,{headers:{Origin:base}} as any);
  ws.binaryType = 'arraybuffer';
  let group:Packet[] = [], count=0, hello:any;
  ws.onmessage = e => {
    if (typeof e.data === 'string') {
      const m=JSON.parse(e.data);
      if (m.t==='hello') { hello=m; group.push(e.data); }
      return;
    }
    const b=Buffer.from(e.data);
    group.push(b); count++;
    ws.send(JSON.stringify({t:'ack',s:b.readUInt32LE(1)}));
  };
  const save = (name:string) => {scenes.set(name,group); group=[];};
  async function step(line:string) {
    const n = count;
    t.r.tell(line);
    await until('frame for '+line,()=>count>n);
  }
  try {
    await until('first',()=>count && hello); await sleep(350); save('first');
    await step('scroll 0 0 1280 768 0'); await sleep(300); save('text');
    for(let i=1;i<=6;i++) await step('scroll 0 0 1280 768 '+i*24);
    await sleep(300); save('scroll');
    await step('drag 0 0 128 128 1024 640 203040'); await sleep(300); save('drag');
    await step('slide 100 100 1100 710 14'); await sleep(300); save('photo');
    for(let i=1;i<=14;i++) await step('anim 128 128 960 540 '+i);
    save('video'); await sleep(450); save('refine');
    for (const scale of [2,1]) {
      ws.send(JSON.stringify({t:'cfg',scale,auto:false}));
      await until('size change',()=>group.some(b=>Buffer.isBuffer(b) && b.readUInt16LE(5)===1920/scale));
      await sleep(350);
      if (scale===1) {
        // The fake compositor has one output. Use its full-size return as
        // a second output with a distinct monitor index.
        group = [JSON.stringify({...hello,mon:1,monitors:[hello.monitors[0],hello.monitors[0]]}),...group.filter(Buffer.isBuffer)];
      }
      save(scale===2?'resize':'monitor');
    }
  } finally { ws.close(); }
}
const digest = `(async()=>{const c=document.querySelector('#screen');
const data=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
return [c.width,c.height,...new Uint8Array(await crypto.subtle.digest('SHA-256',data))].join('.')})()`;
try {
  await record(); t.replay();
  const b = ff?await firefox():await chromium(['--disable-gpu']);
  try {
    const hashes:string[] = [];
    let expected:string[] = [];
    for (const site of ['ship','index']) {
      const page = await b.page({width:1920,height:1080});
      let i=0;
      try {
        const start = t.counts.opens;
        await page.go(t.url(site));
        await until('socket',()=>t.counts.opens>start);
        await page.until('!!document.querySelector("#screen")');
        // Moving stills can match exactly while never exercising WebCodecs.
        await page.evaluate(`(() => {
          const configure = VideoDecoder.prototype.configure;
          window.configuredCodecs = [];
          VideoDecoder.prototype.configure = function(config) {
            window.configuredCodecs.push(config.codec);
            return configure.call(this,config);
          };
        })()`);
        for (const [name,packets] of [...scenes,['reconnect',scenes.get('first')!] as const]) {
          if (name==='reconnect') {
            const n=t.counts.opens; t.close(4100); await until('reconnect',()=>t.counts.opens>n);
          }
          for (const packet of packets) {
            const acks = t.counts.acks;
            t.send(packet);
            if (typeof packet==='string') continue;
            await until('ACK '+site+' '+name,()=>t.counts.acks>acks,4000);
            const hash = await page.evaluate(digest);
            if (site==='ship') hashes.push(hash);
            else assert.equal(hash,hashes[i],name+' frame '+i);
            i++;
          }
          if (site==='index') console.log(name,i,'frames matched so far');
        }
        assert.equal(i,hashes.length);
        const codecs = await page.evaluate("window.configuredCodecs");
        console.log(site,'configured',codecs);
        if (site==='ship') expected=codecs;
        else assert.deepEqual(codecs,expected);
        // The Rust host sends image rectangles even for sustained motion.
        if (!Bun.argv.includes('rust')) assert(codecs.includes(vp8?'vp8':'avc1.42E01F'));
      } finally { await page.close(); }
    }
  } finally { await b.stop(); }
} finally { await t.stop(); }
