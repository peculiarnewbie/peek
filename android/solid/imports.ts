import { resolve } from "node:path";

const here = import.meta.dir;
const fork = resolve(here, "fork");
const renderer = resolve(here, "src/renderer.ts");

export const peekImports = {
  name: "peek",
  resolve(specifier: string, importer: string) {
    if (specifier === "solid-js") {
      return { kind: "file" as const, path: resolve(fork, "node_modules/solid-js/dist/solid.js") };
    }
    if (specifier === "@solidjs/universal") {
      return { kind: "file" as const, path: resolve(fork, "node_modules/@solidjs/universal/dist/universal.js") };
    }
    if (
      specifier === "solid-one/renderer" ||
      (specifier === "./renderer" && importer.replace(/\\/g, "/").endsWith("/src/android.js"))
    ) {
      return { kind: "file" as const, path: renderer };
    }
  },
};
