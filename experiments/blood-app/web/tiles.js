// OPFS synchronous handles are available only on a dedicated worker.
let wasm, h, scratch, pixels, index, context, tile, flush, failed;
const bytes = (p,n) => new Uint8Array(wasm.memory.buffer,p,n);
const check = ok => { if (!ok) throw Error('tile I/O'); };
const files = {
  peek_inventory(p,n) {
    const data = bytes(p,n).slice();
    postMessage({kind:10,data},[data.buffer]);
  },
  peek_write_tile(slot,p,n) { return pixels.write(bytes(p,n),{at:slot*n}) === n; },
  peek_read_tile(slot,p,n) { return pixels.read(bytes(p,n),{at:slot*n}) === n; },
  peek_tile_pixels(p,n) {
    const rgba = new Uint8ClampedArray(wasm.memory.buffer,p,n);
    context.putImageData(new ImageData(rgba,64,64),tile.x,tile.y,0,0,tile.w,tile.h);
  },
  peek_commit(p,n) {
    pixels.flush();
    check(index.write(bytes(p,n),{at:0}) === n);
    index.truncate(n); index.flush();
    postMessage({kind:13});
    return true;
  },
};
function stop() {
  failed = true;
  clearTimeout(flush);
  for (const file of [index,pixels]) try { file?.close(); } catch {}
  self.close();
}
function fail(corrupt) { postMessage({kind:14,n:+corrupt}); stop(); }
async function open({machine,epoch}) {
  const module = WebAssembly.instantiateStreaming(fetch('tiles.wasm'),{env:files});
  const {quota,usage} = await navigator.storage.estimate();
  const root = await navigator.storage.getDirectory();
  const parent = await root.getDirectoryHandle(machine,{create:true});
  const dir = await parent.getDirectoryHandle(epoch,{create:true});
  const file = async name => (await dir.getFileHandle(name,{create:true})).createSyncAccessHandle();
  pixels = await file('pixels'); index = await file('index');
  wasm = (await module).instance.exports;
  wasm.__wasm_call_ctors?.();
  const n = index.getSize();
  if (n > 114700) return fail(true);
  scratch = wasm.blood_alloc(Math.max(16384,n),16);
  check(scratch && index.read(bytes(scratch,n),{at:0}) === n);
  h = wasm.peek_restore(scratch,n,BigInt(Math.max(0,Math.floor(quota-usage))),BigInt(pixels.getSize()));
  if (h === 0n || h === 1n) fail(h === 0n);
}
function commit() {
  flush = null;
  try { check(wasm.peek_commit_tiles(h)); } catch { fail(true); }
}
function save({ops,bitmap}) {
  const c = new OffscreenCanvas(bitmap.width,bitmap.height);
  const ctx = c.getContext('2d',{alpha:false,willReadFrequently:true});
  ctx.drawImage(bitmap,0,0); bitmap.close();
  let due;
  for (const t of ops) {
    const data = ctx.getImageData(t.x,t.y,t.w,t.h).data;
    bytes(scratch,data.length).set(data);
    due = wasm.peek_save_tile(h,t.slot,t.hash,t.w,t.h,scratch,data.length,performance.now());
    check(due);
  }
  check(!ctx.isContextLost?.());
  c.width = 0;
  flush ??= setTimeout(commit,Math.ceil(due-performance.now()));
  postMessage({kind:12});
}
function recall({ops,w,h:height,seq}) {
  const c = new OffscreenCanvas(w,height);
  context = c.getContext('2d',{willReadFrequently:true});
  for (tile of ops) check(wasm.peek_recall_tile(h,tile.slot));
  check(!context.isContextLost?.());
  const bitmap = c.transferToImageBitmap();
  postMessage({kind:15,n:seq,bitmap},[bitmap]);
  context = null;
}
let fifo = Promise.resolve();
onmessage = ({data}) => {
  fifo = fifo.then(async () => {
    if (failed) return;
    switch (data.op) {
      case 'open': await open(data); break;
      case 'recall': recall(data); break;
      case 'save': save(data); break;
      case 'close': if (flush) commit(); stop(); break;
    }
  }).catch(() => fail(data.op !== 'open'));
};
