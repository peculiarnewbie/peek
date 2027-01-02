// Browser resources live here. The page, route, operation and stream
// lifecycle are decided in app.blood, including all request/session IDs.
import {createRuntime,mountIsland,preloadFeatures} from './runtime.js';
import {send,effects} from './bus.js';
const $ = selector => document.querySelector(selector);
const direct=document.body.dataset.mode!=='hosted', plugin=document.body.dataset.mode==='plugin';
const requests=new Map(), uploads=new Map();
let desktop, loading, session, fragment, frame, capture, camera, pendingLink, nextFile=0;
const dispatch=(t,fields={})=>send({t,now:Date.now(),...fields});
const moduleURL=name=>new URL(name,import.meta.url);
function storage() {
  const values=Object.create(null);
  try {
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith('peek-') || (plugin && ['peek-token','peek-machines'].includes(k))) continue;
      values[k]=localStorage.getItem(k);
    }
  } catch {}
  return values;
}
function preferredFocus() {
  return $('dialog[open] .operation-cancel') || $('#settings [aria-current]') ||
    $('#pairhere input') || $('#ppage button') || $('#screen');
}
function focus() { preferredFocus()?.focus({preventScroll:true}); }
async function http(id,host,path,token,post,upload,timeout) {
  const controller=new AbortController();
  requests.set(id,controller);
  const timer=setTimeout(()=>controller.abort(),timeout);
  let status=0,value='';
  try {
    const headers=new Headers();
    if (token) headers.set('Authorization','Bearer '+token);
    let body=post;
    if (upload) {
      body=uploads.get(upload[0]);
      if (!body) throw Error();
      headers.set('Content-Type','application/octet-stream');
      headers.set('x-peek-source',upload[1]);
      headers.set('x-peek-grant',upload[2]);
    } else if (post!==null) headers.set('Content-Type','application/json');
    const r=await fetch((host?'https://'+host:location.origin)+path,{
      signal:controller.signal,credentials:'omit',cache:'no-store',redirect:'error',
      method:body===null?'GET':'POST',headers,body,
    });
    value=await r.text();
    status=r.status;
  } catch {} finally {
    clearTimeout(timer);
    if (requests.delete(id)) dispatch('reply',{id,status,value,on:controller.signal.aborted});
    if (upload) uploads.delete(upload[0]);
  }
}

// Reject non-JSON structured clone values before stringify. Only a single
// top-level File is retained separately, never copied through either wasm.
function envelope(input) {
  const seen=new Set();
  let budget=131072;
  function check(v,depth) {
    if (--budget<0 || depth>36) throw Error();
    if (v===null || typeof v==='boolean' || Number.isFinite(v)) return;
    if (typeof v==='string') { if ((budget-=v.length)<0) throw Error(); return; }
    if (typeof v!=='object' || seen.has(v)) throw Error();
    seen.add(v);
    const array=Array.isArray(v);
    if (Object.getPrototypeOf(v)!==(array?Array.prototype:Object.prototype)) throw Error();
    const keys=Object.keys(v);
    if (array && keys.length!==v.length) throw Error();
    for (let i=0;i<keys.length;i++) {
      const k=keys[i];
      if ((array && k!==String(i)) || (budget-=k.length)<0) throw Error();
      check(v[k],depth+1);
    }
  }
  const file=input.file;
  if (file instanceof File) delete input.file;
  check(input,0);
  const fields={data:input};
  if (file instanceof File) {
    if (uploads.size>=8) throw Error();
    Object.assign(fields,{resource:++nextFile,name:file.name,size:file.size});
    uploads.set(nextFile,file);
  }
  return fields;
}
addEventListener('message',e=>{
  const f=frame;
  if (!f?.el.isConnected || e.source!==f.el.contentWindow || e.origin!==f.origin) return;
  let fields;
  try { fields=envelope(e.data); } catch { return; }
  dispatch('message',{id:f.id,origin:e.origin,on:!!navigator.userActivation?.isActive,...fields});
});
function post(id,data) {
  if (id===frame?.id && frame.el.isConnected) frame.el.contentWindow?.postMessage(data,frame.origin);
}
function stopScan() {
  camera?.getTracks().forEach(track=>track.stop());
  camera=null;
}
async function scan(id) {
  const video=$('#qrscan video');
  try {
    const reader=new BarcodeDetector({formats:['qr_code']});
    const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}}});
    if (!video?.isConnected) { stream.getTracks().forEach(t=>t.stop()); return; }
    camera=video.srcObject=stream;
    await video.play();
    while (camera===stream && video.isConnected) {
      const [result]=await reader.detect(video);
      if (result && camera===stream) dispatch('scanned',{id,value:result.rawValue});
      await new Promise(resolve=>setTimeout(resolve,180));
    }
  } catch(e) {
    if (video?.isConnected) { stopScan(); dispatch('camera',{id,on:e.name==='NotAllowedError'}); }
  }
}
async function lock(on) {
  try {
    if (on && document.fullscreenElement) await navigator.keyboard?.lock();
    else navigator.keyboard?.unlock();
  } catch {}
}
function getDesktop() {
  return loading??=import(moduleURL('desktop.js')).then(async d=>{ await d.ready; return desktop=d; });
}
const service={
  load(id) {
    dispatch('load',{id,path:location.pathname,search:location.search,hash:fragment,data:storage()});
    fragment='';
    if (pendingLink) { dispatch('go',{value:pendingLink}); pendingLink=undefined; }
  },
  store(key,value) {
    try { if (value===null) localStorage.removeItem(key); else localStorage.setItem(key,value); } catch {}
    if (key==='peek-touch') desktop?.touch(value==='direct');
  },
  tiles(){ dispatch('tiles',{data:storage()}); },
  async wipe(key,dir){
    const d=desktop??await getDesktop();
    d.storageLost(key);
    await d.wipe(key,dir);
  },
  http(id,host,path,timeout,...args){ void http(id,host,path,...args,timeout); },
  abort(id){ requests.get(id)?.abort(); requests.delete(id); },
  clock(id){ dispatch('clock',{id}); },
  after(id,ms){ setTimeout(()=>dispatch('timer',{id}),ms); },
  random(id,n){ dispatch('random',{id,value:Array.from(crypto.getRandomValues(new Uint8Array(n)),v=>v.toString(16).padStart(2,'0')).join('')}); },
  async copy(id,value) {
    try { await navigator.clipboard.writeText(value); dispatch('copy',{id,on:true}); }
    catch { dispatch('copy',{id,on:false}); }
  },
  capture(id,key){ capture=id?{id,key}:null; },
  settings(){ dispatch('settings',{data:storage()}); },
  invalidate(key){ desktop?.storageLost(key); },
  navigate(path,replace){ history[replace?'replaceState':'pushState'](null,'',path); },
  reload(){ location.reload(); },
  full(on){ (on?document.documentElement.requestFullscreen?.():document.exitFullscreen?.())?.catch(()=>{}); },
  focus,lock,scan,stopScan,post,
  async connect(id,...args) {
    session=id;
    const d=desktop??await getDesktop();
    if (session===id) d.connect(send,id,...args);
  },
  async stream(id,cmd) {
    if (id!==session) return;
    const d=desktop??await getDesktop();
    if (id===session) d.stream(id,cmd);
  },
  stop(id){ if (id===session) { desktop?.stop(id); session=undefined; } },
  frame(id,origin,path,ticket,sandbox,allow,title,embedded) {
    const el=document.createElement('iframe');
    frame={id,origin,el};
    el.title=title;
    el.setAttribute('sandbox',sandbox);
    el.allow=allow;
    el.referrerPolicy='no-referrer';
    el.onload=()=>{ if (frame?.el===el) { uploads.clear(); dispatch('frame',{id}); } };
    el.src=origin+path+'#ticket='+encodeURIComponent(ticket)+(embedded?'&embed=1':'');
    $(embedded?'.sp-frame':'#ppage,#frame').append(el);
  },
  closeFrame(id){ if (frame?.id===id) { frame.el.remove(); frame=null; uploads.clear(); } },
  theme(id) {
    const css=getComputedStyle(document.documentElement), vars={};
    for (const key of ['page','surface','raised','ink','ink-2','muted','line','s1','good','warning','sans'])
      vars['--'+key]=css.getPropertyValue('--'+key).trim();
    post(id,{t:'theme',vars});
  },
  qr(id,path) {
    const el=$('[data-qr="'+id+'"]');
    if (!el || !path) return;
    const ns='http://www.w3.org/2000/svg';
    const svg=document.createElementNS(ns,'svg'), code=document.createElementNS(ns,'path');
    svg.setAttribute('viewBox','-4 -4 73 73');
    svg.setAttribute('shape-rendering','crispEdges');
    svg.setAttribute('role','img');
    svg.setAttribute('aria-label','Pairing QR code');
    code.setAttribute('d',path);
    code.setAttribute('fill','black');
    svg.append(code);
    el.replaceChildren(svg);
  },
  context(id,session) {
    desktop?.stream(session,{t:"flush"});
    const d=new Date(), pad=n=>String(n).padStart(2,'0'), canvas=$('#screen');
    const stamp=d.getFullYear()+pad(d.getMonth()+1)+pad(d.getDate())+'-'+pad(d.getHours())+pad(d.getMinutes())+pad(d.getSeconds());
    dispatch('context',{id,session,value:d.toISOString(),stamp,w:canvas.width,h:canvas.height,
      data:{userAgent:navigator.userAgent,width:innerWidth,height:innerHeight,dpr:devicePixelRatio}});
  },
  download(name,body) {
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([body],{type:'application/json'}));
    link.download=name;
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),60000);
  },
};

function placeMenu(menu, btn) {
  if (!menu || !btn) return;
  const r=btn.getBoundingClientRect(), margin=8+menu.offsetWidth/2;
  menu.style.left=1+Math.min(innerWidth-margin,Math.max(margin,r.left+r.width/2))+'px';
  menu.style.top=($('#bar').getBoundingClientRect().bottom+7)+'px';
}
function placeKeys() {
  placeMenu($('#keys-menu'),$('#bar [data-action=keys]'));
  placeMenu($('#apps-menu'),$('#bar [data-action=apps]'));
}
function resize() {
  placeKeys();
  if (tipShown) placeTip(tipShown);
  document.body.style.setProperty('--bottom-inset',($('#kbd')?.offsetHeight??0)+'px');
  if ($('#stats')) dispatch('resize',{x:innerWidth,y:innerHeight,panel:$('#stats').offsetWidth});
}
let drag, dock, panel, dialog, settings;
const TIP_OPEN_MS=450, TIP_SKIP_MS=350;
let tipEl, tipTarget, tipShown, tipWarm=false, tipOpenTimer, tipCoolTimer;
function ensureTip() {
  if (!tipEl) {
    tipEl=document.createElement('div');
    tipEl.id='btn-tip'; tipEl.setAttribute('role','tooltip'); tipEl.setAttribute('aria-hidden','true');
    document.body.append(tipEl);
  }
  return tipEl;
}
function placeTip(el) {
  if (!tipEl || !el?.isConnected) return;
  const r=el.getBoundingClientRect(), w=tipEl.offsetWidth, h=tipEl.offsetHeight, gap=8;
  const left=Math.max(8,Math.min(innerWidth-w-8,r.left+r.width/2-w/2));
  const below=r.bottom+gap+h<=innerHeight-8;
  const top=below?r.bottom+gap:Math.max(8,r.top-gap-h);
  tipEl.style.left=Math.round(left)+'px';
  tipEl.style.top=Math.round(top)+'px';
}
function showTip(el,instant) {
  clearTimeout(tipOpenTimer); clearTimeout(tipCoolTimer);
  const text=el?.dataset?.tip;
  if (!el?.isConnected || !text) { hideTip(false); return; }
  const t=ensureTip();
  if (tipShown && tipShown!==el) tipShown.removeAttribute('aria-describedby');
  t.textContent=text;
  if (instant) t.dataset.instant=''; else delete t.dataset.instant;
  t.dataset.open='';
  t.setAttribute('aria-hidden','false');
  el.setAttribute('aria-describedby','btn-tip');
  tipShown=el; tipWarm=true;
  placeTip(el);
}
function hideTip(keepWarm) {
  clearTimeout(tipOpenTimer); clearTimeout(tipCoolTimer);
  if (tipShown) { tipShown.removeAttribute('aria-describedby'); tipShown=null; }
  if (tipEl) { delete tipEl.dataset.open; delete tipEl.dataset.instant; tipEl.setAttribute('aria-hidden','true'); }
  if (keepWarm && tipWarm) tipCoolTimer=setTimeout(()=>{ tipWarm=false; },TIP_SKIP_MS);
  else tipWarm=false;
}
const observer=new ResizeObserver(resize);
function reconcile() {
  placeKeys();
  if (tipShown) {
    if (!tipShown.isConnected || !tipShown.dataset.tip) hideTip(false);
    else { if (tipEl && tipEl.textContent!==tipShown.dataset.tip) tipEl.textContent=tipShown.dataset.tip; placeTip(tipShown); }
  }
  const home=!!$('#devices');
  for (const img of document.querySelectorAll("img[data-jpeg]")) { const url="data:image/jpeg;base64,"+img.dataset.jpeg; if (img.src!==url) img.src=url; }
  document.body.classList.toggle('home',home);
  document.body.classList.toggle('sleeping',!!$('#sleep'));
  document.body.classList.toggle('stale',!!$('#bar') && !$('#dot.on'));
  $('#stage').inert=!!(home || $('#ppage,#frame,#settings,#sleep,#pairhere'));
  const kbd=$('#kbd'), stats=$('#stats'), modal=$('dialog');
  if (kbd!==dock || stats!==panel) {
    observer.disconnect();
    if (kbd) observer.observe(kbd);
    if (stats) observer.observe(stats);
    dock=kbd; panel=stats; resize();
  }
  if (modal!==dialog) {
    dialog=modal;
    if (dialog) { dialog.showModal(); focus(); }
  }
  if (settings!==$('#settings')) {
    settings=$('#settings');
    if (settings) focus(); else capture=null;
  }
}
function events() {
  addEventListener('popstate',()=>dispatch('history',{value:location.pathname}));
  addEventListener('hashchange',()=>{ if (direct && !plugin) dispatch('fragment',{value:location.hash}); });
  addEventListener('online',()=>dispatch('probe'));
  addEventListener('resize',resize);
  addEventListener('pagehide',stopScan);
  addEventListener('storage',({key,oldValue,newValue,storageArea})=>{
    if (storageArea===localStorage && key?.startsWith('peek-') && !plugin)
      dispatch('storage',{key,before:oldValue,value:newValue});
  });
  for (const type of ['focus','blur']) addEventListener(type,()=>{ if (type==='blur') hideTip(false); dispatch('focused',{on:document.hasFocus()}); });
  document.addEventListener('visibilitychange',()=>dispatch('hidden',{on:document.hidden}));
  document.addEventListener('fullscreenchange',()=>dispatch('full',{on:!!document.fullscreenElement}));
  document.addEventListener('submit',e=>e.preventDefault());
  document.addEventListener('click',e=>{
    const a=e.target.closest('a');
    if (!direct && a && a.origin===location.origin && /^\/(?:screen\/.*|plugins\/?)?$/.test(a.pathname) &&
        !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.button===0 && !a.target) {
      e.preventDefault(); dispatch('go',{value:a.pathname});
    }
    if (e.target.closest('#status')) dispatch('bar');
    if (e.target.closest('#sleep')) dispatch('resume');
    const key=e.target.closest('[data-code]');
    if (key && !e.detail) for (const down of [true,false]) desktop?.stream(session,{t:'key',code:key.dataset.code,down});
  });
  document.addEventListener('keydown',e=>{
    if (e.target.id==='status' && (e.key===' ' || e.key==='Enter')) {
      e.preventDefault(); dispatch('bar'); return;
    }
    if (capture) {
      e.preventDefault(); e.stopImmediatePropagation();
      const {id,key}=capture;
      dispatch('capture',{id,key,code:e.code,ctrl:e.ctrlKey,alt:e.altKey,shift:e.shiftKey,meta:e.metaKey,cancel:e.key==='Escape'});
    } else if (e.key==='Escape' && tipShown) {
      hideTip(false);
    } else if (e.key==='Escape' && $('#settings,dialog,#keys-menu,#apps-menu,#qrscan,#ppage,#frame')) {
      e.preventDefault(); e.stopImmediatePropagation(); dispatch('escape');
    } else if (e.code==='Space' && $('#sleep')) { e.preventDefault(); dispatch('resume'); }
    else if (e.target.id==='kbd-text' && e.key==='Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault(); $('#kbd [data-action="send"]').click();
    }
  },true);
  let strip;
  const held=new Map();
  document.addEventListener('pointerover',e=>{
    if (e.pointerType==='touch') return;
    const el=e.target.closest?.('[data-tip]');
    if (el===tipTarget) return;
    tipTarget=el;
    clearTimeout(tipOpenTimer); clearTimeout(tipCoolTimer);
    if (!el || !el.dataset.tip) { hideTip(true); return; }
    if (tipWarm) showTip(el,true);
    else tipOpenTimer=setTimeout(()=>{ if (tipTarget===el) showTip(el,false); },TIP_OPEN_MS);
  });
  document.addEventListener('pointerout',e=>{
    if (e.pointerType==='touch') return;
    if (!e.relatedTarget) { tipTarget=null; hideTip(true); }
  });
  document.addEventListener('focusin',e=>{
    const el=e.target.closest?.('[data-tip]');
    if (el && el.matches(':focus-visible')) { tipTarget=el; showTip(el,tipWarm); }
  });
  document.addEventListener('focusout',e=>{
    if (tipShown && e.target===tipShown) { tipTarget=null; hideTip(true); }
  });
  document.addEventListener('pointerdown',e=>{
    hideTip(false);
    if ($('#keys-menu') && !e.target.closest('#keys-menu,#bar [data-action=keys]')) dispatch('escape');
    if ($('#apps-menu') && !e.target.closest('#apps-menu,#bar [data-action=apps]')) dispatch('escape');
    if (e.target.id==='scroll-strip' && !strip) {
      e.preventDefault(); e.target.setPointerCapture(e.pointerId);
      strip={id:e.pointerId,y:e.clientY}; e.target.classList.add('held'); return;
    }
    if (e.button!==0) return;
    const head=e.target.closest('#stats-head'), key=e.target.closest('[data-code]');
    if (head && !e.target.closest('button')) {
      e.preventDefault(); head.setPointerCapture(e.pointerId); drag=e.pointerId;
      dispatch('drag',{id:drag,x:e.clientX,y:e.clientY});
    }
    if (key) {
      e.preventDefault(); key.setPointerCapture(e.pointerId);
      desktop?.stream(session,{t:'key',code:key.dataset.code,down:true});
      if (key.hasAttribute('data-mod')) {
        const id=session, code=key.dataset.code;
        held.set(e.pointerId,setTimeout(()=>desktop?.stream(id,{t:'key',code,down:true,lock:true}),500));
      }
    }
  });
  document.addEventListener('pointermove',e=>{
    if (strip?.id===e.pointerId) {
      desktop?.scrollStrip(e.clientY-strip.y); strip.y=e.clientY;
    }
    if (e.pointerId===drag) dispatch('move',{id:drag,x:e.clientX,y:e.clientY});
    const chart=e.target.closest('#chart');
    if (chart) dispatch('hover',{x:e.clientX-chart.getBoundingClientRect().left,y:chart.clientWidth});
  });
  document.addEventListener('pointerout',e=>{ if (e.target.id==='chart') dispatch('leave'); });
  document.addEventListener('lostpointercapture',e=>{
    clearTimeout(held.get(e.pointerId)); held.delete(e.pointerId);
    if (strip?.id===e.pointerId) { strip=undefined; e.target.classList.remove('held'); }
    if (drag===e.pointerId) { dispatch('end',{id:drag}); drag=undefined; focus(); }
    const key=e.target.closest?.('[data-code]');
    if (key) desktop?.stream(session,{t:'key',code:key.dataset.code,down:false});
  });
  new MutationObserver(reconcile).observe($('#app'),{subtree:true,childList:true,attributes:true,attributeFilter:['class','data-jpeg','data-tip']});
}

export async function mount(live,hash,ex) {
  desktop=live;
  fragment=hash;
  const [exports]=await Promise.all([ex??WebAssembly.instantiateStreaming(fetch(moduleURL('app.wasm'))).then(r=>r.instance.exports),preloadFeatures('host')]);
  if (!ex) exports.__wasm_call_ctors?.();
  effects((name,...args)=>service[name](...args));
  $('#app').removeEventListener('click',earlyLink,true);
  mountIsland($('#app'),createRuntime(exports),1,'peek');
  events();
  const touch=matchMedia('(pointer:coarse)').matches;
  document.body.classList.toggle('touch',touch);
  dispatch('init',{on:direct,plugin,touch,origin:location.origin,ua:navigator.userAgent,hidden:document.hidden,
    lock:!!navigator.keyboard?.lock,scan:!!(navigator.mediaDevices?.getUserMedia && window.BarcodeDetector),
    tiles:!!(isSecureContext && crypto.subtle && globalThis.createImageBitmap && navigator.storage?.getDirectory && window.Worker && window.OffscreenCanvas)});
  if (!direct) navigator.permissions?.query({name:'local-network-access'}).then(status=>{
    const report=()=>dispatch('denied',{on:status.state==='denied'});
    status.addEventListener('change',report); report();
  }).catch(()=>{});
  if (!plugin && isSecureContext) navigator.serviceWorker?.register('/sw.js').catch(()=>{});
}
// With a service worker the complete app is already cached. On a cold
// visit let Blood draw the saved list while the interactive module loads.
// The only early action is following a link. Keep modified clicks native.
async function firstList() {
  if (location.pathname!=='/' || location.search || location.hash || navigator.serviceWorker?.controller) return;
  const values={};
  for (const key of ['peek-machines','peek-cards','peek-machines-view','peek-favorite','peek-plugins-picked'])
    values[key]=localStorage.getItem(key);
  if (!values['peek-machines'] || values['peek-machines']==='[]') return;
  const root=$('#app');
  const data=new TextEncoder().encode(JSON.stringify(values));
  const {instance:{exports:ex}}=await WebAssembly.instantiateStreaming(fetch(moduleURL('list.wasm')), {env:{
    peek_list_html(p,n) {
      root.innerHTML=new TextDecoder().decode(new Uint8Array(ex.memory.buffer,p,n));
      for (const b of root.querySelectorAll('button')) b.disabled=true;
      root.addEventListener('click',earlyLink,true);
    },
  }});
  ex.__wasm_call_ctors?.();
  const p=ex.blood_alloc(data.length,16);
  new Uint8Array(ex.memory.buffer,p,data.length).set(data);
  ex.peek_list(p,data.length);
  // Avoid competing with the layout of the saved list. The full module
  // replaces it once it can handle commands and start discovery.
  if (root.querySelector('.dopen') && !document.hidden) await new Promise(resolve=>{
    const next=()=>{ document.removeEventListener('visibilitychange',next);resolve(); };
    requestAnimationFrame(next);
    document.addEventListener('visibilitychange',next);
  });
}
function earlyLink(e) {
  const a=e.target.closest('a.dopen');
  if (!a || a.origin!==location.origin || e.button || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  e.preventDefault();
  pendingLink=a.pathname;
}
if (!direct) void firstList().catch(()=>{}).then(()=>mount(null,location.hash));
