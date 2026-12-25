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
      background: var(--uxp-host-background-color, #535353);
      color: var(--uxp-host-text-color, #e8e8e8);
      font: 12px/1.4 "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
      user-select: none;
    }
    header {
      display: flex;
      align-items: center;
      gap: 6px;
      height: 30px;
      padding: 0 6px 0 10px;
      border-bottom: 1px solid var(--uxp-host-border-color, #636363);
      background: var(--uxp-host-background-color-group, #424242);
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
    .hdr-btn {
      width: 24px;
      height: 24px;
      border: 0;
      border-radius: 4px;
      background: transparent;
      color: var(--uxp-host-text-color-secondary, #bdbdbd);
      cursor: pointer;
      display: grid;
      place-items: center;
      --app-region: no-drag;
    }
    .hdr-btn:hover {
      background: var(--uxp-host-background-color-hover, #606060);
      color: var(--uxp-host-text-color, #ffffff);
    }
    body.collapsed {
      background: #111827;
    }
    body.collapsed header,
    body.collapsed #ps-banner,
    body.collapsed #wv-ai-gen-panel {
      display: none !important;
    }
    #floating-ball {
      display: none;
      width: 100vw;
      height: 100vh;
      border: 0;
      padding: 0;
      margin: 0;
      background: #111827;
      border-radius: 50%;
      cursor: pointer;
      align-items: center;
      justify-content: center;
      position: relative;
      overflow: hidden;
      touch-action: none;
      user-select: none;
      -webkit-user-select: none;
      outline: none;
    }
    body.collapsed #floating-ball {
      display: flex;
    }
    #floating-ball::after {
      content: "";
      position: absolute;
      inset: 0;
      border-radius: 50%;
      border: 1.5px solid rgba(255, 255, 255, 0.22);
      pointer-events: none;
      transition: border-color 140ms ease, box-shadow 140ms ease;
    }
    #floating-ball:hover::after {
      border-color: rgba(9, 168, 247, 0.88);
      box-shadow: inset 0 0 12px rgba(9, 168, 247, 0.3);
    }
    #floating-ball svg {
      width: 60%;
      height: 60%;
      pointer-events: none;
      transition: transform 140ms ease;
    }
    #floating-ball:hover svg {
      transform: scale(1.06);
    }
    #floating-ball:active svg {
      transform: scale(0.95);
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
    <button id="btn-collapse" class="hdr-btn" type="button" title="收起为悬浮球" aria-label="收起为悬浮球">
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="13" y1="2.5" x2="13" y2="13.5"/>
        <line x1="2.5" y1="8" x2="10" y2="8"/>
        <polyline points="7,4.5 10.5,8 7,11.5"/>
      </svg>
    </button>
    <button id="btn-close" class="hdr-btn" type="button" title="关闭" aria-label="关闭">✕</button>
  </header>
  <button id="floating-ball" type="button" title="展开 痕迹 AI" aria-label="展开 痕迹 AI">
    <svg viewBox="0 0 760 880" aria-hidden="true">
      <path fill="#09A8F7" d="M140.0000,662.0101 L217.9899,740.0000 L535.1472,740.0000 L455.1472,660.0000 L251.1270,660.0000 L220.0000,628.8730 L220.0000,251.1270 L251.1270,220.0000 L455.1472,220.0000 L535.1472,140.0000 L217.9899,140.0000 L140.0000,217.9899 Z M160.0000,880.0000 L760.0000,880.0000 L680.0000,800.0000 L193.1371,800.0000 L80.0000,686.8629 L80.0000,193.1371 L193.1371,80.0000 L680.0000,80.0000 L760.0000,0.0000 L160.0000,0.0000 L0.0000,160.0000 L0.0000,720.0000 Z M620.0000,740.0000 L733.1371,740.0000 L433.1371,440.0000 L733.1371,140.0000 L620.0000,140.0000 L320.0000,440.0000 Z"/>
    </svg>
  </button>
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
        const outDir = path.resolve(process.cwd(), "installer/build/companion-web");
        const srcWebView = path.resolve(process.cwd(), "public/webview-ui");
        const dstWebView = path.resolve(outDir, "webview-ui");
        if (fs.existsSync(srcWebView)) {
          fs.rmSync(dstWebView, { recursive: true, force: true });
          fs.cpSync(srcWebView, dstWebView, { recursive: true });
        }
        // Keep Go embed_companion_ui payload synchronized so `go build -tags embed_companion_ui`
        // never embeds stale companion frontend assets.
        const embedDir = path.resolve(
          process.cwd(),
          "installer/cmd/companion/payload/web",
        );
        fs.rmSync(embedDir, { recursive: true, force: true });
        fs.cpSync(outDir, embedDir, { recursive: true });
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
