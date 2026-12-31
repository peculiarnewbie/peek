// Serve both pages from one origin. Only a browser on this origin can
// upgrade, and the upstream is always the isolated fake-compositor rig.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants } from 'node:zlib';
import { rig,root } from '../../blood-host/tests/rig';

const site = join(import.meta.dir,'../.out/site');
const resolve = (path:string) => join(process.env.PEEK_BUILD_ROOT || root,path);
const assets = new Map<string,{body:Uint8Array,type:string}>();
function asset(path:string,raw:Uint8Array,type:string) {
  assets.set(path,{body:brotliCompressSync(raw,{params:{[constants.BROTLI_PARAM_QUALITY]:Bun.main.endsWith("/measure.ts")?11:3}}),type});
}
for (const path of readdirSync(site)) {
  const file = Bun.file(join(site,path));
  if (path.match(/\.(wasm|html|js|png|svg|webmanifest)$/)) asset('/'+path,readFileSync(join(site,path)),file.type);
}
const touch = readFileSync(join(site,'index.html'),'utf8').replace('<body data-mode="direct">',`<body data-mode="direct">
<script>const nativeMatch=matchMedia; window.matchMedia=q=>q==='(pointer:coarse)'?{matches:true}:nativeMatch(q);localStorage.setItem('peek-pin','1');</script>`);
asset('/touch.html',Buffer.from(touch),'text/html');
export async function setup(rust=false, secure=false, hosted=false) {
  const host = rust?resolve('target/release/peek'):join(import.meta.dir,'../../blood-host/peek-blood');
  if (!existsSync(host)) throw Error('Build the test host or set PEEK_BUILD_ROOT');
  const port = rust ? 19582 : 19581;
  if (Bun.spawnSync(['ss','-ltnH','sport = :'+port]).stdout.length) throw Error('test port in use');
  // Rust can stall before hello with the fake clipboard enabled.
  // Exercise clipboard transfer on the Blood host.
  const web = "https://127.0.0.1:"+(rust?19584:19583);
  if (hosted) {
    const home=join(site,'../hosted');
    for (const name of readdirSync(join(home,'assets'))) {
      const file=join(home,'assets',name);
      asset('/assets/'+name,readFileSync(file),Bun.file(file).type);
    }
    for (const name of ['index.html','sw.js','manifest.webmanifest']) {
      const file=join(home,name);
      asset('/'+name,readFileSync(file),Bun.file(file).type);
    }
  }
  let shipping=false;
  if (hosted && Bun.main.endsWith('/measure.ts')) {
    const dist=resolve('client/.cloudflare/output/v0/workers/default/assets');
    for (const name of ['index.html','sw.js',...readdirSync(join(dist,'assets')).map(n=>'assets/'+n)]) {
      const file=join(dist,name);
      asset('/ship/'+name,readFileSync(file),Bun.file(file).type);
    }
  }
  const r = await rig(port,[host,...(hosted?['--web',web]:[]),...(rust?['--no-clipboard']:[]),'--bind','127.0.0.1']);
  try {
    const html = readFileSync(resolve('client/dist/index.html'));
    asset('/ship.html',html,'text/html');
    const scheme = secure?'https':'http';
    let tls;
    if (secure) {
      const key = r.dir+'/local.key', cert = r.dir+'/local.pem';
      const made = Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1',
        '-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert]);
      if (!made.success) throw Error('test certificate');
      tls = {key:Bun.file(key),cert:Bun.file(cert)};
    }
    const offers:number[] = [], videos:number[] = [], images:number[] = [];
    let alternate:Awaited<ReturnType<typeof rig>>|undefined;
    let replay = false, hits = 0, video = 0;
    let hold:Promise<void>|undefined;
    function inspect(data:ArrayBuffer) {
      const b = Buffer.from(data);
      if (b[0] !== 1) return;
      const flags = b[16];
      let pos = 17;
      if (flags & 16) pos += 2 + b.readUInt16LE(pos)*12;
      if (flags & 32) {
        const file = b[pos++] === 4;
        const count = b.readUInt16LE(pos);
        if (file) hits += count;
        pos += 2 + count*4;
        pos += 2 + b.readUInt16LE(pos)*(file?12:4);
      }
      if (flags & 8) for (let i=0; i<b.readUInt16LE(9); i++) {
        if (b[pos+8] === 4) video++;
        pos += 13+b.readUInt32LE(pos+9);
      }
    }
    let opens = 0, frames = 0, acks = 0, total = 0;
    const inputs:any[] = [], sockets = new Set<any>();
    const server = Bun.serve<any>({
      hostname:'127.0.0.1',port:hosted?Number(new URL(web).port):0,tls,
      async fetch(req,server) {
        const url = new URL(req.url);
        if (url.pathname === '/ws' && req.headers.get('origin') === scheme+'://127.0.0.1:'+server.port) {
          if (server.upgrade(req,{data:{query:url.search,queue:[]}})) return;
        }
        if (!hosted && url.pathname.startsWith('/p/screen/')) {
          const path=url.pathname.slice('/p/screen/'.length) || 'plugin.html';
          const file=assets.get('/'+path);
          if (file) return new Response(file.body,{headers:{'content-encoding':'br','content-type':file.type}});
        }
        if (url.pathname==='/favicon.ico') return new Response(null,{status:204});
        if (url.pathname.startsWith('/api/clip/')) return fetch(r.base+url.pathname,{redirect:'error'});
        if (url.pathname==='/desktop.wasm' && hold) await hold;
        const origin=scheme+'://127.0.0.1:'+server.port;
        if (/^\/api\/(update|restart)/.test(url.pathname)) return new Response(null,{status:403});
        if (url.pathname==='/.well-known/peek' || url.pathname.startsWith('/api/') || url.pathname.startsWith('/p/')) {
          const headers=new Headers();
          for (const name of ['authorization','content-type','x-peek-grant','x-peek-source'])
            if (req.headers.has(name)) headers.set(name,req.headers.get(name)!);
          if (req.headers.has('origin') && req.headers.get('origin')!==origin) return new Response(null,{status:403});
          if (hosted) headers.set('origin',web);
          else if (req.headers.has('origin')) headers.set('origin',r.base);
          const target=url.hostname==="peer.localhost" && alternate ? alternate : r;
          return fetch(target.base+url.pathname+url.search,{method:req.method,headers,
            body:req.method==='POST'?await req.arrayBuffer():undefined,redirect:'error'});
        }
        const path=url.pathname==='/' || (hosted && /^\/(screen\/|pair|plugins)/.test(url.pathname))?'/index.html':url.pathname;
        const file = assets.get((shipping?'/ship':'')+path);
        if (file) return new Response(file.body,{headers:{'content-encoding':'br','content-type':file.type,
          'cache-control':url.pathname.endsWith('.html')?'no-cache':'max-age=3600'}});
        return new Response(null,{status:404});
      },
      websocket:{
        open(ws) {
          opens++; sockets.add(ws);
          videos.push(Number(new URLSearchParams(ws.data.query).get("vid")));
          if (replay) return;
          const peer = ws.data.peer = new WebSocket(r.base.replace('http','ws')+'/ws'+ws.data.query,{headers:{Origin:hosted?web:r.base}} as any);
          peer.binaryType = 'arraybuffer';
          peer.onopen = () => { for (const m of ws.data.queue) peer.send(m); ws.data.queue.length=0; };
          peer.onmessage = e => {
            total += typeof e.data === 'string'?Buffer.byteLength(e.data):e.data.byteLength;
            if (typeof e.data !== 'string') { frames++; inspect(e.data); }
            ws.send(e.data);
          };
          peer.onclose = e => ws.close(e.code === 1006?1011:e.code);
        },
        message(ws,m) {
          if (typeof m !== 'string' && m[0]===1) images.push(m.length);
          if (typeof m !== 'string' && m[0]===3) offers.push(m.length);
          if (typeof m === 'string') {
            const ev = JSON.parse(m);
            if (ev.t === 'ack') acks++; else inputs.push(ev);
          }
          if (!ws.data.peer) return;
          if (ws.data.peer.readyState === 1) ws.data.peer.send(m); else ws.data.queue.push(m);
        },
        close(ws) { sockets.delete(ws); ws.data.peer?.close(); },
      },
    });
    return {r,host,inputs,offers,videos,images,base:scheme+'://127.0.0.1:'+server.port,
      url:(path:string) => scheme+'://127.0.0.1:'+server.port+'/'+path+'.html#'+r.token,
      get counts(){return {opens,frames,acks,total,hits,video};},
      peer(other:Awaited<ReturnType<typeof rig>>) { alternate=other; },
      shipping(value:boolean) { shipping=value; },
      replay() { replay=true; },
      holdDesktop(until:Promise<void>) { hold=until; },
      send(data:string|Uint8Array) { for (const ws of sockets) ws.send(data); },
      close:(code:number) => {for (const ws of sockets) ws.close(code);},
      stop:async()=>{server.stop(true); await r.stop();},
    };
  } catch(e) { await r.stop(); throw e; }
}

// Obtain a disposable browser credential from an isolated host. The local
// secret never crosses the relay or appears in page JavaScript.
export async function pair(r:Awaited<ReturnType<typeof rig>>,origin:string) {
  const key=readFileSync(r.dir+'/config/local-secret','utf8').trim();
  const {code}=await (await fetch(r.base+'/api/pair-code',{method:'POST',headers:{Authorization:'Bearer '+key}})).json();
  const auth=await (await fetch(r.base+'/api/pair',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({code,label:'Test'})})).json();
  if (!auth.token) throw Error('pairing failed');
  return {token:auth.token,id:auth.id};
}
