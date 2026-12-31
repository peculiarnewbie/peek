// Record on the rig's isolated compositor. Replay has no path back to a host.
import {rig, view, AS_CLIENT, sleep, until} from '../../../blood-host/tests/rig';
import {resolve} from 'node:path';
import {mkdirSync, writeFileSync} from 'node:fs';

const binary = process.argv[2];
if (!binary) throw Error('Pass the Blood host binary');
const dir = resolve(import.meta.dir, '../.out/frames');
mkdirSync(dir, {recursive:true});
const r = await rig(19328, [resolve(binary), '--bind','127.0.0.1','--view-only','--no-clipboard']);
try {
  for (const mode of ['still','scroll','video','vp8']) {
    r.tell('scroll 0 0 1920 1080 0');
    r.tell('slide 820 100 960 768 2');
    await sleep(400);
    const v = view(r.base,r.token,{...AS_CLIENT,q:'med',webp:mode==='still'?'0':'1',
      vid:mode==='video'?'2':mode==='vp8'?'1':'0'});
    const frames:Buffer[]=[];
    v.ws.addEventListener('message',e=>{
      if (typeof e.data !== 'string') frames.push(Buffer.from(e.data as ArrayBuffer));
    });
    await until('first',()=>frames.length);
    await sleep(450);
    const warm = frames.length;
    const steps = mode==='still'?12:mode==='vp8'?24:100;
    for(let i=1;i<=steps;i++){
      const n=frames.length;
      r.tell(mode==='video'||mode==='vp8'?'anim 128 128 960 540 '+i:
        mode==='still' && i>6?'slide 160 320 800 640 '+i:'scroll 0 0 1920 1080 '+i*32);
      await until('change '+mode+' '+i,()=>frames.length>n);
    }
    if (mode==='still') await sleep(600);
    v.ws.close();
    writeFileSync(dir+'/'+mode+'.dat',Buffer.concat(frames.flatMap(b=>{
      const n=Buffer.alloc(4);n.writeUInt32LE(b.length);return [n,b];
    })));
    console.log(mode,frames.length,warm,frames[0].length,frames.reduce((n,b)=>n+b.length,0));
  }
} finally {await r.stop()}
