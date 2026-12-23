import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  build: {
    target: "es2019",
    emptyOutDir: false,
    lib: {
      entry: resolve(__dirname, "src/observability/o11y-sdk.ts"),
      name: "InlineAgentO11ySdk",
      formats: ["umd"],
      fileName: () => "o11y-sdk.umd.js",
    },
  },
});
