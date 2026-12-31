// A provider page on one isolated host chooses and invokes a second one.
// No real config, input device, network peer or CLI pair command.
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {chromium} from '../../blood-web/browser';
import {rig,until} from '../../blood-host/tests/rig';
import {setup,pair} from './rig';
const rust=Bun.argv.includes('rust'), mixed=Bun.argv.includes('mixed');
const t=await setup(rust,true,true);
const port=rust?19586:19585;
let peer:Awaited<ReturnType<typeof rig>>|undefined;
try {
  assert(!Bun.spawnSync(['ss','-ltnH','sport = :'+port]).stdout.length);
  const destination=mixed?(process.env.PEEK_BUILD_ROOT||new URL('../../../',import.meta.url).pathname)+'/target/release/peek':t.host;
  peer=await rig(port,[destination,'--bind','127.0.0.1','--no-clipboard','--web',t.base]);
  t.peer(peer);
  const machines=[];
  for (const [r,name] of [[t.r,'desk'],[peer,'peer']] as const) {
    const dir=r.dir+'/optest';
    mkdirSync(dir+'/page',{recursive:true});
    const provider=readFileSync(new URL('../../blood-host/tests/provider.py',import.meta.url),'utf8')
        .replace("{'contract': 'x'}",`{'contract':'peek.test.v1','operations':{
          'echo':{'effect':'read','label':'Echo'},'upload':{'effect':'write','file':True,'label':'Upload'}}}`);
    writeFileSync(dir+'/run.py',provider+`
        elif ask['t'] == 'operation':
            if ask['name'] == 'echo': send(3,channel,{'t':'result','value':ask['args']})
            else:
                with open(ask['file']['path'],'rb') as f: send(3,channel,{'t':'result','value':f.read().decode()})
`);
    writeFileSync(dir+'/peek-plugin.json',JSON.stringify({name:'optest',version:'1.0.0',description:'Test',run:['python3','run.py']}));
    writeFileSync(dir+'/page/index.html','<!doctype html><body style="margin:0"><button style="width:100%;height:90vh">Choose</button><script src="test.js"></script>');
    writeFileSync(dir+'/page/test.js',`
      const post=data=>parent.postMessage(data,${JSON.stringify(t.base)});
      let file=false;
      document.querySelector('button').onclick=()=>post({t:'peek-pick-machine',ref:'remote:1',operation:file?'upload':'echo'});
      onmessage=e=>{
        if (e.source!==parent || e.origin!==${JSON.stringify(t.base)}) return;
        const m=e.data;
        if(m.t==='test-route') post({t:'peek-navigate',to:'route',route:'job-a',replace:false});
        if(m.t==='peek-context' && m.route==='job-a') post({t:'test-route'});
        if(m.t==='peek-capabilities' && m.features.includes('machine-operations')) post({t:'test-ready'});
        if(m.t!=='peek-machine-result')return;
        if(m.error) {post({t:'test-error'}); return}
        if(m.ref==='remote:1')post({t:'peek-invoke-machine',ref:'remote:2',args:'echoed',handle:m.value,
          ...(file?{file:new File(['uploaded'],'note.txt')}:{})});
        if(m.ref==='remote:2' && m.value===(file?'uploaded':'echoed')){post({t:'test-'+m.value});file=true}
      };
      post({t:'peek-hello'});
    `);
    const binary=r===peer?destination:t.host;
    const result=Bun.spawnSync([binary,'--port',String(r.port),'plugin',...(rust || (mixed && r===peer)?['add','--link']:['link']),dir],{env:r.env});
    assert(result.success);
    await until('plugin',async()=> (await (await fetch(r.base+'/.well-known/peek')).json()).providers?.some((p:any)=>p.name==='optest' && p.frame),7000);
    machines.push({host:name+'.localhost:'+new URL(t.base).port,name,added:Date.now(),...await pair(r,t.base)});
  }
  const b=await chromium(['--disable-gpu','--ignore-certificate-errors','--host-resolver-rules=MAP desk.localhost 127.0.0.1, MAP peer.localhost 127.0.0.1']);
  try {
    const p=await b.page();
    try {
      await p.call('Page.addScriptToEvaluateOnNewDocument',{source:`if (location.origin===${JSON.stringify(t.base)}) {
        localStorage.setItem('peek-machines',JSON.stringify(${JSON.stringify(machines)}));
        window.events=[];
        addEventListener('message',e=>{if(e.source===document.querySelector('iframe')?.contentWindow &&
          /^test-[a-z]+$/.test(e.data?.t)) events.push(e.data.t)});
      }`});
      await p.go(t.base+'/screen/desk/optest');
      await p.until("window.events?.includes('test-ready')",7500);
      assert(await p.evaluate(`document.querySelector('iframe').sandbox.value==='allow-scripts allow-same-origin allow-forms allow-downloads'`));
      await p.evaluate(`window.postMessage({t:'peek-navigate',to:'route',route:'forged',replace:false},location.origin)`);
      for (const expected of ['echoed','uploaded']) {
        const [x,y]=await p.evaluate(`(()=>{const r=document.querySelector('iframe').getBoundingClientRect(); return [r.x+r.width/2,r.y+r.height/2]})()`);
        await p.click(x,y);
        await p.until('events.includes("test-error") || !!document.querySelector(".op-choice:enabled")',6000);
        assert(!await p.evaluate("events.includes('test-error')"));
        await p.evaluate('document.querySelector(".op-choice:enabled").click()');
        await p.until('!!document.querySelector(".operation-approve")',5000);
        await p.evaluate('document.querySelector(".operation-approve").click()');
        await p.until("events.includes('test-"+expected+"')",6000);
        assert(await p.evaluate("location.pathname==='/screen/desk/optest'"));
      }
      assert(await p.evaluate("location.pathname==='/screen/desk/optest'"));
      await p.evaluate(`document.querySelector("iframe").contentWindow.postMessage({t:"test-route"},new URL(document.querySelector("iframe").src).origin)`);
      await p.until("location.pathname==='/screen/desk/optest/job-a' && events.includes('test-route')",4500);
      await p.evaluate('document.querySelector("#ppage .dfav").click()');
      await p.until("localStorage.getItem('peek-favorite')?.endsWith('/optest/job-a')");
      await p.evaluate('document.querySelector("#ppage-tabs .ptab").click()');
      await p.until("location.pathname==='/screen/desk' && !!document.querySelector('#dot.on') && !document.querySelector('iframe')",6000);
      await p.evaluate('history.back()');
      await p.until("location.pathname==='/screen/desk/optest/job-a' && !!document.querySelector('#ppage iframe')",6000);
      console.log('sandbox, identity checks, picker, echo, upload, route, favorite, Screen and Back passed');
    } catch(e) {
      console.log(await p.evaluate(`[location.pathname,window.events,!!document.querySelector("iframe"),!!document.querySelector("dialog"),document.querySelectorAll(".op-choice").length]`));
      throw e;
    } finally { await p.close(); }
  } finally { await b.stop(); }
} finally { await peer?.stop(); await t.stop(); }
