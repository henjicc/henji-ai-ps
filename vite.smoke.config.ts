import { defineConfig } from "vite";

const baseUrl = process.env.UXP_SMOKE_BASE_URL ?? "http://127.0.0.1:43110";
const nonce = process.env.UXP_SMOKE_NONCE ?? "build-gate";
const isLlm = process.env.UXP_SMOKE_ENTRY === "llm";

export default defineConfig({
  define: {
    __UXP_SMOKE_BASE_URL__: JSON.stringify(baseUrl),
    __UXP_SMOKE_NONCE__: JSON.stringify(nonce),
  },
  build: {
    emptyOutDir: !isLlm,
    outDir: ".uxp-smoke/dist",
    minify: "terser",
    sourcemap: false,
    lib: {
      entry: isLlm ? "smoke/uxp/llm-entry.ts" : "smoke/uxp/entry.ts",
      formats: ["iife"],
      name: isLlm ? "HenjiUxpLlmSmoke" : "HenjiUxpSdkSmoke",
      fileName: () => (isLlm ? "llm-smoke.js" : "smoke.js"),
    },
    rollupOptions: {
      external: ["photoshop", "uxp", "fs", "os", "path", "process", "shell"],
    },
  },
});
