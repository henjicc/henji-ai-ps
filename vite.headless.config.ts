import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { defineConfig } from "vite";

const isProd = process.env.MODE === "package" || process.env.MODE === "zip";

export default defineConfig({
  base: "./",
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
