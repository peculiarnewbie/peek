// Bundles tests/app.js with the fork's native compiler for the headless Linux host.
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { peekImports } from "../imports";

const root = resolve(import.meta.dir, "..");
const fork = realpathSync(resolve(root, "fork"));
const packages = resolve(fork, ".one/compiler/package/packages");
mkdirSync(resolve(root, ".one/test"), { recursive: true });
const load = (p) => import(resolve(fork, p));
const { buildNativeBundle } = await load(".one/compiler/package/packages/one-native-engine/src/engine.ts");
const { createWebCss } = await load(".one/compiler/package/packages/one-bundler/src/webCss.ts");
const { compileNativeStylesheet } = await load(".one/compiler/package/packages/one-runtime/src/core/web/pcss-compile.ts");
const { solidNative } = await load("tools/solid.ts");
const { oneImports } = await load("tools/one-imports.ts");
const { verifyModules } = await load("tools/verify-modules.mjs");

const css = createWebCss(root, undefined, {
  registry: resolve(packages, "one-runtime/src/one/native-stylesheets.tsx"),
  assetLinker: resolve(packages, "native-app-inputs/core-abi/web/stylesheet-assets.ts"),
  compile: compileNativeStylesheet,
});
const vectors = {
  name: "headless-vectors",
  resolve(specifier, importer) {
    if (!importer.includes("/one-runtime/src/") || !/\/(dom-svg|geometry|path-cache|record)$/.test(specifier)) return;
    const path = resolve(dirname(importer), specifier) + ".ts";
    if (/\/core\/(web|vector)\//.test(path) && existsSync(path)) return { kind: "file", path };
  },
};
const { aot, code } = await buildNativeBundle({
  root,
  entry: resolve(root, "tests/app.js"),
  platform: "linux",
  bun: process.execPath,
  cacheDir: resolve(root, ".one/test-cache"),
  conditions: ["one-native"],
  plugins: [vectors, peekImports, solidNative(), oneImports, css.plugin],
});
const ids = verifyModules(aot.modules);
await Bun.write(resolve(root, ".one/test/app.js"), code);
console.log(`Bundled ${ids.length} modules without React`);
