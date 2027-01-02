// Build the machine client first with ../blood-app/web/build.py, and the
// `plugin dev` page with bun run build:plugin-dev in client/. A common
// content address covers the cycle desktop.js -> app.js -> desktop.js.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const host = resolve(import.meta.dir, '..');
const root = resolve(host, '../..');
const site = resolve(host, '../blood-app/.out/site');
const read = (name:string) => readFileSync(resolve(site,name));
const data = new Map<string,Buffer>();
const modules = ['desktop.js','app.js','tiles.js','audio.js','desktop.wasm','app.wasm','tiles.wasm'];
const hash = (body:Buffer) => createHash('sha256').update(body).digest('hex');
const version = hash(Buffer.from(modules.map(name=>hash(read(name))).join(''))).slice(0,24);
const prefix = '/assets/'+version+'/';
data.set('prefix',Buffer.from(prefix));

function asset(name:string, raw:Buffer) {
  data.set(name+'.etag',Buffer.from('W/"'+hash(raw)+'"'));
  const gzip = gzipSync(raw,{level:9});
  const br = brotliCompressSync(raw,{params:{[constants.BROTLI_PARAM_QUALITY]:11}});
  if (gzip.length < raw.length) {
    // Only identity requests need inflation. No third copy in the binary.
    if (gzip[3] !== 0) throw Error('expected a ten-byte gzip header');
    data.set(name+'.gz',gzip);
    if (br.length < gzip.length) data.set(name+'.br',br);
  } else data.set(name,raw);
}
for (const name of [...modules,'manifest.webmanifest','sw.js','icon.svg','icon-192.png','icon-512.png']) asset(name,read(name));
asset('index.html',Buffer.from(read('index.html').toString().replace(/"(desktop\.(?:js|wasm))"/g,'"'+prefix+'$1"')));
asset('page_sdk.js',readFileSync(resolve(root,'src/page_sdk.js')));
for (const [key,path] of [['plugins.html','src/plugins.html'],['files.html','apps/files/page/index.html'],['processes.html','apps/processes/page/index.html']])
  data.set(key,readFileSync(resolve(root,path)));

// `plugin dev`'s preview page, which the Rust host has too. It is unpacked
// once, when a preview starts.
const preview = resolve(root,'client/dist-plugin-dev/index.html');
if (!existsSync(preview)) throw Error('missing '+preview+': run `bun install && bun run build:plugin-dev` in '+resolve(root,'client'));
data.set('plugin_dev.html.gz',gzipSync(readFileSync(preview),{level:9}));

// Shared with the Rust host so plugin init always gets matching SDKs.
for (const name of ['provider.mjs','provider.py','index.html','tsconfig.json'])
  data.set('template/'+name,readFileSync(resolve(root,'src/plugin_template',name)));
for (const name of ['page.d.ts','peek.mjs','peek.d.mts','peek.py'])
  data.set('template/'+name,readFileSync(resolve(root,'sdk',name)));

const lines:string[]=[], entries:string[]=[];
for (const [key,bytes] of data) {
  const id='asset_'+entries.length;
  lines.push('static const uint8_t '+id+'[] = {');
  for(let i=0;i<bytes.length;i+=32) lines.push('  '+bytes.subarray(i,i+32).join(',')+',');
  lines.push('};');
  entries.push('  { "'+key+'", '+id+', sizeof('+id+') },');
}
writeFileSync(resolve(host,'c/embedded_data.inc'),[...lines,'static const EmbeddedAsset ASSETS[] = {',...entries,'};',''].join('\n'));
console.log('Embedded',data.size,'entries,',[...data.values()].reduce((n,b)=>n+b.length,0),'bytes,',prefix);
