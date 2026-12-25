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
    html.collapsed,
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
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      border: 0;
      padding: 0;
      margin: 0;
      background: #111827;
      border-radius: 50%;
      cursor: pointer;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      touch-action: none;
      user-select: none;
      -webkit-user-select: none;
      outline: none;
    }
    body.collapsed #floating-ball {
      display: flex;
    }
    html.expanding,
    body.expanding {
      background: var(--uxp-host-background-color, #535353);
    }
    body.expanding #floating-ball {
      opacity: 0;
      pointer-events: none;
    }
    #floating-ball svg {
      width: 52px;
      height: 52px;
      max-width: 100%;
      max-height: 100%;
      display: block;
      pointer-events: none;
    }
    #floating-ball .ball-ring {
      stroke: rgba(255, 255, 255, 0.22);
      transition: stroke 140ms ease;
    }
    #floating-ball .ball-mark {
      transform-box: view-box;
      transform-origin: 512px 512px;
      transition: transform 140ms ease;
    }
    #floating-ball:hover .ball-ring {
      stroke: rgba(9, 168, 247, 0.88);
    }
    #floating-ball:hover .ball-mark {
      transform: scale(1.06);
    }
    #floating-ball:active .ball-mark {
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
    <svg viewBox="0 0 1024 1024" aria-hidden="true">
      <circle cx="512" cy="512" r="512" fill="#111827"/>
      <circle class="ball-ring" cx="512" cy="512" r="478" fill="none" stroke-width="28"/>
      <g class="ball-mark">
        <path fill="#09A8F7" transform="translate(512 512) scale(0.86) translate(-512 -512)" d="M315.4545,673.4619 L372.1745,730.1818 L602.8343,730.1818 L544.6525,672.0000 L396.2742,672.0000 L373.6364,649.3622 L373.6364,374.6378 L396.2742,352.0000 L544.6525,352.0000 L602.8343,293.8182 L372.1745,293.8182 L315.4545,350.5381 Z M330.0000,832.0000 L766.3636,832.0000 L708.1818,773.8182 L354.0997,773.8182 L271.8182,691.5367 L271.8182,332.4633 L354.0997,250.1818 L708.1818,250.1818 L766.3636,192.0000 L330.0000,192.0000 L213.6364,308.3636 L213.6364,715.6364 Z M664.5455,730.1818 L746.8270,730.1818 L528.6452,512.0000 L746.8270,293.8182 L664.5455,293.8182 L446.3636,512.0000 Z"/>
      </g>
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
