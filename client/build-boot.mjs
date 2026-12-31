// Only the machine host runs this step. Bundle a classic script ahead of
// Vite's deferred module without booting Solid or writing browser settings.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { build } from 'vite';

const hasSuffix = (id, suffix) => id.replaceAll('\\', '/').endsWith(suffix);
const isEntry = id => id === 'peek-head.js' || hasSuffix(id, '/peek-head.js');

export async function bootPage(html) {
  const entry = /<script type="text\/peek-boot">([\s\S]*?)<\/script>/.exec(html);
  assert(entry && entry.index < html.indexOf('<script type="module"'));
  const [bundle] = await build({
    configFile: false, logLevel: 'error',
    plugins: [{
      name: 'peek-boot', enforce: 'pre',
      resolveId(id) { if (isEntry(id)) return id === 'peek-head.js' ? join(process.cwd(), id) : id; },
      load(id) {
        if (isEntry(id)) return entry[1];
        // screen.ts only reads application state to focus the live canvas.
        if (hasSuffix(id, '/state.ts')) return 'export const isTouch = () => false';
      },
      transform(code, id) {
        // Use the same defaults and validators, without initializing the
        // reactive store or migrating old settings before the app starts.
        if (hasSuffix(id, '/settings.ts')) {
          const end = code.indexOf('function migrate(');
          assert(end > 0);
          return code.slice(0, end);
        }
      },
    }],
    build: {
      target: 'es2022', write: false, minify: true,
      lib: { entry: 'peek-head.js', formats: ['iife'], name: 'peekHead' },
      rolldownOptions: { treeshake: { moduleSideEffects: false } },
    },
  });
  const script = bundle.output[0].code;
  assert(!/<\/script/i.test(script));
  // Singlefile normally puts the entire module before <body>. Give the
  // parser a body to paint into immediately, without deferring the app.
  const module = /<script type="module"[^>]*>[\s\S]*?<\/script>/.exec(html);
  assert(module && html.includes('</body>'));
  if (module.index < html.indexOf('</head>')) {
    html = html.replace(module[0], '').replace('</body>', () => module[0] + '\n</body>');
  }
  return Buffer.from(html.replace(entry[0], () => `<script>${script}</script>`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const page = await bootPage(readFileSync('dist/index.html', 'utf8'));
  const br = brotliCompressSync(page, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
  assert(brotliDecompressSync(br).equals(page));
  writeFileSync('dist/index.html', page);
  writeFileSync(join(process.env.OUT_DIR, 'index.html'), page);
  writeFileSync(join(process.env.OUT_DIR, 'index.html.br'), br);
  // Names this exact page, so a browser that has it need not download it again.
  writeFileSync(join(process.env.OUT_DIR, 'index.html.hash'), createHash('sha256').update(page).digest('hex').slice(0, 32));
}
