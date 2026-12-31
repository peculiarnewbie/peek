// Hold the live wasm behind a gate to prove preview, Replay and single
// decode. The tiny socket fixture uses a browser-encoded solid JPEG.
import assert from 'node:assert/strict';
import {chromium} from '../../blood-web/browser';
import {until} from '../../blood-host/tests/rig';
import {setup} from './rig';
const t=await setup();
try {
  const b=await chromium(['--disable-gpu']);
  try {
    const p=await b.page();
    const gate=Promise.withResolvers<void>();
    t.replay(); t.holdDesktop(gate.promise);
    try {
      const jpeg = Buffer.from(await p.evaluate(`(()=>{
        const c=document.createElement('canvas'); c.width=c.height=64;
        const ctx=c.getContext('2d'); ctx.fillStyle='#ee0022'; ctx.fillRect(0,0,64,64);
        return c.toDataURL('image/jpeg').split(',')[1];
      })()`),'base64');
      const packet = Buffer.alloc(29+jpeg.length);
      packet[0]=packet[1]=packet[9]=1; packet[16]=4;
      packet[5]=packet[7]=packet[21]=packet[23]=64;
      packet.writeUInt32LE(jpeg.length,25); jpeg.copy(packet,29);
      await p.call('Page.addScriptToEvaluateOnNewDocument',{source:`
        const real=createImageBitmap; window.decodes=0;
        window.createImageBitmap=(...a)=>{decodes++; return real(...a)};
      `});
      await p.go(t.url('preview'));
      await until('early socket',()=>t.counts.opens===1,3000);
      t.send(JSON.stringify({t:'hello',mon:0,monitors:[{w:64,h:64}],viewOnly:false}));
      t.send(packet);
      const red = (id:string) => `document.querySelector('#${id}')?.getContext('2d').getImageData(12,12,1,1).data[0]>220`;
      await p.until(red('early'),3000);
      assert.equal(t.counts.acks,0);
      gate.resolve();
      await until('live ACK',()=>t.counts.acks===1,3000);
      await p.until(red('screen'));
      assert.equal(t.counts.opens,1);
      assert.equal(await p.evaluate('window.decodes'),1);
      assert(await p.evaluate('!document.querySelector("#early") && !window.peekEarly'));
      console.log('preview painted, one socket, one bitmap, one live ACK');
    } finally { gate.resolve(); await p.close(); }
  } finally { await b.stop(); }
} finally { await t.stop(); }
