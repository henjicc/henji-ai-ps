import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { SITE_BASE_URL, buildAssetUrls } from "./updater-manifest.mjs";

/**
 * 从 CHANGELOG.md 提取指定版本小节全文。
 * 故意关闭正则 `m` 标志，避免 `$` 匹配首行行尾导致静默截断丢光正文。
 */
export function extractReleaseNotes(changelog, version) {
  const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = changelog.match(
    new RegExp(`(?:^|\\n)## \\[${escaped}\\][\\s\\S]*?(?=\\n## \\[|$)`),
  );
  if (!match) {
    throw new Error(`CHANGELOG.md 中未找到版本 ${version} 的更新日志小节。`);
  }
  const section = match[0].trim();
  const body = extractSectionBody(section);
  if (!hasSubstantiveReleaseNotes(body)) {
    throw new Error(`CHANGELOG.md 中版本 ${version} 的更新日志缺少实质内容。`);
  }
  return section;
}

export function extractReleaseNotesBody(changelog, version) {
  return extractSectionBody(extractReleaseNotes(changelog, version));
}

function extractSectionBody(section) {
  const newlineIndex = section.indexOf("\n");
  if (newlineIndex < 0) return "";
  return section.slice(newlineIndex + 1).trim();
}

function hasSubstantiveReleaseNotes(body) {
  const withoutComments = body.replace(/<!--[\s\S]*?-->/g, "");
  return withoutComments.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (/^#{1,6}\s+/.test(trimmed)) return false;
    if (/^[-*_]{3,}$/.test(trimmed)) return false;
    if (/^[-*+]\s*$/.test(trimmed)) return false;
    if (/^(?:[-*+]\s+)?(?:todo|tbd|待补充|暂无|占位)\.?$/i.test(trimmed)) return false;
    return true;
  });
}

export function buildReleaseDownloadsSection(version, { includeCnb = true } = {}) {
  const tag = `v${version}`;
  const items = [
    {
      label: "**Windows 离线安装包（64 位 x64 · 悬浮窗版，含 ComfyUI 模型管家）**",
      filename: `HenjiAI-PS_${version}_windows-x64-installer.exe`,
    },
    {
      label: "**macOS 安装映像（Apple Silicon M 系列 · 拖入 Applications 安装）**",
      filename: `HenjiAI-PS_${version}_macos-arm64.dmg`,
    },
  ];

  const rows = items.map(({ label, filename }) => {
    const urls = buildAssetUrls({ tag, filename, includeCnb });
    if (includeCnb) {
      const [cnbUrl, githubUrl] = urls;
      return `| ${label} | [${filename}](${cnbUrl}) | [${filename}](${githubUrl}) |`;
    }
    const [githubUrl] = urls;
    return `| ${label} | [${filename}](${githubUrl}) |`;
  });

  const header = includeCnb
    ? ["| 安装包 | 国内高速下载（CNB） | GitHub 下载 |", "| --- | --- | --- |"]
    : ["| 安装包 | GitHub 下载 |", "| --- | --- |"];

  return [
    "## 立即下载",
    "",
    `产品官网与 ComfyUI 节点介绍：[${SITE_BASE_URL}/](${SITE_BASE_URL}/)`,
    "",
    ...header,
    ...rows,
    "",
    "> 提示：支持 Windows 10/11（64 位 x64）、macOS 13+（Apple Silicon）与 Adobe Photoshop 2021 (22.0) 及以上版本，无需 UXP 与 Creative Cloud 登录；安装包提供 `SHA256SUMS.txt` 完整性校验，支持一键部署 Photoshop 与 ComfyUI 并原地自动更新。",
    "> 原生桥接源码仓库（MPL-2.0）：[henjicc/henji-ps-bridge](https://github.com/henjicc/henji-ps-bridge)。",
  ].join("\n");
}

export function buildReleaseNotes(changelog, version, { includeCnb = true } = {}) {
  const notes = extractReleaseNotes(changelog, version);
  return `${buildReleaseDownloadsSection(version, { includeCnb })}\n\n---\n\n${notes}\n`;
}

function main() {
  const root = process.cwd();
  const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  const changelog = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  const output = process.argv[2];
  const includeCnb = process.env.INCLUDE_CNB_LINKS !== "0" && Boolean(process.env.CNB_TOKEN?.trim());
  if (!output) {
    throw new Error("用法：node scripts/release-notes.mjs <输出文件>");
  }
  fs.writeFileSync(output, buildReleaseNotes(changelog, version, { includeCnb }), "utf8");
  process.stdout.write(`已写入 ${output}（${version}）\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
