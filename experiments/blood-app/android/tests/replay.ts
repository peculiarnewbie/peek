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
let tiles=false,pcache='';
let rich=false, bad=false, pageReply=false, reject=false;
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
    if(url.pathname==='/.well-known/peek')return Response.json(rich ? {...about,
      providers:[{name:'files',frame:true}], plugins:{items:[{name:'files',kind:'local',description:'Test files',on:true,missing:[]}],at:1,remoteInstall:false,viewOnly:false}} : about);
    if(url.pathname==='/api/frame/files' && req.method==='POST' && (await req.json()).token===token)
      return Response.json({path:'/p/files/',ticket:'fixture',viewOnly:false,remote:true});
    if(url.pathname==='/p/files/')return new Response(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
      <body style="background:#161615;color:#eee;font:18px sans-serif">Test files
      <script>addEventListener('message', e => {if(e.source===parent && e.origin==='https://peek.peculiarnewbie.com' && e.data.t==='peek-capabilities') {
        document.body.append(' · connected');fetch('/ready',{method:'POST'}) }});
        parent.postMessage({t:'peek-hello'},'*')</script>`,{headers:{'Content-Type':'text/html'}});
    if(url.pathname==='/android/app.json'){
      const feed=Bun.file(import.meta.dir+'/../.out/test-feed/app.json');
      if(!await feed.exists())return new Response('missing',{status:404});
      const doc=await feed.json();
      if(bad)doc.signature='AA==';
      return Response.json(doc);
    }
    if(/^\/android\/peek-app-[0-9]+\.apk$/.test(url.pathname))
      return new Response(Bun.file(import.meta.dir+'/../.out/test-feed/'+url.pathname.slice(9)));
    if(url.pathname==='/api/pair' && req.method==='POST' &&
      String((await req.json()).code||'').replaceAll('-','').toUpperCase()==='ABCDEFGH2345')return Response.json({...about,token});
    if(url.pathname==='/ws' && url.searchParams.get('token')===token && url.searchParams.get('v')==='4' &&
      req.headers.get('origin')==='https://peek.peculiarnewbie.com' && server.upgrade(req,{data:tiles ? url.searchParams.get('pcache')||'' : ''})) {
      pcache=tiles ? url.searchParams.get('pcache')||'' : '';
      video=url.searchParams.get('vid')||'';scale=url.searchParams.get('scale')||'';return;
    }
    if(url.pathname==='/state')return Response.json({mode,opens,video,scale,pageReply,pcache,connected:!!client,index,total:frames.length,events,times,elapsed:end-start});
    if(req.method==='POST'){
      const op=url.pathname.slice(1);
      if(op==='tiles')tiles=true;
      else if(op==='rich'){rich=true;pageReply=false;}
      else if(op==='plain'){tiles=rich=bad=reject=false;}
      else if(op==='bad')bad=true;
      else if(op==='reject')reject=true;
      else if(op==='ready')pageReply=true;
      else if(Object.hasOwn(groups,op))mode=op as keyof typeof groups;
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
      pcache=String(ws.data);
      if(reject){ws.close(4403);return}
      client=ws;opens++;events={};frames=groups[mode];index=0;times=[];playing=false;start=end=0;
      ws.send(JSON.stringify({t:'hello',...(pcache?{pcache:1}:{}),monitors:[{w:1920,h:1080}],mon:0,viewOnly:false,clipboard:false,viewport:2}));
      if(pcache==='2')return;
      if(pcache){frames=read('cold');playing=true;}
      next();
    },
    message(ws,data){
      if(ws!==client)return;
      if(typeof data!=='string'){
        if(pcache && data[0]===3){
          events.inventory=data.byteLength;
          if(index===0){frames=read(data.length===3701?'warm':'cold');playing=true;next();}
        }
        return;
      }
      const m=JSON.parse(data);
      if(!['ack','vis','rel','m','b','k','type','w','cfg','ping','vp','clipimg'].includes(m.t))return;
      events[m.t]=(events[m.t]||0)+1;
      if(m.t==='vis')events.visible=Number(m.v);
      if(m.t==='type')events.composition=Number(m.s==='peek ✓');
      if(m.t==='cfg' && m.fps)events.fps=m.fps;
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
