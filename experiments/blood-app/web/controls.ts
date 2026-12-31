// Exercise control paths which require browser APIs. Only synthetic test
// strings are used for the QR round-trip and the embedded page ticket.
import assert from 'node:assert/strict';
import {chromium} from '../../blood-web/browser';
import {setup} from './rig';
import {until} from '../../blood-host/tests/rig';
const t=await setup(false,true);
try {
  const browser=await chromium(['--disable-gpu','--ignore-certificate-errors']);
  try {
    const p=await browser.page();
    try {
      const js=p.evaluate;
      const click=async (selector:string)=>{
        const el='document.querySelector('+JSON.stringify(selector)+')';
        await p.until('!!'+el,4000); await js(el+'.click()');
      };
      await p.go(t.url('index'));
      await p.until('!!document.querySelector("#dot.on")');
      await click('#bar [data-action=settings]');
      await click('.s-tab:last-child');
      await p.until('!!document.querySelector("[data-action=pair]")');
      const code='1234-ABCD-5678',host='desk.home.ts.net',own='https://'+host+'/#code='+code;
      t.send(JSON.stringify({t:'paircode',expires:60,code,host,own}));
      await p.until('!!document.querySelector("[data-qr] svg path")',3500);
      const bitmap=await js(`(()=>{
        const c=document.createElement('canvas'); c.width=c.height=730;
        const ctx=c.getContext('2d'); ctx.fillStyle='white';ctx.fillRect(0,0,730,730);
        ctx.scale(10,10);ctx.translate(4,4);ctx.fillStyle='black';
        ctx.fill(new Path2D(document.querySelector('[data-qr] path').getAttribute('d')));
        return c.toDataURL().split(',')[1];
      })()`);
      const scan=Bun.spawnSync(['zbarimg','--quiet','--raw','-'],{stdin:Buffer.from(bitmap,'base64')});
      assert(scan.success && scan.stdout.toString().trim()===own);
      console.log('pairing URL round-trip with zbar');
      await click('.s-tab:nth-child(2)');
      await click('[data-action="add-keyMap"]');
      await p.key('a','KeyA',65);
      await p.until('!!document.querySelector("[data-setting=keyMap] .keysel")',2500);
      await js(`(()=>{
        const target=document.querySelectorAll('[data-setting=keyMap] .keysel')[1];
        target.value='KeyB';target.dispatchEvent(new Event('change',{bubbles:true}));
      })()`);
      await click('#s-head button');
      await p.click(320,275);
      await p.key('a','KeyA',65);
      await until('remapped key',()=>t.inputs.filter(m=>m.t==='k' && m.c==='KeyB').length>=2);
      console.log('capture, edit and apply a remap');
      await js(`(()=>{
        const other=window.open('about:blank','settings');
        const settings=JSON.parse(other.localStorage.getItem('peek-settings'));
        settings.all.fps=30;
        other.localStorage.setItem('peek-settings',JSON.stringify(settings));
        other.close();
      })()`);
      await until('live settings across tabs',()=>t.inputs.some(m=>m.t==='cfg' && m.fps===30));
      console.log('settings from another tab reached the live socket');
    } finally { await p.close(); }
    const plugin=await browser.page();
    try {
      await plugin.call('Page.addScriptToEvaluateOnNewDocument',{source:`
        localStorage.setItem('peek-token','unrelated');
        const read=Storage.prototype.getItem;
        Storage.prototype.getItem=function(k) {
          if (k==='peek-token' || k==='peek-machines') window.readSecret=true;
          return read.call(this,k);
        };
        window.WebSocket=class {
          constructor(address) {
            const url=new URL(address);
            window.ticketOnly=url.origin===location.origin.replace('https','wss') &&
              url.pathname==='/api/frame/screen/ws' && !url.searchParams.has('token') &&
              url.searchParams.get('ticket')==='private';
          }
          close(){}
        };`});
      await plugin.go(t.base+'/p/screen/#ticket=private');
      await plugin.until('window.ticketOnly && !!document.querySelector("#bar")',4000);
      assert(await plugin.evaluate("!window.readSecret && localStorage['peek-token']==='unrelated'"));
      console.log('embedded screen uses only the frame ticket');
    } finally {await plugin.close();}
  } finally {await browser.stop();}
} finally {await t.stop();}
