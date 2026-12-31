// One subscriber over adb reverse. Only test fixtures, no host, no input injection.
// HTTP controls are local to the test runner. Never print URLs, messages or credentials.
import {readFileSync} from 'node:fs';
const token = '0'.repeat(64);
const about = {name:'Input recorder', id:'cafecafe00001111', os:'linux', protocol:4, providers:[]};
function read(name:string) {
  const file = readFileSync(import.meta.dir+'/../.out/frames/'+name+'.dat');
  const frames:Buffer[]=[];
  for(let p=0;p<file.length;) {
    const size=file.readUInt32LE(p); p+=4;
    frames.push(file.subarray(p,p+size)); p+=size;
  }
  return frames;
}
const groups = {still:read('still'),scroll:read('scroll'),video:read('video'),vp8:read('vp8')};
let mode:keyof typeof groups='still', client:Bun.ServerWebSocket<unknown>|undefined;
let frames=groups.still, index=0, opens=0, sent=0, start=0, end=0, playing=false, times:number[]=[];
let events:Record<string,number>={}, video='',scale='';
function next(){
  if(!client || index>=frames.length) return;
  sent=performance.now();
  client.sendBinary(frames[index++]);
}
const server=Bun.serve({
  hostname:'127.0.0.1',port:19321,
  async fetch(req,server) {
    const url=new URL(req.url);
    if(url.pathname==='/.well-known/peek')return Response.json(about);
    if(url.pathname==='/api/pair' && req.method==='POST' &&
      String((await req.json()).code||'').replaceAll('-','').toUpperCase()==='ABCDEFGH2345')return Response.json({...about,token});
    if(url.pathname==='/ws' && url.searchParams.get('token')===token && url.searchParams.get('v')==='4' &&
      req.headers.get('origin')==='https://peek.peculiarnewbie.com' && server.upgrade(req)) {
      video=url.searchParams.get('vid')||'';scale=url.searchParams.get('scale')||'';return;
    }
    if(url.pathname==='/state')return Response.json({mode,opens,video,scale,connected:!!client,index,total:frames.length,events,times,elapsed:end-start});
    if(req.method==='POST'){
      const op=url.pathname.slice(1);
      if(Object.hasOwn(groups,op))mode=op as keyof typeof groups;
      else if(op==='play' && client && index===1 && events.ack===1) {
        playing=true; start=performance.now();next();
      } else if(op==='close')client?.close(Number(url.searchParams.get('code')||4100));
      else return new Response('invalid',{status:400});
      return new Response('ok');
    }
    return new Response('missing',{status:404});
  },
  websocket:{
    open(ws){
      client=ws;opens++;events={};frames=groups[mode];index=0;times=[];playing=false;start=end=0;
      ws.send(JSON.stringify({t:'hello',monitors:[{w:1920,h:1080}],mon:0,viewOnly:false,clipboard:false,viewport:2}));
      next();
    },
    message(ws,data){
      if(ws!==client || typeof data!=='string')return;
      const m=JSON.parse(data);
      if(!['ack','vis','rel','m','b','k','type','w','cfg','ping','vp','clipimg'].includes(m.t))return;
      events[m.t]=(events[m.t]||0)+1;
      if(m.t==='vis')events.visible=Number(m.v);
      if(m.t==='type')events.composition=Number(m.s==='peek ✓');
      if(m.t==='cfg' && m.scale)events.scale=m.scale;
      if(m.t==='ping')ws.send(JSON.stringify({t:'pong',n:m.n}));
      if(m.t==='ack' && playing) {
        if(m.s!==frames[index-1].readUInt32LE(1))throw Error('out of order ack');
        end=performance.now();times.push(end-sent);
        if(index<frames.length)next();else playing=false;
      }
    },
    close(ws){if(ws===client)client=undefined}
  }
});
console.log('listening',server.port,process.pid);
