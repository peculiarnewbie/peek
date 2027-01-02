import { bindings, defineConfig, triggers } from 'cf/config';
import * as entrypoint from './worker.ts' with { type: 'cf-worker' };

// The hosted site keeps every route except downloads and the exact Android association file.
export default defineConfig({
  worker: {
    name: 'peek-android-preview',
    compatibilityDate: '2026-11-01',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint,
    triggers: [
      triggers.fetch({ pattern: 'peek.peculiarnewbie.com/android/*', zone: 'peculiarnewbie.com' }),
      triggers.fetch({ pattern: 'peek.peculiarnewbie.com/.well-known/assetlinks.json', zone: 'peculiarnewbie.com' }),
    ],
    workersDev: false,
    previewUrls: false,
    env: {
      RELEASES: bindings.r2({ name: 'peek-android-preview' }),
      PUBLIC_KEY: bindings.text('MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE6LDB6e65fBJfn8n0KUBb21JGgB2OtFsihRd4ZT6rcT+rhZRr46sA9zPkjF4S+yOvKKe03reu8VZ4F0UcwCKJOA=='),
      NATIVE_KEY: bindings.text('MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAERVvAD5yAcXemjTxlhMexlWpbFe7rjicKBfFaVAV8OEbJ1KlsZwQ3/aRD1tZ1DmVJZDDGFKcmcNneaIblke7abg=='),
      PUBLISH_TOKEN: bindings.secret(),
    },
  },
});
