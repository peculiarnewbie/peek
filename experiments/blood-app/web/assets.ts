// Check the Blood host's actual --client asset table, without the relay.
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from '../../blood-web/browser';
import {rig,here} from '../../blood-host/tests/rig';
const r=await rig(19587,[join(here,'../peek-blood'),'--client',join(import.meta.dir,'../.out/site'),'--bind','127.0.0.1','--view-only']);
try {
  for (const name of ['','app.js','app.wasm','desktop.js','desktop.wasm','tiles.js','tiles.wasm']) {
    const url=r.base+'/'+name;
    const response=await fetch(url);
    assert.equal(response.status,200);
    if (name.endsWith('.wasm')) assert.equal(response.headers.get('content-type'),'application/wasm');
    assert.deepEqual(await response.bytes(),await Bun.file(join(import.meta.dir,'../.out/site',name||'index.html')).bytes());
    const etag=response.headers.get('etag');
    assert(etag);
    assert.equal((await fetch(url,{headers:{'If-None-Match':etag}})).status,304);
  }
  assert.equal((await fetch(r.base+'/combined.wasm')).status,404);
  console.log('asset bodies, wasm MIME, conditional requests and allowlist passed');
  const browser=await chromium(['--disable-gpu']);
  try {
    const page=await browser.page();
    try {
      await page.go(r.base+'/#'+r.token);
      await page.until('!!document.querySelector("#dot.on") && document.querySelector("#screen").width>16 && !location.hash',8000);
      console.log('direct --client first frame and controls without the relay');
    } finally { await page.close(); }
  } finally { await browser.stop(); }
} finally {await r.stop();}
