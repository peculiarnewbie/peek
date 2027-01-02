import { oneImports } from "./fork/tools/one-imports";
import { solidNative } from "./fork/tools/solid";
import { peekImports } from "./imports";

export default {
  app: { name: "Peek" },
  native: {
    app: { android: { applicationId: "dev.peek.app" } },
    css: true,
    reactNative: false,
  },
  skipEnv: true,
  nativeCompiler: { plugins: [peekImports, solidNative(), oneImports] },
};
