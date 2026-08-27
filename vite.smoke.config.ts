import { defineConfig } from "vite";

const isLlm = process.env.UXP_SMOKE_ENTRY === "llm";

export default defineConfig({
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
