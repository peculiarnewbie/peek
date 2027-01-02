// Exercise control paths which require browser APIs. Only synthetic test
// strings are used for the QR round-trip.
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
      await click('.s-tab:nth-child(1)');
      await click('[data-action="advanced"]');
      const slide=(key:string,value:number,event:string)=>js(`(()=>{
        const range=document.querySelector('[data-setting="${key}"] input[type=range]');
        range.value='${value}';range.dispatchEvent(new Event('${event}',{bubbles:true}));
      })()`);
      const shows=(key:string,text:string)=>p.until(`document.querySelector('[data-setting="${key}"] .slide .val')?.textContent===${JSON.stringify(text)}`,2500);
      await shows('bw','Auto');
      await slide('bw',3500,'input');
      await shows('bw','3.5 Mbps');
      assert(!t.inputs.some(m=>m.t==='cfg' && m.bw),'a held slider must not reach the host');
      await slide('bw',3500,'change');
      await until('bandwidth cap',()=>t.inputs.some(m=>m.t==='cfg' && m.bw===3500));
      await slide('quality',52,'change');
      await until('numeric quality',()=>t.inputs.some(m=>m.t==='cfg' && m.q==='52' && m.bw===3500));
      await shows('quality','52');
      console.log('sliders show their value while held and reach the host once let go');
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
  } finally {await browser.stop();}
} finally {await t.stop();}
