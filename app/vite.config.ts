import { defineConfig } from "vite";
import { runAction, uxp } from "vite-uxp-plugin";
import react from "@vitejs/plugin-react";

import { config } from "./uxp.config";

const action = process.env.BOLT_ACTION;
const mode = process.env.MODE;
process.env.VITE_BOLT_MODE = mode;

if (action) runAction(config, action);

// Production-bound modes (CCX package / zip) strip sourcemaps and minify.
const isProd = mode === "package" || mode === "zip";

export default defineConfig({
  plugins: [uxp(config, mode), react()],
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
