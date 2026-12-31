// Estimate the best-case reconnect saving on the isolated desktop before
// paying for persistent storage on a phone. The second offer has every tile.
import {rig,view,AS_CLIENT,sleep,until} from '../../../blood-host/tests/rig';
import {resolve} from 'node:path';
const binary=process.argv[2];
if(!binary)throw Error('Pass the Blood host binary');
const r=await rig(19328,[resolve(binary),'--bind','127.0.0.1','--view-only','--no-clipboard']);
try {
  r.tell('scroll 0 0 1920 1080 0');
  r.tell('slide 820 100 960 768 2');
  await sleep(400);
  const tiles=new Map<number,Buffer>();
  for(const offer of [true,false,true,false,true,false,true]){
    const v=view(r.base,r.token,{...AS_CLIENT,q:'med',webp:'0',vid:'0',...(offer?{pcache:'2'}:{})});
    const frames:Buffer[]=[];
    let hits=0, puts=0, sent=0;
    v.ws.addEventListener('message',e=>{
      if(typeof e.data==='string')return;
      const b=Buffer.from(e.data);
      const length=Buffer.alloc(4);
      length.writeUInt32LE(b.length);
      frames.push(length,b);
      if(!(b[16]&32))return;
      let p=17;
      if(b[16]&16)p+=2+12*b.readUInt16LE(p);
      if(b[p++]!==4)return;
      const count=b.readUInt16LE(p);
      hits+=count;p+=2+4*count;
      const n=b.readUInt16LE(p);p+=2;puts+=n;
      for(let i=0;i<n;i++,p+=12){
        const slot=b.readUInt16LE(p+2);
        tiles.set(slot,Buffer.concat([b.subarray(p+4,p+12),b.subarray(p+2,p+4)]));
      }
    });
    if(offer){
      await until('pcache',()=>v.messages.some(m=>m.t==='hello'&&m.pcache===1));
      const data=Buffer.concat([Buffer.from([3]),...tiles.values()]);
      sent=data.length;
      v.send(data);v.send({t:'vis',v:true});
    }
    await until('first',()=>v.frames.length>0);
    await sleep(800);
    if(offer)await Bun.write(import.meta.dir+'/../.out/frames/'+(hits?'warm':'cold')+'.dat',Buffer.concat(frames));
    console.log(JSON.stringify({offer,inventory:sent,hits,puts,first:v.frames[0].bytes,
        total:sent+v.frames.reduce((n,f)=>n+f.bytes,0),first_ms:Math.round(v.frames[0].at)}));
    v.ws.close();await v.closed;
  }
} finally {await r.stop()}
