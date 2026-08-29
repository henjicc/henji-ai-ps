import { readFileSync } from "node:fs";

import { defineConfig } from "vite";
import { runAction, uxp } from "vite-uxp-plugin";
import react from "@vitejs/plugin-react";

import { config } from "./uxp.config";

const action = process.env.BOLT_ACTION;
const mode = process.env.MODE;
process.env.VITE_BOLT_MODE = mode;
const isProd = mode === "package" || mode === "zip";

if (action) runAction(config, action);

export default defineConfig({
  plugins: [
    {
      name: "license-asset",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "LICENSE",
          source: readFileSync(new URL("./LICENSE", import.meta.url), "utf8"),
        });
      },
    },
    uxp(config, mode),
    react(),
  ],
  build: {
    sourcemap: mode && ["dev", "build"].includes(mode) ? "inline" : false,
    minify: isProd ? "terser" : false,
    rollupOptions: {
      external: ["photoshop", "uxp", "fs", "os", "path", "process", "shell"],
      output: {
        format: "iife",
      },
    },
  },
  publicDir: "public",
});
