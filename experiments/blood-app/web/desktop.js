import {codecs,mark,place} from './codecs.js';
// Imported slices are borrowed until the call returns. No JS exception may
// escape an import and no wasm export may re-enter a borrowed Desktop.
const canvas = document.querySelector('#screen'), stage = canvas.parentNode;
const ctx = canvas.getContext('2d', {alpha:false}), pointer = document.querySelector('#pointer');
const enc = new TextEncoder(), dec = new TextDecoder();
let wasm, handle, generation = 0n, socket, scratch = 0, capacity = 0;
const bytes = (p,n) => new Uint8Array(wasm.memory.buffer,p,n);
const text = (p,n) => dec.decode(bytes(p,n));
function load(data) {
  if (typeof data === 'string') data = enc.encode(data);
  const n = data.byteLength;
  if (capacity < n) {
    if (capacity) wasm.blood_free(scratch,capacity);
    capacity = Math.max(4096,n);
    scratch = wasm.blood_alloc(capacity,16);
    if (!scratch) throw Error('wasm allocation failed');
  }
  bytes(scratch,n).set(data);
  return n;
}
function reply(id,kind,n=0,data) {
  if (generation !== id || !handle) return;
  const len = data ? load(data) : 0;
  wasm.peek_event(handle,id,performance.now(),kind,n,scratch,len);
}
function later(id,kind,n,data) { queueMicrotask(() => reply(id,kind,n,data)); }
// What went wrong, for the recover event in Stats.
const detail = e => e ? String(e.name ? e.name+': '+e.message : e).slice(0,200) : '';
function input(kind,flags=0,data=null,pid=0,x=0,y=0,buttons=0,id=generation) {
  if (!handle || id !== generation) return;
  const len = data ? load(data) : 0;
  return wasm.peek_input(handle,id,performance.now(),kind,flags,scratch,len,pid,x,y,buttons,devicePixelRatio);
}
function timer(id,at,run) {
  const fire = () => {
    const left = Number(at)-performance.now();
    if (left > 0) setTimeout(fire,Math.ceil(left));
    else if (id === generation) run();
  };
  setTimeout(fire,Math.max(0,Math.ceil(Number(at)-performance.now())));
}
let wake, wanted = false, pendingWake = false;
const direct = document.body.dataset.mode !== 'hosted';
const plugin = document.body.dataset.mode === 'plugin';
const originalHash = location.hash;
let session, deliver, cacheKey, pending = [];
let unblock;
const painted=new Promise(resolve=>unblock=resolve);
export function storageLost(key) {
  if (key===cacheKey) reply(generation,14,1);
}
function notify(t, fields) {
  const event = {t,at:performance.now(),now:Date.now(),...fields};
  if (deliver && session) deliver({...event,id:session});
  else if (pending.length < 256) pending.push(event);
}
export async function wipe(key, dir) {
  try { localStorage.removeItem(key); } catch {}
  for (let attempt=0;;attempt++) {
    const delay=wasm.peek_clear_delay(attempt,false);
    if (delay<0) return;
    if (delay) await new Promise(resolve=>setTimeout(resolve,delay));
    try {
      if (wasm.peek_clear_delay(attempt,!!localStorage.getItem(key))<0) return;
      await (await navigator.storage.getDirectory()).removeEntry(dir,{recursive:true});
      return;
    } catch(e) { if (e.name === 'NotFoundError') return; }
  }
}
async function wakeLock() {
  if (!wanted) { await wake?.release(); wake = null; return; }
  if (wake || pendingWake || !navigator.wakeLock) return;
  pendingWake = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!wanted) await lock.release();
    else {
      wake = lock;
      lock.onrelease = () => { if (wake === lock) wake = null; };
    }
  } catch {} finally { pendingWake = false; }
}
const avc = 'avc1.42E01F';
let audioOn = false, audioCtx = null, audioNode = null, audioDec = null, audioWait = null;
// Loudness is heard roughly as a power of the gain: squared, half way
// along sounds about half as loud.
let audioGain = null, loudness = 1;
function setVolume(v) {
  loudness = (Math.min(100, Math.max(0, +v || 0)) / 100) ** 2;
  if (!audioGain) return;
  // A jump clicks, so glide there. The glide never quite arrives: finish it,
  // for silence at 0 and the samples untouched at 100.
  const now = audioCtx.currentTime, gain = audioGain.gain;
  gain.cancelScheduledValues(now);
  gain.setTargetAtTime(loudness, now, 0.015);
  gain.setValueAtTime(loudness, now + 0.15);
}
// A saved choice turns audio on before any gesture, and the browser may
// then hold the context suspended. Wait for input that lets it play. Not
// every event does (Escape, or a finger going down rather than up), so
// keep listening until the context runs.
function unlockAudio(ctx) {
  const wait = new AbortController(), options = { capture: true, passive: true, signal: wait.signal };
  const resume = () => { ctx.resume().catch(() => {}); };
  audioWait = wait;
  ctx.addEventListener('statechange', () => { if (ctx.state === 'running') wait.abort(); }, { signal: wait.signal });
  for (const type of ['pointerdown', 'pointerup', 'keydown']) document.addEventListener(type, resume, options);
  resume();
}
async function setAudio(on) {
  if (on === audioOn) return;
  audioOn = on;
  if (!on) {
    const ctx = audioCtx, node = audioNode, dec = audioDec;
    // Clear these before waiting: audio may be turned on again meanwhile.
    audioDec = audioNode = audioGain = audioCtx = null;
    audioWait?.abort();
    audioWait = null;
    try { dec?.close(); } catch {}
    try { node?.disconnect(); } catch {}
    try { await ctx?.close(); } catch {}
    return;
  }
  if (typeof AudioDecoder !== 'function' || typeof AudioContext !== 'function') { audioOn = false; return; }
  let ctx;
  try {
    ctx = audioCtx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    // Do not await resume(): without a gesture it stays pending.
    if (ctx.state !== 'running') unlockAudio(ctx);
    await ctx.audioWorklet.addModule(new URL("audio.js", import.meta.url));
    if (audioCtx !== ctx) return;
    const node = audioNode = new AudioWorkletNode(ctx, 'peek-audio', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
    audioGain = new GainNode(ctx, { gain: loudness });
    node.connect(audioGain).connect(ctx.destination);
    const dec = audioDec = new AudioDecoder({
      output(frame) {
        if (!audioOn || !audioNode) { frame.close(); return; }
        const n = frame.numberOfFrames;
        const l = new Float32Array(n), r = new Float32Array(n);
        if (frame.format === 'f32-planar') {
          frame.copyTo(l, { planeIndex: 0, format: 'f32-planar' });
          frame.copyTo(r, { planeIndex: frame.numberOfChannels > 1 ? 1 : 0, format: 'f32-planar' });
        } else {
          const inter = new Float32Array(n * Math.max(1, frame.numberOfChannels));
          frame.copyTo(inter, { planeIndex: 0, format: 'f32' });
          if (frame.numberOfChannels > 1) {
            for (let i = 0; i < n; i++) { l[i] = inter[i * 2]; r[i] = inter[i * 2 + 1]; }
          } else { l.set(inter); r.set(inter); }
        }
        audioNode.port.postMessage({ l, r }, [l.buffer, r.buffer]);
        frame.close();
      },
      error() {},
    });
    dec.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
  } catch { if (!ctx || audioCtx === ctx) void setAudio(false); }
}
function playAudio(view) {
  // While suspended, drop packets instead of queueing old sound.
  if (!audioOn || audioCtx?.state !== 'running' || audioDec?.state !== 'configured') return;
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const ptsMs = dv.getUint32(5, true);
  try {
    audioDec.decode(new EncodedAudioChunk({ type: 'key', timestamp: ptsMs * 1000, data: view.subarray(9) }));
  } catch {}
}
let overlay, reused, previewPacket, previewImage;
function attach(ws,id) {
  generation=id; socket=ws; ws.binaryType='arraybuffer';
  ws.onopen = () => reply(id,1);
  ws.onmessage = ({data}) => {
    if (ws !== socket) return;
    if (typeof data === 'string') return reply(id,2,0,data);
    const view = new Uint8Array(data);
    if (view.length > 9 && view[0] === 3) { playAudio(view); return; }
    reused = data === previewPacket ? previewImage : null;
    const len = load(view);
    wasm.peek_packet(handle,id,performance.now(),scratch,len);
    if (reused) reused.then(bm=>bm.close(),()=>{});
    reused = previewPacket = previewImage = null;
  };
  ws.onclose = e => reply(id,3,e.code);
}
const browser = {
  peek_selection(p,cap) {
    const name = stage.dataset.machineId;
    if (name === undefined) return 0;
    const data = enc.encode(name);
    if (!data.length || data.length > cap) return cap+1;
    bytes(p,data.length).set(data);
    return data.length;
  },
  peek_open(id,p,n) {
    window.peekEarly?.cancel();
    generation = id;
    try { attach(new WebSocket(text(p,n)),id); } catch { later(id,3,1006); }
  },
  peek_replay(id) {
    const {socket:ws,queue,preview,packet,image} = window.peekEarly.take();
    overlay=preview; previewPacket=packet; previewImage=image;
    attach(ws,id);
    queueMicrotask(() => { for (const e of queue) ws['on'+e.type]?.(e); });
  },
  peek_hide() { overlay?.remove(); overlay = null; },
  peek_close(id) {
    if (id !== generation || !socket) return;
    socket.onmessage = socket.onclose = socket.onopen = null;
    socket.close(); socket = null;
  },
  peek_write(p,n) { if (socket?.readyState === 1) socket.send(text(p,n)); },
  peek_binary(p,n) { if (socket?.readyState === 1) socket.send(bytes(p,n)); },
  peek_schedule(id,at) { timer(id,at,() => reply(id,8)); },
  peek_animate(id) { requestAnimationFrame(() => reply(id,9)); },
  peek_timer(id,at) { timer(id,at,() => input(5)); },
  peek_motion(id) { requestAnimationFrame(() => input(6,0,null,0,0,0,0,id)); },
  async peek_probe(id) {
    try {
      const cfg = {codec:avc,codedWidth:320,codedHeight:240,optimizeForLatency:true};
      reply(id,4,+(await VideoDecoder.isConfigSupported(cfg)).supported);
    } catch { later(id,4,0); }
  },
  peek_first(elapsed) { performance.mark('peek-first'); unblock(); notify('first',{x:Number(elapsed)}); },
  peek_message(p,n,q,m) {
    const t=text(p,n), data=text(q,m);
    if (t==='renew') { if (plugin && parent!==window) parent.postMessage({t:'renew-ticket'},'*'); return; }
    if (t==='modifiers') {
      const {latched,locked}=JSON.parse(data);
      for (const key of document.querySelectorAll('[data-mod]')) {
        const code=key.dataset.code;
        key.classList.toggle('locked',locked.includes(code));
        key.setAttribute('aria-pressed',String(locked.includes(code)||latched.includes(code)));
      }
      return;
    }
    if (t==='frames') { notify(t,{value:data}); return; }
    let value;
    try { value=JSON.parse(data); } catch { return; }
    if (t==='phase' && value.value!=='live') unblock();
    notify(t,t==='phase'?value:t==='scale'?{x:value}:{data:value});
  },
  peek_status(p,n,on) { stage.dataset.status = text(p,n).slice(1); wanted = !!on; void wakeLock(); },
  peek_strip() { history.replaceState(null,'',location.pathname+location.search); },
  peek_read(p,n,q,cap) {
    try {
      const key=text(p,n);
      if (key.startsWith('peek-pcache:')) cacheKey=key;
      const value = enc.encode(localStorage.getItem(key) ?? '');
      if (value.length <= cap) bytes(q,value.length).set(value);
      return value.length;
    } catch { return 0; }
  },
  peek_store(p,n,q,m) {
    try { if (m) localStorage.setItem(text(p,n),text(q,m)); else localStorage.removeItem(text(p,n)); } catch {}
  },
  peek_since_reload() {
    try { return Date.now()-Number(sessionStorage.getItem('peek-reloaded')); } catch { return 0; }
  },
  peek_reload() {
    try { sessionStorage.setItem('peek-reloaded',Date.now()); location.reload(); } catch {}
  },
  peek_layout(x,y,w,h) {
    Object.assign(canvas.style,{width:w+'px',height:h+'px',transform:'translate('+x+'px,'+y+'px)'});
    place(x,y,w,h);
  },
  peek_codecs(on) { codecs(canvas,!!on); },
  peek_mark(x,y,w,h,codec) { mark(x,y,w,h,codec); },
  peek_point(x,y,on) {
    pointer.style.visibility = on ? 'visible' : 'hidden';
    if (on) pointer.style.transform = 'translate('+x+'px,'+y+'px)';
  },
  peek_cursor(p,n) { canvas.style.cursor = text(p,n); },
  peek_vibrate() { navigator.vibrate?.(20); },
  peek_lock() { try { canvas.requestPointerLock()?.catch(()=>{}); } catch {} },
  async peek_clip(p,n) {
    const s = text(p,n);
    try { await navigator.clipboard.writeText(s); }
    catch {
      if (matchMedia('(pointer:coarse)').matches) return;
      const field = document.createElement('textarea'), active = document.activeElement;
      field.value = s; document.body.append(field); field.select();
      try { document.execCommand('copy'); } catch {}
      field.remove(); active?.focus({preventScroll:true});
    }
  },
  async peek_image(p,n) {
    try { await navigator.clipboard.write([new ClipboardItem({'image/png':new Blob([bytes(p,n)],{type:'image/png'})})]); } catch {}
  },
  async peek_fetch(id,p,n) {
    try {
      const r = await fetch(text(p,n),{credentials:'omit',cache:'no-store',redirect:'error'});
      if (r.ok) reply(id,16,0,new Uint8Array(await r.arrayBuffer()));
    } catch {}
  },
  async peek_paste(id) {
    let png = pasted;
    try {
      if (png.type !== 'image/png') {
        const bm = await createImageBitmap(png), c = new OffscreenCanvas(bm.width,bm.height);
        c.getContext('2d').drawImage(bm,0,0); bm.close();
        png = await c.convertToBlob({type:'image/png'});
      }
      const data = new Uint8Array(await png.arrayBuffer());
      input(11,0,data,0,0,0,0,id);
    } catch { queueMicrotask(() => input(11,0,null,0,0,0,0,id)); }
  },
};

let frame, atlas, video, pasted, worker;
const frames = new Map(), pool = [], videos = new Set();
function discard(f) {
  for (const image of f.images) image?.close();
  f.recalls?.close(); f.recalls = null;
  f.images.length = f.gets.length = f.puts.length = 0;
  frames.delete(f.seq);
}
function closeVideo(v,e) {
  videos.delete(v);
  if (v.decoder.state !== 'closed') v.decoder.close();
  for (const pending of v.waiting.splice(0)) pending.reject(e);
}
function stopVideo() {
  for (const v of videos) closeVideo(v);
  video = null;
}
function decode(promise,moving) {
  const f = frame, i = f.images.length;
  f.images.push(null); f.left++;
  promise.then(image => {
    if (frames.get(f.seq) !== f) { image.close(); return; }
    f.images[i] = image;
    if (!--f.left) reply(f.id,5,f.seq);
  }, e => { if (frames.get(f.seq) === f) reply(f.id,7,+moving,detail(e)); });
}
const paint = {
  peek_begin(seq,w,h) {
    frame = pool.pop() ?? {images:[],gets:[],puts:[],blits:[]};
    frame.seq=seq; frame.w=w; frame.h=h; frame.id=generation; frame.left=frame.blit=0;
    frames.set(seq,frame);
  },
  peek_bitmap(p,n,webp) {
    decode(reused ?? createImageBitmap(new Blob([bytes(p,n)],{type:webp?'image/webp':'image/jpeg'})),false);
    reused = null;
  },
  peek_video(p,n,reset,h264,w,h,key,timestamp) {
    if (reset) {
      // Frames of the old stream may still be decoding: let them finish.
      const old = video, id = generation, v = video = {waiting:[]};
      if (old) old.decoder.flush().then(() => closeVideo(old),e => closeVideo(old,e));
      v.decoder = new VideoDecoder({
        output(vf) {
          const job = v.waiting.shift();
          // Canvas accepts VideoFrame directly. discard() closes it after
          // paint, including cancellation and stale generations.
          if (job) job.resolve(vf);
          else vf.close();
        },
        error(e) { if (videos.has(v)) reply(id,7,1,detail(e)); },
      });
      videos.add(v);
      v.decoder.configure({codec:h264?avc:'vp8',codedWidth:w,codedHeight:h,optimizeForLatency:true});
    }
    const {decoder,waiting} = video;
    decode(new Promise((resolve,reject) => {
      waiting.push({resolve,reject});
      decoder.decode(new EncodedVideoChunk({type:key?'key':'delta',timestamp:timestamp>>>0,data:bytes(p,n)}));
    }),true);
  },
  peek_ready() { if (!frame.left) later(frame.id,5,frame.seq); },
  peek_surface(seq) {
    frame = frames.get(seq);
    if (canvas.width !== frame.w) canvas.width = frame.w;
    if (canvas.height !== frame.h) canvas.height = frame.h;
  },
  peek_copy(x,y,w,h,sx,sy) {
    // Canvas2D self-draw takes a snapshot before writing, even for overlap.
    ctx.drawImage(canvas,sx,sy,w,h,x,y,w,h);
  },
  peek_reset() { if (atlas) atlas.canvas.width = 0; atlas = null; },
  peek_tile(put,x,y,w,h,sx,sy) {
    if (!atlas && put) {
      const c = new OffscreenCanvas(2048,2048), id = generation;
      atlas = c.getContext('2d');
      c.oncontextlost = () => { if (atlas?.canvas === c) reply(id,7,2); };
    }
    if (atlas.isContextLost?.()) throw Error('atlas');
    if (put) atlas.drawImage(canvas,x,y,w,h,sx,sy,w,h);
    else ctx.drawImage(atlas.canvas,sx,sy,w,h,x,y,w,h);
  },
  peek_draw(x,y,w,h,i) { ctx.drawImage(frame.images[i],x,y,w,h); },
  peek_fill(x,y,w,h,c) {
    ctx.fillStyle = 'rgb('+(c&255)+','+((c>>>8)&255)+','+((c>>>16)&255)+')';
    ctx.fillRect(x,y,w,h);
  },
  peek_pixels(x,y,w,h,p,n) {
    // Frame storage is pooled. Reuse each wrapper while its backing slice
    // stays put. memory.grow detaches the old views.
    const i = frame.blit++, memory = wasm.memory.buffer;
    let image = frame.blits[i];
    if (!image || image.data.buffer !== memory || image.data.byteOffset !== p ||
        image.width !== w || image.height !== h) {
      image = frame.blits[i] = new ImageData(new Uint8ClampedArray(memory,p,n*4),w,h);
    }
    ctx.putImageData(image,x,y);
  },
  peek_done() {
    if (ctx.isContextLost?.()) throw Error('canvas');
    const f = frame;
    if (f.blits.length > f.blit) f.blits.length = f.blit;
    queueMicrotask(() => {
      if (frames.get(f.seq) !== f) return;
      reply(f.id,6,f.seq);
      discard(f); pool.push(f);
    });
  },
  peek_forget() {
    stopVideo(); paint.peek_reset();
    for (const f of frames.values()) discard(f);
    frame = null; pool.length = 0;
  },
};

const snapshots = new Map();
const files = {
  async peek_clear(p,n,q,m) {
    await wipe(text(p,n),text(q,m));
  },
  peek_tiles(id,p,n,q,m) {
    try {
      const w = worker = new Worker(new URL('tiles.js',import.meta.url));
      w.onerror = () => { if (worker === w) reply(id,14); };
      w.onmessage = ({data:{kind,n,data,bitmap}}) => {
        if (worker !== w) { bitmap?.close(); return; }
        if (bitmap) frames.get(n).recalls = bitmap;
        reply(id,kind,n,data);
      };
      w.postMessage({op:'open',machine:text(p,n),epoch:text(q,m)});
    } catch { later(id,14); }
  },
  peek_stop_tiles() {
    const closing = worker;
    if (closing) {
      closing.postMessage({op:'close'});
      setTimeout(()=>closing.terminate(),3000);
      worker = null;
    }
    for (const s of snapshots.values()) s.bitmap.close();
    snapshots.clear();
  },
  peek_file(put,slot,hash,x,y,w,h) { (put?frame.puts:frame.gets).push({slot,hash,x,y,w,h}); },
  peek_recall(seq) {
    const {w,h,gets} = frames.get(seq);
    worker.postMessage({op:'recall',seq,w,h,ops:gets});
  },
  peek_recalled(x,y,w,h) { ctx.drawImage(frame.recalls,x,y,w,h,x,y,w,h); },
  peek_snapshot(seq) {
    const w = worker, id = generation, ops = frames.get(seq).puts.slice();
    createImageBitmap(canvas).then(bitmap => {
      if (w !== worker || id !== generation) { bitmap.close(); return; }
      snapshots.set(seq,{op:'save',bitmap,ops});
      reply(id,11,seq);
    }, () => reply(id,14));
  },
  peek_save(seq) {
    const msg = snapshots.get(seq);
    worker.postMessage(msg,[msg.bitmap]); snapshots.delete(seq);
  },
};
function mods(e) {
  return +e.ctrlKey | e.altKey<<1 | e.shiftKey<<2 | e.metaKey<<3 | e.repeat<<4 |
    e.getModifierState?.('AltGraph')<<5 | e.isComposing<<6 | !!document.fullscreenElement<<7;
}
function listen() {
  const layout = () => input(1,0,null,0,stage.clientWidth,stage.clientHeight);
  new ResizeObserver(layout).observe(stage);
  addEventListener('resize',layout);
  const visibility = () => { if (!session) input(2,+!document.hidden | document.hasFocus()<<1); };
  for (const name of ['focus','blur']) addEventListener(name,visibility);
  document.addEventListener('visibilitychange',visibility);

  addEventListener('pagehide',() => reply(generation,17));
  addEventListener('pageshow',e => { if (e.persisted) location.reload(); });
  canvas.addEventListener('contextlost',() => reply(generation,7));
  canvas.addEventListener('blur',() => input(3));
  for (const type of ['keydown','keyup']) canvas.addEventListener(type,e => {
    if (input(type === 'keydown'?7:8,mods(e),e.code)) e.preventDefault();
  });
  canvas.addEventListener('compositionend',e => input(9,0,e.data));
  canvas.addEventListener('paste',e => {
    pasted = Array.from(e.clipboardData?.files ?? []).find(f => f.type.startsWith('image/'));
    if (input(10,+!!pasted,e.clipboardData?.getData('text/plain'))) e.preventDefault();
    pasted = null;
  });
  for (const type of ['contextmenu','mousedown','mouseup','auxclick','dragstart'])
    stage.addEventListener(type,e => e.preventDefault());
  const captured = new Set();
  for (const [type,kind] of Object.entries({pointerdown:20,pointermove:21,pointerup:22,pointercancel:23,lostpointercapture:23})) {
    stage.addEventListener(type,e => {
      if (type === 'lostpointercapture' && !captured.has(e.pointerId)) return;
      if (e.pointerType !== 'touch' && e.target !== canvas && !captured.has(e.pointerId)) return;
      if (kind === 20) {
        canvas.focus({preventScroll:true});
        try { stage.setPointerCapture(e.pointerId); captured.add(e.pointerId); } catch {}
      }
      if (kind >= 22) captured.delete(e.pointerId);
      const locked = document.pointerLockElement === canvas;
      const flags = mods(e) | (e.pointerType === 'touch')<<8 | locked<<9 | e.isPrimary<<10;
      if (input(kind,flags,null,e.pointerId,locked?e.movementX:e.clientX,locked?e.movementY:e.clientY,e.buttons)) e.preventDefault();
    });
  }
  stage.addEventListener('wheel',e => {
    if (input(24,mods(e),null,0,e.deltaX,e.deltaY,e.deltaMode)) e.preventDefault();
  },{passive:false});
  document.addEventListener('pointerlockchange',() => input(3));
  stage.addEventListener('peek-lock',() => input(12));
  stage.addEventListener('peek-monitor',e => reply(generation,19,e.detail));
}
async function start() {
  const env = {...browser,...paint,...files};
  for (const [key,fn] of Object.entries({...paint,...files})) {
    env[key] = (...args) => {
      try { return fn(...args); }
      catch(e) { later(generation,7,key === 'peek_video'?1:key === 'peek_tile'?2:key in files?3:0,detail(e)); }
    };
  }
  const src = document.querySelector('link[data-desktop]')?.href ?? new URL('desktop.wasm',import.meta.url);
  wasm = (await WebAssembly.instantiateStreaming(fetch(src),{env})).instance.exports;
  wasm.__wasm_call_ctors?.();
  listen();
}
const loaded = start();
function open(selection,hash,active) {
  const origin = enc.encode(location.origin), fragment = enc.encode(hash), spec = enc.encode(selection?JSON.stringify(selection):'');
  const candidate = enc.encode(window.peekEarly?.wire ?? "");
  const data = new Uint8Array(origin.length+fragment.length+candidate.length+spec.length);
  data.set(origin); data.set(fragment,origin.length); data.set(candidate,origin.length+fragment.length); data.set(spec,origin.length+fragment.length+candidate.length); load(data);
  const flags = +(typeof OffscreenCanvas === 'function') | (typeof VideoDecoder === 'function')<<1 |
    !!(isSecureContext && navigator.clipboard?.write && globalThis.ClipboardItem)<<2 |
    !!(!plugin && isSecureContext && crypto.subtle && globalThis.createImageBitmap && navigator.storage?.getDirectory && globalThis.Worker && globalThis.OffscreenCanvas)<<3 |
    !!(active && !document.hidden)<<4 | document.hasFocus()<<5 | /Mac|iPhone|iPad/.test(navigator.platform)<<6 |
    /Win/.test(navigator.platform)<<7;
  handle = wasm.peek_start(scratch,origin.length,scratch+origin.length,fragment.length,
    scratch+origin.length+fragment.length,candidate.length,scratch+data.length-spec.length,spec.length,generation,window.peekEarly?.start ?? 0,flags,
    stage.clientWidth,stage.clientHeight,devicePixelRatio,performance.now());
  window.peekEarly?.cancel();
  if (handle) canvas.focus({preventScroll:true});
}
export function stop(id) {
  if (id !== session) return;
  void setAudio(false);
  session = undefined;
  if (handle) wasm.peek_stop(handle);
  handle = 0n;
  generation++;
  canvas.width=16; canvas.height=9;
  pointer.style.visibility='hidden';
  pending=[];
}
export function stream(id,cmd) {
  if (session !== id || !handle) return;
  if (cmd && cmd.t === 'volume') return setVolume(cmd.v);
  if (cmd && cmd.t === 'audio') void setAudio(!!cmd.on);
  const n = load(JSON.stringify(cmd));
  wasm.peek_command(handle,performance.now(),scratch,n);
}
export function scrollStrip(dy) { input(13,0,null,0,0,dy); }
export function touch(direct) { input(4,+direct); }
export function connect(send,id,host,token,cfg,active) {
  deliver=send;
  session=id;
  if (!handle) open(plugin?pluginLogin():{host,token,cfg},'',active);
  stream(id,{t:'configure',cfg});
  for (const event of pending) deliver({...event,id});
  pending=[];
}
function pluginLogin() {
  return {plugin:location.pathname.split('/')[2],token:new URLSearchParams(originalHash.slice(1)).get('ticket')||''};
}
export const ready = loaded.then(() => {
  if (!direct) return;
  if (plugin) {
    const login=pluginLogin();
    if (!login.plugin || !login.token) return;
    history.replaceState(null,'',location.pathname+location.search);
    open(login,'',true);
  }
  else if (!originalHash.startsWith('#code=')) open(null,originalHash,true);
  if (stage.hasAttribute('data-machine-id')) return;
  // Leave bandwidth and compilation to the first picture. A machine
  // waiting on a socket still gets controls after a short timeout.
  const mount=()=>import(new URL('app.js',import.meta.url)).then(m=>
    m.mount({connect,stop,stream,touch,wipe,storageLost,scrollStrip},plugin?'':originalHash,wasm.bw_call?wasm:null));
  if (!handle) return mount();
  const deadline=setTimeout(unblock,350);
  painted.then(()=>{ clearTimeout(deadline); setTimeout(mount,0); });
});
