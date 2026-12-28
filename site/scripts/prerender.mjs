#!/usr/bin/env node
/**
 * 痕迹 AI（Photoshop 版 + ComfyUI-Henjicc）官网构建后静态预渲染脚本：
 * 将 React <App /> 预渲染为完整语义 HTML 写入 site/dist/index.html，
 * 确保国内搜索引擎与 AI 爬虫无需执行客户端 JS 即可获取完整产品文案、节点清单与下载入口。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const isToyBuild = process.env.SITE_TARGET === "toy";
const outBaseDir = isToyBuild ? resolve(repoRoot, ".local/toy/dist") : resolve(repoRoot, "site/dist");
const distHtmlPath = resolve(outBaseDir, "index.html");
const ssrEntry = resolve(repoRoot, "site/src/entry-server.tsx");
const ssrOutDir = resolve(outBaseDir, ".ssr-tmp");
mkdirSync(ssrOutDir, { recursive: true });

try {
  await build({
    configFile: resolve(repoRoot, "vite.site.config.ts"),
    logLevel: "warn",
    build: {
      ssr: ssrEntry,
      outDir: ssrOutDir,
      emptyOutDir: true,
      rollupOptions: {
        output: {
          entryFileNames: "entry-server.mjs",
        },
      },
    },
  });

  const ssrModule = await import(pathToFileURL(resolve(ssrOutDir, "entry-server.mjs")).href);
  const appHtml = ssrModule.render();
  if (
    typeof appHtml !== "string" ||
    !appHtml.includes("ComfyUI-Henjicc") ||
    !appHtml.includes("Henji Bridge")
  ) {
    throw new Error("官网预渲染输出缺少预期核心文案（ComfyUI-Henjicc / Henji Bridge），构建中止");
  }
  if (appHtml.includes("苏ICP备") || appHtml.includes("苏公网安备")) {
    throw new Error("子路径产品页不得挂载备案号（备案号仅挂主站首页），构建中止");
  }

  const template = readFileSync(distHtmlPath, "utf8");
  const placeholder = '<div id="root"></div>';
  if (!template.includes(placeholder)) {
    throw new Error(`在 ${distHtmlPath} 中未找到挂载点 ${placeholder}`);
  }

  const rendered = template.replace(placeholder, `<div id="root">${appHtml}</div>`);
  writeFileSync(distHtmlPath, rendered, "utf8");
  console.log(`Prerendered site/dist/index.html (${Math.round(Buffer.byteLength(rendered) / 1024)} KB)`);
} finally {
  rmSync(ssrOutDir, { recursive: true, force: true });
}
