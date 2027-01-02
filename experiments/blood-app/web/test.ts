import {chromium,firefox} from '../../blood-web/browser';
import {setup} from './rig';
import {sleep,until} from '../../blood-host/tests/rig';
import assert from 'node:assert/strict';
const ff = Bun.argv.includes('firefox');
const t = await setup(Bun.argv.includes('rust'));
try {
  const browser = ff?await firefox():await chromium(['--disable-gpu']);
  try {
    const p = await browser.page({width:1920,height:1080});
    const js = p.evaluate;
    const key = () => 'key' in p?p.key('a','KeyA',65):p.type('a');
    const messages = (type:string) => t.inputs.filter(m=>m.t===type);
    const wait = (what:string,f:()=>unknown) => until(what,f,4000);
    const connected = () => p.until("!!document.querySelector('#dot.on')",4000);
    const canvas = 'document.querySelector("#screen")';
    try {
      await p.go(t.url('touch'));
      await wait('first ACK',()=>t.counts.acks);
      await connected();
      assert(await js("!location.hash && !!localStorage.getItem('peek-token') && !!localStorage.getItem('peek-mon-size:ws://'+location.host+'/ws')"));
      await p.click(320,300);
      await key();
      await wait('keyboard',()=>messages('k').length>=2);
      assert.deepEqual(messages('k').map(k=>[k.c,k.d]),[['KeyA',1],['KeyA',0]]);
      await wait('button at fake compositor',()=>t.r.log.includes('button 0x110 0'));
      const [x,y]=await js("(()=>{const r=document.querySelector('#bar button[data-action=touch]').getBoundingClientRect();return [r.right-12,r.y+12]})()");
      const old = messages('b').length;
      await p.click(Math.round(x),Math.round(y));
      await p.until("localStorage.getItem('peek-touch')==='direct'",3000);
      await key(); await sleep(80);
      assert.equal(messages('b').length,old);
      assert.equal(messages('k').length,2);
      assert(await js('document.activeElement.tagName==="BUTTON"'));
      await p.click(320,300);
      await key();
      await wait('focus returned',()=>messages('k').length===4);
      await js(`(()=>{
        const c=${canvas};
        c.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:3,deltaMode:1}));
        c.dispatchEvent(new CompositionEvent('compositionend',{data:'入力'}));
        c.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyV',ctrlKey:true}));
        const d=new DataTransfer(); d.setData('text/plain','hello');
        c.dispatchEvent(Object.defineProperty(new Event('paste'),'clipboardData',{value:d}));
        c.dispatchEvent(new KeyboardEvent('keyup',{code:'KeyV'}));
      })()`);
      await wait('wheel',()=>messages('w').some(m=>m.dy===-120));
      await wait('composition',()=>messages('type').some(m=>m.s==='入力'));
      if (!Bun.argv.includes('rust')) await wait('clipboard',()=>messages('clip').some(m=>m.s==='hello'));
      if (!ff && !Bun.argv.includes('rust')) {
        // Synthetic clipboard, never read or write the OS clipboard.
        await js(`(async()=>{
          const c=${canvas};
          Object.defineProperty(navigator,'clipboard',{value:{
            write:async items=>{window.gotImage=(await items[0].getType('image/png')).size;},
            writeText:async text=>{window.gotText=text;}
          }});
          const image = new OffscreenCanvas(2,2); image.getContext('2d');
          const blob = await image.convertToBlob();
          const data=new DataTransfer(); data.items.add(new File([blob],'test.png',{type:'image/png'}));
          c.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyV',ctrlKey:true}));
          c.dispatchEvent(Object.defineProperty(new Event('paste'),'clipboardData',{value:data}));
          c.dispatchEvent(new KeyboardEvent('keyup',{code:'KeyV'}));
        })()`);
        await wait('PNG upload',()=>t.images.length);
        t.send(JSON.stringify({t:'clip',s:'local test'}));
        await p.until("window.gotText==='local test'");
        t.send(new Uint8Array([2,137,80,78,71]));
        await p.until("window.gotImage===4");
      }
      const touch = async (events:number[][]) => {
        await js(`(()=>{for(const [phase,pointerId,clientX,clientY] of ${JSON.stringify(events)}) {
          ${canvas}.dispatchEvent(new PointerEvent(['pointerdown','pointermove','pointerup'][phase],
            {bubbles:true,pointerId,pointerType:'touch',clientX,clientY,buttons:phase===2?0:1,isPrimary:pointerId===1}));
        }})()`);
        await sleep(80);
      };
      await touch([[0,1,100,300],[2,1,100,300]]);
      const direct = messages('b').at(-1);
      assert(direct.x<0.12 && direct.d===0);
      await p.click(Math.round(x),Math.round(y));
      await p.until("localStorage.getItem('peek-touch')==='trackpad'");
      await touch([[0,1,600,300],[2,1,600,300]]);
      assert.equal(messages('b').at(-1).x,direct.x);
      await touch([[0,1,300,400],[0,2,400,400],[1,2,400,420],[2,1,300,400],[2,2,400,420]]);
      assert(messages('w').some(m=>m.dy===30));
      const width=await js(canvas+'.getBoundingClientRect().width');
      await touch([[0,1,300,400],[0,2,400,400],[1,2,500,400],[2,1,300,400],[2,2,500,400]]);
      assert(await js(canvas+'.getBoundingClientRect().width')>width*1.9);
      console.log('mouse, toolbar focus, keyboard, wheel, IME, paste, direct, trackpad, scroll, pinch passed');
      await js("(Object.defineProperty(document,'hidden',{value:true,configurable:true}),document.dispatchEvent(new Event('visibilitychange')))");
      await wait('paused',()=>messages('vis').at(-1)?.v===false);
      const n = t.counts.opens;
      t.close(4100); await sleep(500); assert.equal(t.counts.opens,n);
      await js("(delete document.hidden,document.dispatchEvent(new Event('visibilitychange')))");
      await wait('reconnect',()=>t.counts.opens===n+1); await connected();
      if(!ff && !Bun.argv.includes('rust')) {
        // A slow decoder still holds frames when the region, and with it the
        // stream, changes. They finish: nothing reconnects or loses video.
        await js(`(()=>{
          const {decode,flush}=VideoDecoder.prototype;
          window.decoders=new Set(); window.pendingAtReset=0;
          let chain=Promise.resolve(), left=0;
          VideoDecoder.prototype.decode=function(chunk){
            decoders.add(this); left++;
            chain=chain.then(()=>new Promise(r=>setTimeout(r,60))).then(()=>{left--;if(this.state==='configured')decode.call(this,chunk);});
          };
          VideoDecoder.prototype.flush=function(){if(left)window.pendingAtReset++;return chain.then(()=>flush.call(this));};
          window.restoreDecoder=()=>{Object.assign(VideoDecoder.prototype,{decode,flush});};
        })()`);
        const calm=t.counts.opens;
        for(let i=1;i<160 && !(await js('pendingAtReset'));i++) {
          t.r.tell(i%80<40?'anim 128 128 960 540 '+i:'anim 704 448 960 540 '+i);
          await sleep(20);
        }
        assert(await js('decoders.size>1 && pendingAtReset>0'),'no stream change with a frame in flight');
        await sleep(600);
        assert.equal(t.counts.opens,calm,'a stream change reconnected');
        console.log('stream change with frames in flight passed');
        const before=t.counts;
        await js(`(()=>{
          restoreDecoder();
          const parse=JSON.parse; window.recovered=[];
          JSON.parse=(s,...r)=>{const v=parse(s,...r);if(v?.why)recovered.push(v);return v;};
          VideoDecoder.prototype.decode=function(){throw Error('injected decode failure')};
        })()`);
        for(let i=1;i<35 && t.counts.opens===before.opens;i++) {
          t.r.tell('anim 128 128 960 540 '+i);
          await sleep(20);
        }
        // H.264 steps down to VP8 before video goes off. Without H.264 here
        // the first failure is already VP8's.
        for(let i=35;i<150 && t.videos.at(-1)!==0;i++) {
          t.r.tell('anim 128 128 960 540 '+i);
          await sleep(20);
        }
        await wait('video fallback',()=>t.videos.at(-1)===0);
        assert(t.counts.opens-before.opens<=2);
        assert(t.counts.video>before.video);
        const recovered=await js('recovered');
        assert(recovered.length && recovered.every((r:any)=>r.why==='video' && r.detail==='Error: injected decode failure'),JSON.stringify(recovered));
        await connected();
        console.log('video fallback passed');
      }
      for (const [code,state] of [[4401,'Origin rejected'],[4426,'Update required'],[4403,'Token rejected']] as const) {
        if (code===4426) await js("sessionStorage.setItem('peek-reloaded',Date.now())");
        t.close(code);
        await p.until('document.querySelector("#stage")?.dataset.status==='+JSON.stringify(state),4000);
        if (code!==4403) { await js('location.assign(\'/touch.html\')'); await sleep(200); await connected(); }
      }
      assert(await js("!localStorage.getItem('peek-token')"));
      console.log('visibility, reconnect, 4401/4426/4403 passed');
    } catch(e) {
      console.error(t.counts,await js('[document.body.innerText,document.activeElement.tagName]'),t.inputs.map(m=>m.t));
      throw e;
    } finally { await p.close(); }
  } finally { await browser.stop(); }
} finally { await t.stop(); }
