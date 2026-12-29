import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { extractReleaseNotesBody } from "./release-notes.mjs";
import {
  CNB_REPO,
  GITHUB_REPO,
  LATEST_TAG,
  MANIFEST_FILENAME,
  MANIFEST_TAG,
  SITE_BASE_URL,
  SITE_LATEST_FILENAME,
  STABLE_ALIAS_FILENAMES,
  UPDATER_KEY_ID,
  UPDATER_PUBLIC_KEY_BASE64,
  buildAssetUrls,
  buildSiteLatestScript,
  hasValidAssets,
  isPrerelease,
  mergeReleaseIntoManifest,
  selectCnbReleasesToPrune,
  selectPreferredManifestPayload,
  shouldAdvanceStableLatest,
  signManifestPayload,
  verifySignedManifest,
} from "./updater-manifest.mjs";

const CNB_API = "https://api.cnb.cool";

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export function resolvePlatformKey(filename, version) {
  const prefix = `HenjiAI-PS_${version}`;
  if (!filename.startsWith(prefix)) return null;
  const rest = filename.slice(prefix.length).toLowerCase();
  if (rest === "_windows-installer.exe") return "windows-universal";
  if (rest === "_windows-x64-installer.exe") return "windows-x86_64";
  if (rest === "_windows-arm64-installer.exe") return "windows-aarch64";
  if (rest === "_macos-arm64.dmg") return "darwin-aarch64";
  if (rest === ".ccx") return "ccx";
  if (rest === ".zip") return "zip";
  return null;
}

export async function loadExistingManifestPayload({
  fetchImpl = fetch,
  publicKeyBase64 = UPDATER_PUBLIC_KEY_BASE64,
  keyId = UPDATER_KEY_ID,
  candidates = [
    `${SITE_BASE_URL}/${MANIFEST_FILENAME}`,
    `https://github.com/${GITHUB_REPO}/releases/download/${MANIFEST_TAG}/${MANIFEST_FILENAME}`,
    `https://cnb.cool/${CNB_REPO}/-/releases/download/${MANIFEST_TAG}/${MANIFEST_FILENAME}`,
  ],
} = {}) {
  let notFoundCount = 0;
  const failures = [];
  const validPayloads = [];

  for (const url of candidates) {
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { "User-Agent": "HenjiAI-PS-Release-Publisher" },
        redirect: "follow",
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      failures.push(`${url}: ${error.message}`);
      continue;
    }
    if (res.status === 404) {
      notFoundCount += 1;
      continue;
    }
    if (!res.ok) {
      failures.push(`${url}: HTTP ${res.status}`);
      continue;
    }
    try {
      const envelope = await res.json();
      validPayloads.push(verifySignedManifest(envelope, publicKeyBase64, keyId));
    } catch (error) {
      failures.push(`${url}: ${error.message}`);
    }
  }

  if (validPayloads.length > 0) {
    return selectPreferredManifestPayload(validPayloads);
  }

  // 仅当全部来源均明确返回 404（首次发布尚未建立清单）才允许从空清单起步，防止误清空另一通道。
  if (notFoundCount === candidates.length) {
    return null;
  }
  throw new Error(`无法读取现有更新清单，已中止发布以避免覆盖另一通道（${failures.join("；")}）`);
}

function assertTrustedCnbUrl(rawUrl, { requireCnbHost = true } = {}) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:") {
    throw new Error(`拒绝访问非 HTTPS 地址：${rawUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (requireCnbHost && host !== "api.cnb.cool" && !host.endsWith(".cnb.cool")) {
    throw new Error(`拒绝向非受信任 CNB 域名发送令牌：${host}`);
  }
  return parsed.toString();
}

async function cnbRequest(
  token,
  endpoint,
  { method = "GET", body = undefined, accept = "application/vnd.cnb.api+json", timeoutMs = 60_000 } = {},
) {
  const url = assertTrustedCnbUrl(endpoint.startsWith("http") ? endpoint : `${CNB_API}${endpoint}`);
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: accept,
  };
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`CNB API ${method} ${url} 失败 (${res.status}): ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

async function cnbFindReleaseByTag(token, tag) {
  const url = `${CNB_API}/${CNB_REPO}/-/releases/tags/${encodeURIComponent(tag)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.cnb.api+json",
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) return null;
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`查询 CNB Release ${tag} 失败 (${res.status}): ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

async function cnbUploadAsset(token, releaseId, filePath, assetName) {
  const buffer = fs.readFileSync(filePath);
  const uploadInfo = await cnbRequest(
    token,
    `/${CNB_REPO}/-/releases/${encodeURIComponent(releaseId)}/asset-upload-url`,
    {
      method: "POST",
      body: {
        asset_name: assetName,
        size: buffer.length,
        overwrite: true,
        ttl: 0,
      },
    },
  );
  if (!uploadInfo?.upload_url || !uploadInfo?.verify_url) {
    throw new Error(`CNB 未返回有效的上传地址：${JSON.stringify(uploadInfo)}`);
  }
  const uploadUrl = assertTrustedCnbUrl(uploadInfo.upload_url, { requireCnbHost: false });
  const putRes = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(buffer.length),
    },
    body: buffer,
    signal: AbortSignal.timeout(300_000),
  });
  if (!putRes.ok) {
    const errText = await putRes.text().catch(() => "");
    throw new Error(`上传附件 ${assetName} 到 CNB 存储失败 (${putRes.status}): ${errText}`);
  }
  await cnbRequest(token, uploadInfo.verify_url, { method: "POST" });
}

async function syncToCnb({
  token,
  tag,
  version,
  prerelease,
  updateLatestAlias,
  releaseNotesFull,
  assets,
  manifestFile,
  siteLatestFile,
  manifestPayload,
}) {
  let targetRelease = await cnbFindReleaseByTag(token, tag);
  if (!targetRelease?.id) {
    targetRelease = await cnbRequest(token, `/${CNB_REPO}/-/releases`, {
      method: "POST",
      body: {
        tag_name: tag,
        target_commitish: "main",
        name: `痕迹AI · Photoshop 版 v${version}`,
        body: releaseNotesFull,
        draft: false,
        prerelease,
        make_latest: updateLatestAlias ? "true" : "false",
      },
    });
  }
  for (const asset of assets) {
    console.log(`[CNB] 上传资产：${asset.filename} (${asset.sizeBytes} bytes)`);
    await cnbUploadAsset(token, targetRelease.id, asset.filePath, asset.filename);
  }

  if (updateLatestAlias) {
    let latestRelease = await cnbFindReleaseByTag(token, LATEST_TAG);
    if (!latestRelease?.id) {
      latestRelease = await cnbRequest(token, `/${CNB_REPO}/-/releases`, {
        method: "POST",
        body: {
          tag_name: LATEST_TAG,
          target_commitish: "main",
          name: "最新正式版固定下载通道",
          body: "供官网与固定下载链接使用的最新正式版安装包镜像，每次发布正式版时自动覆盖更新。",
          draft: false,
          prerelease: false,
          make_latest: "false",
        },
      });
    }
    const uploadedAliases = new Set();
    for (const asset of assets) {
      const aliasName = STABLE_ALIAS_FILENAMES[asset.platform];
      if (!aliasName) continue;
      console.log(`[CNB] 更新固定别名：${LATEST_TAG}/${aliasName} <- ${asset.filename}`);
      await cnbUploadAsset(token, latestRelease.id, asset.filePath, aliasName);
      uploadedAliases.add(aliasName);
    }
    const x64Asset = assets.find((item) => item.platform === "windows-x86_64");
    const universalAlias = STABLE_ALIAS_FILENAMES["windows-universal"];
    if (x64Asset && universalAlias && !uploadedAliases.has(universalAlias)) {
      console.log(`[CNB] 同步兼容别名：${LATEST_TAG}/${universalAlias} <- ${x64Asset.filename}`);
      await cnbUploadAsset(token, latestRelease.id, x64Asset.filePath, universalAlias);
    }
  }

  let manifestRelease = await cnbFindReleaseByTag(token, MANIFEST_TAG);
  if (!manifestRelease?.id) {
    manifestRelease = await cnbRequest(token, `/${CNB_REPO}/-/releases`, {
      method: "POST",
      body: {
        tag_name: MANIFEST_TAG,
        target_commitish: "main",
        name: "自动更新清单",
        body: "供痕迹AI（Photoshop 版）插件与安装器检查更新使用的签名清单，非软件发行版。",
        draft: false,
        prerelease: true,
        make_latest: "false",
      },
    });
  }
  console.log(`[CNB] 更新签名清单：${MANIFEST_FILENAME}`);
  await cnbUploadAsset(token, manifestRelease.id, manifestFile, MANIFEST_FILENAME);
  if (siteLatestFile && fs.existsSync(siteLatestFile)) {
    console.log(`[CNB] 更新官网最新元数据：${SITE_LATEST_FILENAME}`);
    await cnbUploadAsset(token, manifestRelease.id, siteLatestFile, SITE_LATEST_FILENAME);
  }

  const allReleases = await cnbRequest(token, `/${CNB_REPO}/-/releases?page=1&page_size=100`);
  if (Array.isArray(allReleases)) {
    const toPrune = selectCnbReleasesToPrune(allReleases, manifestPayload, {
      keepStable: 2,
      keepBeta: 2,
    });
    for (const old of toPrune) {
      console.log(`[CNB] 清理历史旧版本：${old.tag_name}`);
      await cnbRequest(token, `/${CNB_REPO}/-/releases/${encodeURIComponent(old.id)}`, {
        method: "DELETE",
      });
    }
  }
}

function uploadManifestToGithub(files) {
  let exists = false;
  try {
    execFileSync("gh", ["release", "view", MANIFEST_TAG], { stdio: "ignore" });
    exists = true;
  } catch {
    exists = false;
  }
  if (!exists) {
    execFileSync(
      "gh",
      [
        "release",
        "create",
        MANIFEST_TAG,
        ...files,
        "--title",
        "自动更新清单",
        "--notes",
        "供痕迹AI（Photoshop 版）插件、安装器与官网使用的签名更新清单，非软件发行版。",
        "--prerelease",
        "--latest=false",
      ],
      { stdio: "inherit" },
    );
  } else {
    execFileSync("gh", ["release", "upload", MANIFEST_TAG, ...files, "--clobber"], {
      stdio: "inherit",
    });
  }
}

async function main() {
  const root = process.cwd();
  const assetsDir = process.argv[2] || path.join(root, "release-assets");
  const releaseNotesFile = process.argv[3];
  const signingKey = process.env.UPDATER_SIGNING_PRIVATE_KEY?.trim();
  const cnbToken = process.env.CNB_TOKEN?.trim() || "";

  if (!signingKey) {
    throw new Error("缺少环境变量 UPDATER_SIGNING_PRIVATE_KEY，无法签署更新清单。");
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const version = pkg.version;
  const tag = `v${version}`;
  const prerelease = isPrerelease(version);
  const changelog = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  const notesBody = extractReleaseNotesBody(changelog, version);
  const releaseNotesFull =
    releaseNotesFile && fs.existsSync(releaseNotesFile)
      ? fs.readFileSync(releaseNotesFile, "utf8")
      : notesBody;

  const entries = fs.readdirSync(assetsDir);
  const assets = [];
  const manifestAssets = {};
  for (const filename of entries) {
    const platform = resolvePlatformKey(filename, version);
    if (!platform) continue;
    if (manifestAssets[platform]) {
      throw new Error(`release-assets 存在重复的 ${platform} 资产：${filename}`);
    }
    const filePath = path.join(assetsDir, filename);
    const stat = fs.statSync(filePath);
    const sha256 = sha256File(filePath);
    assets.push({ platform, filename, filePath, sizeBytes: stat.size, sha256 });
    manifestAssets[platform] = {
      filename,
      sizeBytes: stat.size,
      sha256,
      urls: buildAssetUrls({ tag, filename, includeCnb: Boolean(cnbToken) }),
    };
  }

  for (const requiredPlatform of ["windows-x86_64", "darwin-aarch64"]) {
    if (!manifestAssets[requiredPlatform]) {
      throw new Error(`release-assets 缺少 ${requiredPlatform} 对应资产。`);
    }
  }

  const previousPayload = await loadExistingManifestPayload();
  const releaseEntry = {
    version,
    tag,
    pubDate: new Date().toISOString(),
    prerelease,
    notes: notesBody,
    releaseUrl: `https://github.com/${GITHUB_REPO}/releases/tag/${encodeURIComponent(tag)}`,
    siteUrl: `${SITE_BASE_URL}/`,
    assets: manifestAssets,
  };
  const nextPayload = mergeReleaseIntoManifest(previousPayload, releaseEntry);
  const signedEnvelope = signManifestPayload(nextPayload, signingKey);
  verifySignedManifest(signedEnvelope);

  const manifestFile = path.join(assetsDir, MANIFEST_FILENAME);
  fs.writeFileSync(manifestFile, `${JSON.stringify(signedEnvelope, null, 2)}\n`, "utf8");

  const siteLatestScript = buildSiteLatestScript(nextPayload);
  const siteLatestFile = siteLatestScript ? path.join(assetsDir, SITE_LATEST_FILENAME) : null;
  if (siteLatestFile && siteLatestScript) {
    fs.writeFileSync(siteLatestFile, siteLatestScript, "utf8");
  }

  const previousStableVersion = hasValidAssets(previousPayload?.channels?.stable)
    ? previousPayload.channels.stable.version
    : null;
  const updateLatestAlias = shouldAdvanceStableLatest(version, previousStableVersion);

  if (cnbToken) {
    await syncToCnb({
      token: cnbToken,
      tag,
      version,
      prerelease,
      updateLatestAlias,
      releaseNotesFull,
      assets,
      manifestFile,
      siteLatestFile,
      manifestPayload: nextPayload,
    });
  } else {
    console.warn("未配置 CNB_TOKEN，跳过 CNB 同步，更新清单安装包直链指向 GitHub Releases。");
  }

  const ghFiles = siteLatestFile ? [manifestFile, siteLatestFile] : [manifestFile];
  console.log(`[GitHub] 更新签名清单：${MANIFEST_TAG}/${ghFiles.map((f) => path.basename(f)).join(", ")}`);
  uploadManifestToGithub(ghFiles);
  console.log(`更新镜像与清单发布完成：${tag}（${prerelease ? "beta" : "stable"}）`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
