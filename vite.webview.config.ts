import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const mode = process.env.MODE;
const isProd = mode === "package" || mode === "zip";

function panelHtml(panelId: string, title: string): string {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    <link rel="stylesheet" href="./webview.css" />
  </head>
  <body>
    <div id="webview-root"></div>
    <script>window.__HENJI_PANEL__ = ${JSON.stringify(panelId)};</script>
    <script src="./webview.js"></script>
  </body>
</html>
`;
}

export default defineConfig({
  base: "./",
  publicDir: false,
  define: {
    "process.env.NODE_ENV": JSON.stringify(isProd ? "production" : "development"),
    "import.meta.env.VITE_BOLT_MODE": JSON.stringify(mode ?? "build"),
  },
  plugins: [
    react(),
    {
      name: "guard-no-host-runtime-in-webview",
      resolveId(source, importer) {
        if (!importer) return null;
        const normalized = source.replace(/\\/g, "/");
        if (
          /(?:^|\/)(?:photoshop|store|infrastructure)\//.test(normalized) ||
          normalized === "photoshop" ||
          normalized === "uxp"
        ) {
          throw new Error(
            `WebView bundle must not import host runtime module "${source}" (from ${importer})`,
          );
        }
        return null;
      },
    },
    {
      name: "emit-webview-panel-html",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "ai-gen-panel.html",
          source: panelHtml("ai-gen-panel", "痕迹AI"),
        });
        this.emitFile({
          type: "asset",
          fileName: "task-center-panel.html",
          source: panelHtml("task-center-panel", "痕迹AI - 任务中心"),
        });
      },
    },
  ],
  build: {
    outDir: "public/webview-ui",
    emptyOutDir: true,
    sourcemap: mode && ["dev", "build"].includes(mode) ? "inline" : false,
    minify: isProd ? "terser" : false,
    cssCodeSplit: false,
    rollupOptions: {
      input: "src/webview/main.tsx",
      output: {
        format: "iife",
        name: "HenjiWebViewUI",
        entryFileNames: "webview.js",
        chunkFileNames: "webview-[name].js",
        assetFileNames: (assetInfo) => {
          const name = assetInfo.names?.[0] ?? assetInfo.name ?? "";
          if (name.endsWith(".css")) return "webview.css";
          return "assets/[name][extname]";
        },
        inlineDynamicImports: true,
      },
    },
  },
});
