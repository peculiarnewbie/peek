// Inlined only by --compare. A socket can only be handed over by Blood's
// Replay effect. The queued browser events keep their original ArrayBuffers.
(() => {
  const enc = new TextEncoder(), dec = new TextDecoder(), queue = [];
  const preview = document.createElement('canvas');
  preview.id = 'early';
  preview.style.cssText = 'width:100%;height:100%;object-fit:contain;pointer-events:none';
  const listeners = new AbortController();
  let h, ex, socket, timer, packet, image, start = performance.now();
  const bytes = (p,n) => new Uint8Array(ex.memory.buffer,p,n);
  function event(kind,data = new Uint8Array()) {
    if (listeners.signal.aborted) return;
    const p = data.length ? ex.blood_alloc(data.length,16) : 0;
    if (data.length) bytes(p,data.length).set(data);
    ex.peek_early(h,performance.now(),kind,p,data.length);
    if (p) ex.blood_free(p,data.length);
  }
  function stop() { clearTimeout(timer); listeners.abort(); }
  function cancel() {
    stop(); preview.remove(); queue.length = 0;
    if (socket) { socket.onopen = socket.onmessage = socket.onclose = null; socket.close(); }
    image?.then(bm=>bm.close(),()=>{});
    delete window.peekEarly;
  }
  const env = {
    peek_early_read(p,n,q,cap) {
      try {
        const data=enc.encode(localStorage.getItem(dec.decode(bytes(p,n))) ?? '');
        if (data.length<=cap) bytes(q,data.length).set(data);
        return data.length;
      } catch { return 0; }
    },
    peek_dial(p,n) {
      const wire = dec.decode(bytes(p,n));
      try { socket = new WebSocket(wire); } catch { return; }
      socket.binaryType = 'arraybuffer';
      socket.onopen = e => {queue.push(e);event(1);};
      socket.onclose = e => {queue.push(e);event(6);};
      socket.onmessage = e => {
        queue.push(e);
        if (typeof e.data==='string') event(2,enc.encode(e.data));
        else if (!packet) { packet=e.data; event(3,new Uint8Array(packet)); }
      };
      window.peekEarly = {wire,start,cancel,take() {
        stop();
        delete window.peekEarly;
        return {socket,queue,preview,packet,image};
      }};
    },
    peek_timeout(at) { timer=setTimeout(()=>event(7),Math.ceil(Number(at)-performance.now())); },
    peek_preview(p,n,w,h) {
      preview.width = w; preview.height = h;
      image = createImageBitmap(new Blob([new Uint8Array(packet,p,n)],{type:'image/jpeg'}));
      image.then(bm => {
        if (listeners.signal.aborted) return;
        preview.getContext('2d',{alpha:false}).drawImage(bm,0,0,w,h);
        event(4);
      },()=>preview.remove());
    },
    peek_show(on) { if (on) document.querySelector('#stage').append(preview); else preview.remove(); },
    peek_pause(p,n) { if (socket.readyState===1) socket.send(dec.decode(bytes(p,n))); },
    peek_cancel:cancel,
  };
  const mod = new WebAssembly.Module(Uint8Array.fromBase64('BOOT_BYTES'));
  ex = new WebAssembly.Instance(mod,{env}).exports;
  ex.__wasm_call_ctors?.();
  const origin=enc.encode(location.origin), hash=enc.encode(location.hash);
  const p=ex.blood_alloc(origin.length+hash.length,16);
  bytes(p,origin.length).set(origin); bytes(p+origin.length,hash.length).set(hash);
  const flags = +(typeof OffscreenCanvas==='function') | (typeof VideoDecoder==='function')<<1 |
    !!(isSecureContext && navigator.clipboard?.write && globalThis.ClipboardItem)<<2 |
    !!(isSecureContext && crypto.subtle && globalThis.createImageBitmap && navigator.storage?.getDirectory && globalThis.Worker && globalThis.OffscreenCanvas)<<3 |
    !document.hidden<<4 | document.hasFocus()<<5 | (window===top && !document.querySelector('#stage').hasAttribute('data-machine-id'))<<9;
  h=ex.peek_boot(p,origin.length,p+origin.length,hash.length,flags,innerWidth,innerHeight,devicePixelRatio,start);
  if (!socket) { stop(); return; }
  const options={signal:listeners.signal};
  addEventListener('hashchange',()=>event(8),options);
  addEventListener('pagehide',()=>event(8),options);
  addEventListener('blur',()=>event(5),options);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)event(5);},options);
})();
