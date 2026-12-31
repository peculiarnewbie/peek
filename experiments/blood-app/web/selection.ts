// The selection comes from the Kit mount, never the address bar. Intercept
// construction so no network request can leave this test's loopback origin.
import assert from 'node:assert/strict';
import {chromium} from '../../blood-web/browser';
import {setup} from './rig';

const t = await setup(false,true);
try {
  const b = await chromium(['--disable-gpu','--ignore-certificate-errors']);
  try {
    for (const id of ['selected','missing']) {
      const p = await b.page();
      const gate = Promise.withResolvers<void>();
      t.holdDesktop(gate.promise);
      try {
        await p.call('Page.addScriptToEvaluateOnNewDocument',{source:`
          window.WebSocket = class {
            constructor(address) {
              const url=new URL(address);
              window.correct = url.origin==='wss://box.test:8443' && url.pathname==='/ws' &&
                url.searchParams.get('token')==='selected-only';
            }
            close() {}
          };
        `});
        await p.go(t.base+'/index.html#unrelated');
        await p.until('!!document.querySelector("#stage")');
        await p.evaluate(`(()=>{
          localStorage.setItem("peek-token","local-only");
          localStorage.setItem("peek-machines",JSON.stringify([
            {id:"other",host:"other.test",token:"other-only"},
            {id:"selected",host:"box.test:8443",token:"selected-only"}
          ]));
          document.querySelector("#stage").dataset.machineId=${JSON.stringify(id)};
        })()`);
        gate.resolve();
        await p.until('!!document.querySelector("#stage").dataset.status');
        assert(await p.evaluate("!location.hash && localStorage.getItem('peek-token')==='local-only'"));
        assert(await p.evaluate(id==='selected'?'window.correct===true':'window.correct===undefined'));
      } finally {gate.resolve(); await p.close();}
    }
    assert.equal(t.counts.opens,0);
    console.log('hosted selection and missing id passed');
  } finally {await b.stop();}
} finally {await t.stop();}
