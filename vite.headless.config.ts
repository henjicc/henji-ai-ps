import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { defineConfig } from "vite";

const isProd = process.env.MODE === "package" || process.env.MODE === "zip";

export default defineConfig({
  // 无头 QuickJS 运行时没有页面地址；相对 base 会让 Vite 在动态 import 包装中传入
  // import.meta.url，Rollup 在 iife 下将其降级为 new URL("host-bundle.js", document.baseURI) 并抛错。
  // 同时保持默认 modulePreload（不设为 false），避免 Vite 注入顶层 detectScriptRel() 调用 document.createElement("link")。
  base: "/",
  publicDir: false,
  define: {
    "process.env.NODE_ENV": JSON.stringify(
      isProd ? "production" : "development",
    ),
    "import.meta.env.VITE_BOLT_MODE": JSON.stringify(
      process.env.MODE ?? "build",
    ),
  },
  plugins: [
    {
      name: "emit-headless-gzip-payload",
      closeBundle() {
        const outDir = path.resolve(
          process.cwd(),
          "installer/build/companion-headless",
        );
        const bundlePath = path.join(outDir, "host-bundle.js");
        if (!fs.existsSync(bundlePath)) return;
        const raw = fs.readFileSync(bundlePath);
        if (raw.includes("document.baseURI")) {
          throw new Error(
            "[emit-headless-gzip-payload] host-bundle.js 仍包含 document.baseURI：无头运行时无页面地址，会导致动态 import 构造 URL 抛错（请检查 vite.headless.config.ts 的 base 配置）。",
          );
        }
        const gz = zlib.gzipSync(raw, { level: 9 });
        const payloadDir = path.resolve(
          process.cwd(),
          "installer/cmd/companion/payload",
        );
        fs.mkdirSync(payloadDir, { recursive: true });
        fs.writeFileSync(path.join(payloadDir, "host-bundle.js.gz"), gz);
      },
    },
  ],
  build: {
    outDir: "installer/build/companion-headless",
    emptyOutDir: true,
    sourcemap: false,
    minify: "esbuild",
    target: "es2022",
    rollupOptions: {
      input: "src/companion/headless-entry.ts",
      output: {
        format: "iife",
        inlineDynamicImports: true,
        entryFileNames: "host-bundle.js",
      },
    },
  },
});
