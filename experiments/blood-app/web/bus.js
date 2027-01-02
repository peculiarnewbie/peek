// Only the broadcast commands and subscription of blood-web v4 are needed.
// Keep the private bus in this module. No DOM events carry credentials.
const enc = new TextEncoder(), dec = new TextDecoder();
let receive, run;
export function effects(fn) { run = fn; }
export function send(event) {
  const data=enc.encode(JSON.stringify(event)), payload=new Uint8Array(4+data.length);
  new DataView(payload.buffer).setUint32(0,data.length,true);
  payload.set(data,4);
  receive?.(payload);
}
export function createHost(host) {
  function stop() { receive=undefined; }
  return {stop,stopSubs:stop,exec(sub,data,gen) {
    const view=new DataView(data.buffer,data.byteOffset,data.length);
    let offset=0;
    function string() {
      const n=view.getUint32(offset,true);
      offset+=4;
      const s=dec.decode(data.subarray(offset,offset+n));
      offset+=n;
      return s;
    }
    if (sub===1 && data[0]===13) {
      offset=1;
      const key=string();
      receive=payload=>{ if (host.isCurrentGen(gen)) host.sendHost(13,key,payload); };
    } else if (sub===2) stop();
    else if (sub===20 && string()==='effect') {
      const args=JSON.parse(string());
      queueMicrotask(()=>run(...args));
    }
  }};
}
