// Bundles Peek's client source into one Solid universal module for One, unmodified
// except for its Solid renderer, Android transport, QR bridge, and browser globals.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { transform } from "./fork/node_modules/@solidjs/compiler";

const here = import.meta.dir;
const client = resolve(here, "../../client");
const out = resolve(here, "generated");
const testHost = process.argv.includes("--test-host");
// Where a request really goes. Only a test build knows the test host at all: release.py checks that.
const reach = testHost
  ? 'export const reach = url => url.replace(/^https:\\/\\/peek\\.test:1932([12])\\//, "http://127.0.0.1:1932$1/");\n'
  : "export const reach = url => url;\n";
mkdirSync(out, { recursive: true });

const modules: string[] = [];
const globals = [
  "location",
  "history",
  "document",
  "navigator",
  "localStorage",
  "innerWidth",
  "innerHeight",
  "confirm",
  "matchMedia",
  "ResizeObserver",
  "getComputedStyle",
  "visualViewport",
  "fetch",
  "File",
  "addEventListener",
  "removeEventListener",
];

const build = await Bun.build({
  entrypoints: [resolve(here, "src/entry.ts")],
  target: "browser",
  format: "esm",
  external: ["solid-js", "solid-one/renderer"],
  define: {
    "import.meta.env.MODE": '"hosted"',
    "import.meta.env.DEV": "false",
    "process.env.NODE_ENV": '"production"',
    HTMLIFrameElement: "peekHost.Frame",
    window: "peekHost.window",
    ...Object.fromEntries(globals.map((name) => [name, "peekHost." + name])),
  },
  plugins: [
    {
      name: "peek",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/connection$/ }, () => ({ path: resolve(here, "src/transport.ts") }));
        b.onResolve({ filter: /^\.\/QrScan$/ }, () => ({ path: resolve(here, "src/qr.tsx") }));
        b.onResolve({ filter: /^\.\/Foot$/ }, () => ({ path: resolve(here, "src/Foot.tsx") }));
        b.onResolve({ filter: /^@solidjs\/web$/ }, () => ({ path: resolve(here, "src/web.ts") }));
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onLoad({ filter: /\/(client\/src\/.*|android\/solid\/src\/\w+)\.tsx?$/ }, ({ path }) => {
          if (path.includes("/client/src/")) modules.push(relative(client, path));
          const input = readFileSync(path, "utf8");
          const contents = path.endsWith(".tsx")
            ? transform(input, { filename: path, generate: "universal", moduleName: "solid-one/renderer" }).code
            : input;
          return { contents, loader: "ts", resolveDir: resolve(path, "..") };
        });
      },
    },
  ],
});
if (!build.success) {
  console.error(build.logs);
  process.exit(1);
}

let body = await build.outputs[0].text();
const imports: string[] = [];
body = body.replace(/^import\s*(\{[^}]*\}|\* as \w+)\s*from\s*"(solid-js|solid-one\/renderer)";$/gm, (line) => {
  imports.push(line);
  return "";
});
body = body.replace(/^export \{\s*(\w+)(?: as app)?\s*\};\s*$/m, "return $1;");
if (/^(import|export) /m.test(body) || !body.includes("return app")) {
  throw Error("Unexpected module shape");
}
writeFileSync(
  resolve(out, "app.js"),
  `${imports.join("\n")}\nexport function start() {\n${body}\n}\n`,
);

let css =
  readFileSync(resolve(client, "src/styles.css"), "utf8") +
  readFileSync(resolve(client, "src/components/MachinePicker.css"), "utf8");
css = css
  .replace(/\bbody(?=[.:]\w)/g, ".pk-body")
  .replace(/\biframe\b/g, ".pk-iframe")
  .replace(/position: fixed/g, "position: absolute")
  .replace(/env\(safe-area-inset-\w+\)/g, "0px");
css += readFileSync(resolve(here, "src/extra.css"), "utf8");
writeFileSync(resolve(out, "peek.css"), css);
// What plugin pages are told of the colours, and getComputedStyle answers.
const theme = Object.fromEntries(
  [...css.match(/:root \{([^}]*)\}/)![1].matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]),
);
if (!theme["--page"] || !theme["--ink"]) throw Error("No colours in styles.css");
writeFileSync(
  resolve(out, "icon.js"),
  `export const theme = ${JSON.stringify(theme)};\nexport const icon = "data:image/png;base64,${readFileSync(resolve(client, "public/icon-192.png")).toString("base64")}";\n${reach}`,
);
writeFileSync(resolve(out, "modules.json"), JSON.stringify(modules.sort(), null, 2));
console.log(`${modules.length} Peek modules, ${body.length} bytes${testHost ? " (test host enabled)" : ""}`);
