import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { build as viteBuild, defineConfig } from "vite";
import { runAction, uxp } from "vite-uxp-plugin";
import react from "@vitejs/plugin-react";

import { config } from "./uxp.config";

const action = process.env.BOLT_ACTION;
const mode = process.env.MODE;
process.env.VITE_BOLT_MODE = mode;
const isDev = mode === "dev";
const isProd = mode === "package" || mode === "zip";

if (action) runAction(config, action);

function collectFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectFiles(full, out);
    } else if (/\.(ts|tsx|css|html)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

export default defineConfig({
  plugins: [
    {
      name: "build-webview-ui",
      async buildStart() {
        const root = process.cwd();
        for (const dir of ["src/webview", "src/webview-bridge", "src/i18n"]) {
          for (const file of collectFiles(path.join(root, dir))) {
            this.addWatchFile(file);
          }
        }
        this.addWatchFile(path.join(root, "vite.webview.config.ts"));
        await viteBuild({
          configFile: path.resolve(root, "vite.webview.config.ts"),
          logLevel: "warn",
        });
      },
    },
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
    // dev 监听重建若清空 dist，会在写回 index.html 的空窗期触发 UXP 热重载报错与 UDT EPERM；
    // 同时固定入口文件名，避免旧哈希 JS 持续堆积。
    ...(isDev ? { emptyOutDir: false } : {}),
    sourcemap: mode && ["dev", "build"].includes(mode) ? "inline" : false,
    minify: isProd ? "terser" : false,
    rollupOptions: {
      external: ["photoshop", "uxp", "fs", "os", "path", "process", "shell"],
      output: {
        format: "iife",
        ...(isDev ? { entryFileNames: "assets/index.js" } : {}),
      },
    },
  },
  publicDir: "public",
});
