import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";

const isProd = process.env.MODE === "package" || process.env.MODE === "zip";

function companionHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>痕迹 AI</title>
  <style>
    * { box-sizing: border-box; margin: 0; }
    html, body { height: 100%; overflow: hidden; }
    body {
      display: flex;
      flex-direction: column;
      background: var(--uxp-host-background-color, #262626);
      color: var(--uxp-host-text-color, #e6e6e6);
      font: 12px/1.4 "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
      user-select: none;
    }
    header {
      display: flex;
      align-items: center;
      gap: 8px;
      height: 30px;
      padding: 0 6px 0 10px;
      border-bottom: 1px solid var(--uxp-host-border-color, #3c3c3c);
      background: var(--uxp-host-background-color-group, #1e1e1e);
      --app-region: drag;
      flex-shrink: 0;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #6b6b6b;
      flex-shrink: 0;
    }
    .dot.on { background: #35c26b; }
    .dot.warn { background: #f59e0b; }
    .brand {
      font-weight: 600;
      font-size: 12px;
      letter-spacing: 0.01em;
    }
    #ps-status {
      flex: 1;
      font-size: 11px;
      color: var(--uxp-host-text-color-secondary, #a0a0a0);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #btn-close {
      width: 24px;
      height: 24px;
      border: 0;
      border-radius: 4px;
      background: transparent;
      color: var(--uxp-host-text-color-secondary, #a0a0a0);
      cursor: pointer;
      display: grid;
      place-items: center;
      --app-region: no-drag;
    }
    #btn-close:hover {
      background: var(--uxp-host-background-color-hover, #333333);
      color: var(--uxp-host-text-color, #ffffff);
    }
    #ps-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 10px;
      font-size: 11px;
      background: rgba(245, 158, 11, 0.14);
      color: #fbbf24;
      border-bottom: 1px solid rgba(245, 158, 11, 0.28);
      flex-shrink: 0;
    }
    #ps-banner[hidden] {
      display: none;
    }
    #ps-banner-text {
      flex: 1;
      min-width: 0;
    }
    #btn-reconnect {
      border: 1px solid rgba(251, 191, 36, 0.55);
      border-radius: 4px;
      background: rgba(245, 158, 11, 0.18);
      color: #fde68a;
      font-size: 11px;
      padding: 2px 8px;
      cursor: pointer;
      flex-shrink: 0;
    }
    #btn-reconnect:hover {
      background: rgba(245, 158, 11, 0.32);
    }
    #wv-ai-gen-panel {
      flex: 1;
      width: 100%;
      height: 100%;
      border: 0;
      display: block;
      background: transparent;
    }
  </style>
</head>
<body>
  <header>
    <span id="ps-dot" class="dot"></span>
    <span class="brand">痕迹 AI</span>
    <span id="ps-status">等待 Photoshop</span>
    <button id="btn-close" aria-label="关闭">✕</button>
  </header>
  <div id="ps-banner" role="alert" hidden>
    <span id="ps-banner-text"></span>
    <button id="btn-reconnect" type="button" hidden>重新连接</button>
  </div>
  <iframe id="wv-ai-gen-panel" title="痕迹 AI"></iframe>
  <script type="module" src="./companion-bootstrap.js"></script>
</body>
</html>
`;
}

export default defineConfig({
  base: "./",
  publicDir: false,
  define: {
    "process.env.NODE_ENV": JSON.stringify(isProd ? "production" : "development"),
    "import.meta.env.VITE_BOLT_MODE": JSON.stringify(process.env.MODE ?? "build"),
  },
  plugins: [
    {
      name: "emit-companion-html",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "index.html",
          source: companionHtml(),
        });
      },
      closeBundle() {
        const srcWebView = path.resolve(process.cwd(), "public/webview-ui");
        const dstWebView = path.resolve(
          process.cwd(),
          "installer/build/companion-web/webview-ui",
        );
        if (fs.existsSync(srcWebView)) {
          fs.rmSync(dstWebView, { recursive: true, force: true });
          fs.cpSync(srcWebView, dstWebView, { recursive: true });
        }
      },
    },
  ],
  build: {
    outDir: "installer/build/companion-web",
    emptyOutDir: true,
    sourcemap: isProd ? false : "inline",
    minify: isProd ? "terser" : false,
    target: "es2022",
    rollupOptions: {
      input: {
        "companion-bootstrap": "src/companion/bootstrap.ts",
      },
      output: {
        format: "es",
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
      },
    },
  },
});
