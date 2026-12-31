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
let uploaded=false, exercise=false, inspected=0, installed=0;
const clip = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const monitors=[{w:1920,h:1080},{w:1280,h:720}];
function hello(mon=0) {
  return JSON.stringify({t:'hello',...(pcache?{pcache:1}:{}),monitors:exercise?monitors:[monitors[0]],mon,
    viewOnly:false,clipboard:exercise,viewport:2});
}
let rich=false, bad=false, pageReply=false, reject=false;
let mode:keyof typeof groups='still', client:Bun.ServerWebSocket<unknown>|undefined;
let frames=groups.still, index=0, opens=0, sent=0, start=0, end=0, playing=false, times:number[]=[];
let events:Record<string,number>={}, video='',scale='';
function next(){
  if(!client || index>=frames.length) return;
  sent=performance.now();
  client.sendBinary(frames[index++]);
}
// A deterministic, tiny provider image, never taken from a display.
const picture=process.env.CARD==='1'?Bun.spawnSync(['magick','-size','220x120','gradient:#204090-#75ce87','jpg:-']).stdout.toString('base64'):'';
const sample=1048577;
function description(id:string){
  return Response.json({t:'operations',machine:id,viewOnly:false,installation:'sim',contract:'files.v1',
    operations:{save:{label:'Save a sample',file:true,effect:'write'}}});
}
// Optional second private endpoint. Verify the entire byte stream in memory.
// Neither test endpoint opens a file from the request.
if(process.env.FILES==='1')Bun.serve({
  hostname:'127.0.0.1',port:19322,
  async fetch(req){
    const path=new URL(req.url).pathname;
    const receiver={...about,name:'Receiver',id:'fedcba9876543210',providers:[{name:'files',frame:true}]};
    if(path==='/.well-known/peek')return Response.json(receiver);
    if(path==='/api/pair' && req.method==='POST')return Response.json({...receiver,token});
    if(req.headers.get('authorization')==='Bearer '+token && req.method==='POST'){
      if(path==='/api/operations/files'){
        const m=await req.json();
        if(m.t==='describe')return description(receiver.id);
        if(m.t==='grant' && m.source===about.id && m.file?.size===sample && m.file?.name==='sample.bin')
          return Response.json({t:'grant',grant:'local-only'});
      }
      if(path==='/api/operations/files/file' && req.headers.get('x-peek-grant')==='local-only'
          && req.headers.get('x-peek-source')===about.id){
        const data=new Uint8Array(await req.arrayBuffer());
        uploaded=data.length===sample && data.every(b=>b===75);
        return Response.json({t:'result',value:uploaded});
      }
    }
    return new Response('missing',{status:404});
  }
});
const server=Bun.serve({
  hostname:'127.0.0.1',port:19321,
  async fetch(req,server) {
    const url=new URL(req.url);
    if(exercise && url.pathname==='/api/plugins' && req.method==='POST'){
      const m=await req.json();
      if(m.token!==token) return new Response('denied',{status:403});
      if(m.t==='list')return Response.json({t:'list',remote_install:true,view_only:false,items:installed?
        [{name:'sample',version:'1.0.0',kind:'a plugin',from:'sample',on:true,missing:[]}]:[]});
      if(m.t==='inspect' && m.source==='sample'){
        inspected++;
        return Response.json({t:'inspected',name:'sample',from:'sample',version:'1.0.0',id:'fixture',missing:[],runs:'fixture'});
      }
      if(m.t==='install' && m.id==='fixture' && inspected>installed){
        installed++;return Response.json({t:'installed'});
      }
      return Response.json({t:'error'});
    }
    if(url.pathname==='/api/provider/sample' && picture && req.method==='POST' && (await req.json()).token===token)
      return Response.json({t:'view',view:{title:'Test image',items:[{kind:'thumbnail',jpeg:picture,alt:'Test gradient'}]}});
    if(url.pathname==='/.well-known/peek')return Response.json(picture && rich ?
      {...about,providers:[{name:'sample',places:['card']}]} : rich ? {...about,
      providers:[{name:'files',frame:true}], plugins:{items:[{name:'files',kind:'local',description:'Test files',on:true,missing:[]}],at:1,remoteInstall:false,viewOnly:false}} : about);
    if(url.pathname==='/api/operations/files' && req.method==='POST' &&
        req.headers.get('authorization')==='Bearer '+token && (await req.json()).t==='describe')return description(about.id);
    if(url.pathname==='/api/frame/files' && req.method==='POST' && (await req.json()).token===token)
      return Response.json({path:'/p/files/',ticket:'fixture',viewOnly:false,remote:true});
    if(url.pathname==='/p/files/')return new Response(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
      <body style="background:#161615;color:#eee;font:18px sans-serif">Test files
      <script>addEventListener('message', e => {if(e.source===parent && e.origin==='https://peek.peculiarnewbie.com' && e.data.t==='peek-capabilities') {
        document.body.append(' · connected');fetch('/ready',{method:'POST'}) }});
        if(${process.env.FILES==='1'}){
          const go=document.createElement('button');go.style='display:block;padding:24px;margin:24px';
          go.textContent='Send sample';
          go.onclick=()=>parent.postMessage({t:'peek-pick-machine',ref:'remote:1',operation:'save'},'*');
          document.body.append(go);
          addEventListener('message',e=>{
            const m=e.data;
            if(e.source!==parent || e.origin!=='https://peek.peculiarnewbie.com'||m.t!=='peek-machine-result')return;
            if(m.ref==='remote:1' && m.value)parent.postMessage({t:'peek-invoke-machine',ref:'remote:2',handle:m.value,args:null,
              file:new File([new Uint8Array(${sample}).fill(75)],'sample.bin')},'*');
            else go.textContent=m.value===true?'Received':'Refused';
          });
        }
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
    if(url.pathname==='/state')return Response.json({mode,opens,inspected,installed,video,scale,pageReply,pcache,uploaded,connected:!!client,index,total:frames.length,events,times,elapsed:end-start});
    if(req.method==='POST'){
      const op=url.pathname.slice(1);
      if(op==='tiles')tiles=true;
      else if(op==='rich'){rich=true;pageReply=false;}
      else if(op==='plain'){tiles=rich=bad=reject=exercise=false;}
      else if(op==='exercise'){exercise=true;inspected=installed=0;}
      else if(op==='block'||op==='allow')client?.send(JSON.stringify({t:'blocked',v:op==='block'}));
      else if(exercise && op==='clip')client?.send(JSON.stringify({t:'clip',s:'peek synthetic clipboard'}));
      else if(exercise && op==='image')client?.sendBinary(Buffer.concat([Buffer.from([2]),clip]));
      else if(op==='beam'||op==='arrow')client?.send(JSON.stringify({t:'cur',c:op==='beam'?'text':'default'}));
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
      ws.send(hello());
      if(pcache==='2')return;
      if(pcache){frames=read('cold');playing=true;}
      next();
    },
    message(ws,data){
      if(ws!==client)return;
      if(typeof data!=='string'){
        if(exercise && data[0]===1 && Buffer.from(data.subarray(1)).equals(clip))events.image=1;
        if(pcache && data[0]===3){
          events.inventory=data.byteLength;
          if(index===0){frames=read(data.length===3701?'warm':'cold');playing=true;next();}
        }
        return;
      }
      const m=JSON.parse(data);
      if(exercise && m.t==='clip' && m.s==='peek synthetic clipboard')events.clip=1;
      if(exercise && m.t==='cfg' && Number.isInteger(m.mon) && monitors[m.mon]){
        events.monitor=m.mon;ws.send(hello(m.mon));
      }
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
