// Check the host's own responses and open a real desktop without the relay.
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from '../../blood-web/browser';
import {rig,here,root} from '../../blood-host/tests/rig';
const site=join(import.meta.dir,'../.out/site');
const shipping=join(process.env.PEEK_BUILD_ROOT||root,'client/dist');
const browser=await chromium(['--disable-gpu']);
try {
  for (const dir of ['',site,shipping]) {
    const r=await rig(19587,[join(here,'../peek-blood'),...dir?['--client',dir]:[],'--bind','127.0.0.1','--view-only']);
    try {
      const index=await (await fetch(r.base)).text();
      const prefix=dir?'/':index.match(/src="(\/assets\/[a-f0-9]{24}\/)desktop.js"/)?.[1];
      assert(prefix);
      const modules=dir===shipping?[]:['app.js','app.wasm','desktop.js','desktop.wasm','tiles.js','tiles.wasm'];
      for (const name of ['index.html','p/_sdk.js','sw.js','manifest.webmanifest','icon.svg','icon-192.png','icon-512.png',...modules]) {
        const module=modules.includes(name);
        const url=r.base+(module?prefix:'/')+(name==='index.html'?'':name);
        const expected=name==='index.html'?Buffer.from(index):await Bun.file(name==='p/_sdk.js'?join(root,'src/page_sdk.js'):join(dir||site,name)).bytes();
        for (const encoding of ['identity','gzip','br']) {
          const response=await fetch(url,{headers:{'Accept-Encoding':encoding}});
          assert.equal(response.status,200,url);
          if(name.endsWith('.wasm')) assert.equal(response.headers.get('content-type'),'application/wasm');
          assert(Buffer.from(await response.bytes()).equals(expected),url+' '+encoding);
          const etag=response.headers.get('etag');
          assert(etag);
          const cache=module&&!dir?'public, max-age=31536000, immutable':'no-cache';
          assert.equal(response.headers.get('cache-control'),cache);
          const cached=await fetch(url,{headers:{'If-None-Match':etag}});
          assert.equal(cached.status,304);
          assert.equal(cached.headers.get('cache-control'),cache);
        }
      }
      assert.equal((await fetch(r.base+prefix+'combined.wasm')).status,404);
      if(!dir) assert.equal((await fetch(r.base+'/app.js')).status,404);
      console.log(dir||'embedded','asset bodies, MIME, cache headers and allowlist passed');
      const page=await browser.page();
      try {
        await page.go(r.base+'/#'+r.token);
        await page.until('!!document.querySelector("#dot.on") && document.querySelector("#screen").width>16 && !location.hash',8000);
        console.log('first frame and controls');
        if (!dir) {
          await page.evaluate('document.querySelector("#bar [data-action=settings]").click()');
          await page.until('!!document.querySelector("#s-nav")');
          await page.evaluate('[...document.querySelectorAll("#s-nav button")].find(b=>b.textContent==="Plugins").click()');
          await page.until(`(()=>{const f=document.querySelector(".sp-frame iframe");return f?.contentDocument?.body?.textContent?.length>20 &&
            f.getAttribute("src").endsWith("&embed=1") && !!document.querySelector("#dot.on")})()`,6500);
          await page.evaluate('document.querySelector("#s-head button").click()');
          await page.until('!document.querySelector("iframe,#settings") && !!document.querySelector("#dot.on")');
          console.log('plugins opened inside Settings and closed without leaving the desktop');
        }
      } finally { await page.close(); }
    } finally { await r.stop(); }
  }
} finally { await browser.stop(); }
