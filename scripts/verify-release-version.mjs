import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { extractReleaseNotes } from "./release-notes.mjs";
import { parseSemver } from "./updater-manifest.mjs";

export function versionFromTag(tag) {
  const match = /^v(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(String(tag ?? "").trim());
  if (!match) {
    throw new Error(`发布 tag 必须形如 v1.2.3，收到的是：${tag}`);
  }
  return match[1];
}

export function extractGoAppVersion(goSource) {
  const match = /\bAppVersion\s*=\s*"([^"]+)"/.exec(String(goSource ?? ""));
  return match?.[1] ?? null;
}

export function extractGoReleaseHighlightsVersion(goSource) {
  const src = String(goSource ?? "");
  const idx = src.search(/\bcurrentReleaseHighlights\s*=\s*releaseHighlights\s*\{/);
  const slice = idx >= 0 ? src.slice(idx) : src;
  const match = /\bVersion\s*:\s*"([^"]+)"/.exec(slice);
  return match?.[1] ?? null;
}

export function verifyReleaseVersion(tag, versions, changelog, options = {}) {
  const expected = versionFromTag(tag);
  const mismatches = Object.entries(versions)
    .filter(([, value]) => value !== expected)
    .map(([source, value]) => `${source} 是 ${value ?? "<缺失>"}`);
  if (mismatches.length > 0) {
    throw new Error(`发布 tag ${tag} 对应版本 ${expected}，但 ${mismatches.join("，")}。`);
  }
  if (typeof changelog === "string") {
    extractReleaseNotes(changelog, expected);
  }
  const { patch } = parseSemver(expected);
  if (patch > 0 && options && Object.prototype.hasOwnProperty.call(options, "releaseHighlightsVersion")) {
    const highlightsVersion = options.releaseHighlightsVersion;
    if (highlightsVersion !== expected) {
      throw new Error(
        `发布小版本 ${expected}（PATCH > 0）时，installer/internal/ui/release_highlights.go 的 Version 必须为 ${expected}（当前是 ${highlightsVersion ?? "<缺失>"}），请更新该文件的小更新说明。`,
      );
    }
  }
  return expected;
}

function main() {
  const root = process.cwd();
  const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
  const pkg = readJson("package.json");
  const mygo = readJson("installer/mygo.json");
  const appGo = fs.readFileSync(path.join(root, "installer/internal/ui/app.go"), "utf8");
  const highlightsPath = path.join(root, "installer/internal/ui/release_highlights.go");
  const highlightsGo = fs.existsSync(highlightsPath) ? fs.readFileSync(highlightsPath, "utf8") : "";
  const changelog = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  const tag = process.argv[2] || `v${pkg.version}`;

  const version = verifyReleaseVersion(
    tag,
    {
      "package.json": pkg.version,
      "installer/mygo.json": mygo.version,
      "installer/internal/ui/app.go": extractGoAppVersion(appGo),
    },
    changelog,
    {
      releaseHighlightsVersion: extractGoReleaseHighlightsVersion(highlightsGo),
    },
  );
  process.stdout.write(`版本与更新日志校验通过：${version}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
