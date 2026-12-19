import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dirname = fileURLToPath(new URL(".", import.meta.url));
const pkgVersion = (
  JSON.parse(readFileSync(resolve(dirname, "package.json"), "utf8")) as {
    version: string;
  }
).version;

export default defineConfig({
  root: resolve(dirname, "site"),
  base: "/t/henji-ai-ps/",
  plugins: [
    react(),
    {
      name: "henji-ai-ps-site-version-html",
      transformIndexHtml(html) {
        return html.replaceAll("%HENJI_PS_VERSION%", pkgVersion);
      },
    },
  ],
  define: {
    __HENJI_PS_FALLBACK_VERSION__: JSON.stringify(pkgVersion),
  },
  resolve: {
    alias: {
      "@site": resolve(dirname, "site/src"),
    },
  },
  clearScreen: false,
  server: {
    port: 5176,
    strictPort: true,
  },
  preview: {
    port: 5176,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
