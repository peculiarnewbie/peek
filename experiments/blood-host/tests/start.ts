// Spawn to first discovery response, including bwrap. Optional baseline binary.
import {rig,here} from './rig';
import {join} from 'node:path';
const bins=[...Bun.argv.slice(2),join(here,'../peek-blood')];
const times = bins.map(()=>[] as number[]);
for(let i=0;i<10;i++) for(const [j,bin] of bins.entries()) {
  const r=await rig(19681,[bin,'--bind','127.0.0.1','--view-only','--no-clipboard']);
  try { times[j].push(r.startupMs); } finally { await r.stop(); }
}
for(const [i,bin] of bins.entries()) {
  const ms=times[i].sort((a,b)=>a-b);
  console.log(bin,Bun.file(bin).size,'bytes, median ms',(ms[4]+ms[5])/2,ms.map(t=>t.toFixed(1)).join(' '));
}
