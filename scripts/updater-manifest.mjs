import crypto from "node:crypto";

export const UPDATER_FORMAT_VERSION = 1;
export const UPDATER_KEY_ID = "henjicc-henji-ai-ps-updater-v1";
export const UPDATER_PUBLIC_KEY_BASE64 = "ykPnFEL2qvjeqHvFKhII6HRgRvvftvhm+mcjtt0DU6o=";

export const GITHUB_REPO = "henjicc/henji-ai-ps";
export const CNB_REPO = "henjicc/henji-ai-ps";
export const SITE_BASE_URL = "https://henjicc.com/t/henji-ai-ps";

export const MANIFEST_TAG = "update-manifest";
export const MANIFEST_FILENAME = "update.json";
export const SITE_LATEST_FILENAME = "latest.js";
export const LATEST_TAG = "latest";

export const STABLE_ALIAS_FILENAMES = Object.freeze({
  "windows-x86_64": "HenjiAI-PS-windows-x64-installer.exe",
  "windows-universal": "HenjiAI-PS-windows-installer.exe",
  "darwin-aarch64": "HenjiAI-PS-macos-arm64.dmg",
});

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

function isValidHttpsUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "https:" && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function isValidAssetSpec(asset) {
  if (!asset || typeof asset !== "object" || Array.isArray(asset)) return false;
  if (typeof asset.filename !== "string" || !asset.filename.trim()) return false;
  if (typeof asset.sizeBytes !== "number" || !Number.isFinite(asset.sizeBytes) || asset.sizeBytes <= 0) {
    return false;
  }
  if (typeof asset.sha256 !== "string" || !SHA256_HEX_RE.test(asset.sha256.trim())) {
    return false;
  }
  if (!Array.isArray(asset.urls) || asset.urls.length === 0) return false;
  return asset.urls.every((url) => isValidHttpsUrl(url));
}

export function hasValidAssets(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.version !== "string" || !entry.version.trim()) return false;
  if (!entry.assets || typeof entry.assets !== "object" || Array.isArray(entry.assets)) {
    return false;
  }
  return Object.values(entry.assets).some((asset) => isValidAssetSpec(asset));
}

/**
 * 清洗历史清单中的空壳占位通道（如 `assets: {}` 或无有效可下载资产的条目），
 * 防止未发布完成的占位版本号参与后续防降级比较或阻止首次正式版覆盖。
 */
export function sanitizeManifestPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const channels = payload.channels && typeof payload.channels === "object" ? payload.channels : {};
  return {
    ...payload,
    channels: {
      stable: hasValidAssets(channels.stable) ? channels.stable : null,
      beta: hasValidAssets(channels.beta) ? channels.beta : null,
    },
  };
}

export function selectPreferredManifestPayload(payloads) {
  if (!Array.isArray(payloads) || payloads.length === 0) return null;
  const sanitized = payloads.map((payload) => sanitizeManifestPayload(payload)).filter(Boolean);
  if (sanitized.length === 0) return null;
  const hasAnyChannel = (payload) =>
    Boolean(payload?.channels?.stable || payload?.channels?.beta);
  sanitized.sort((a, b) => {
    const aValid = hasAnyChannel(a) ? 1 : 0;
    const bValid = hasAnyChannel(b) ? 1 : 0;
    if (aValid !== bValid) return bValid - aValid;
    return (Date.parse(b.generatedAt || "") || 0) - (Date.parse(a.generatedAt || "") || 0);
  });
  return sanitized[0];
}

export function parseSemver(version) {
  const match = SEMVER_RE.exec(String(version ?? "").trim());
  if (!match) {
    throw new Error(`非法版本号：${version}`);
  }
  const prerelease = match[4]
    ? match[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

export function isPrerelease(version) {
  return parseSemver(version).prerelease.length > 0;
}

export function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    if (x === y) continue;
    const xNum = typeof x === "number";
    const yNum = typeof y === "number";
    if (xNum && yNum) return x < y ? -1 : 1;
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function shouldAdvanceStableLatest(version, currentStableVersion = null) {
  if (isPrerelease(version)) return false;
  if (!currentStableVersion) return true;
  try {
    return compareSemver(version, currentStableVersion) >= 0;
  } catch {
    return true;
  }
}

export function buildAssetUrls({
  tag,
  filename,
  includeCnb = true,
  githubRepo = GITHUB_REPO,
  cnbRepo = CNB_REPO,
}) {
  const encodedTag = encodeURIComponent(tag);
  const encodedFile = encodeURIComponent(filename);
  const urls = [];
  if (includeCnb) {
    urls.push(`https://cnb.cool/${cnbRepo}/-/releases/download/${encodedTag}/${encodedFile}`);
  }
  urls.push(`https://github.com/${githubRepo}/releases/download/${encodedTag}/${encodedFile}`);
  return urls;
}

export function mergeReleaseIntoManifest(
  previousPayload,
  releaseEntry,
  generatedAt = new Date().toISOString(),
) {
  const sanitizedPrev = sanitizeManifestPayload(previousPayload);
  const prevChannels = sanitizedPrev?.channels ?? {};
  const nextChannels = {
    stable: prevChannels.stable ?? null,
    beta: prevChannels.beta ?? null,
  };

  if (releaseEntry.prerelease) {
    nextChannels.beta = releaseEntry;
  } else {
    if (!nextChannels.stable || compareSemver(releaseEntry.version, nextChannels.stable.version) >= 0) {
      nextChannels.stable = releaseEntry;
    }
    if (!nextChannels.beta || compareSemver(releaseEntry.version, nextChannels.beta.version) >= 0) {
      nextChannels.beta = releaseEntry;
    }
  }

  return {
    formatVersion: UPDATER_FORMAT_VERSION,
    generatedAt,
    channels: nextChannels,
  };
}

export function signManifestPayload(payloadObject, privateKeyPem, keyId = UPDATER_KEY_ID) {
  const payload = JSON.stringify(payloadObject);
  const signature = crypto
    .sign(null, Buffer.from(payload, "utf8"), crypto.createPrivateKey(privateKeyPem))
    .toString("base64");
  return {
    formatVersion: UPDATER_FORMAT_VERSION,
    keyId,
    payload,
    signature,
  };
}

export function verifySignedManifest(
  envelope,
  publicKeyBase64 = UPDATER_PUBLIC_KEY_BASE64,
  expectedKeyId = UPDATER_KEY_ID,
) {
  if (!envelope || typeof envelope !== "object") {
    throw new Error("更新清单格式无效");
  }
  if (envelope.formatVersion !== UPDATER_FORMAT_VERSION) {
    throw new Error(`不支持的更新清单格式版本：${envelope.formatVersion}`);
  }
  if (envelope.keyId !== expectedKeyId) {
    throw new Error(`不受信任的更新清单签名密钥：${envelope.keyId}`);
  }
  if (typeof envelope.payload !== "string" || typeof envelope.signature !== "string") {
    throw new Error("更新清单缺少正文或签名");
  }
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  const rawPub = Buffer.from(publicKeyBase64, "base64");
  if (rawPub.length !== 32) {
    throw new Error("Ed25519 公钥长度无效");
  }
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([spkiPrefix, rawPub]),
    format: "der",
    type: "spki",
  });
  const ok = crypto.verify(
    null,
    Buffer.from(envelope.payload, "utf8"),
    publicKey,
    Buffer.from(envelope.signature, "base64"),
  );
  if (!ok) {
    throw new Error("更新清单签名验证失败");
  }
  const parsed = JSON.parse(envelope.payload);
  if (!parsed || typeof parsed !== "object" || parsed.formatVersion !== UPDATER_FORMAT_VERSION) {
    throw new Error(`不支持的更新清单正文版本：${parsed?.formatVersion}`);
  }
  return parsed;
}

/**
 * 生成供官网通过 `<script>` 免 CORS 读取的最新正式版元数据脚本（JSONP）。
 * 仅读取 `channels.stable`，避免预发布覆盖官网稳定版下载直链；`<` 转义防脚本注入。
 */
export function buildSiteLatestScript(
  manifestPayload,
  { githubRepo = GITHUB_REPO, cnbRepo = CNB_REPO } = {},
) {
  const stable = manifestPayload?.channels?.stable;
  if (!hasValidAssets(stable)) {
    return null;
  }
  const version = stable.version.trim();
  if (!version) return null;

  const pickLink = (platform, fallbackPlatform = platform) => {
    const asset = stable.assets?.[platform] ?? stable.assets?.[fallbackPlatform] ?? null;
    const urls = Array.isArray(asset?.urls) ? asset.urls : [];
    const cnbUrl =
      urls.find(
        (url) =>
          typeof url === "string" && url.startsWith(`https://cnb.cool/${cnbRepo}/-/releases/download/`),
      ) || null;
    const githubUrl =
      urls.find(
        (url) =>
          typeof url === "string" && url.startsWith(`https://github.com/${githubRepo}/releases/download/`),
      ) || `https://github.com/${githubRepo}/releases/latest/download/${STABLE_ALIAS_FILENAMES[fallbackPlatform]}`;
    return {
      primaryUrl: cnbUrl || githubUrl,
      cnbUrl,
      githubUrl,
      ...(typeof asset?.filename === "string" && asset.filename ? { filename: asset.filename } : {}),
      ...(typeof asset?.sha256 === "string" && asset.sha256 ? { sha256: asset.sha256 } : {}),
      ...(typeof asset?.sizeBytes === "number" && asset.sizeBytes > 0 ? { sizeBytes: asset.sizeBytes } : {}),
    };
  };

  const x64Link = pickLink("windows-x86_64");
  const links = {
    windowsX64: x64Link,
    windowsUniversal: stable.assets?.["windows-universal"]
      ? pickLink("windows-universal")
      : x64Link,
  };
  if (stable.assets?.["darwin-aarch64"]) {
    links.macosArm64 = pickLink("darwin-aarch64");
  }
  const payload = {
    version,
    pubDate: stable.pubDate || null,
    releaseUrl: stable.releaseUrl || null,
    links,
  };
  const json = JSON.stringify(payload).replace(/</g, "\\u003c");
  return `window.__henjiAiPsLatestRelease&&window.__henjiAiPsLatestRelease(${json});\n`;
}

export function selectCnbReleasesToPrune(
  releases,
  manifestPayload,
  { keepStable = 2, keepBeta = 2 } = {},
) {
  const protectedTags = new Set([MANIFEST_TAG, LATEST_TAG]);
  if (manifestPayload?.channels?.stable?.tag) {
    protectedTags.add(manifestPayload.channels.stable.tag);
  }
  if (manifestPayload?.channels?.beta?.tag) {
    protectedTags.add(manifestPayload.channels.beta.tag);
  }

  const versioned = [];
  for (const rel of releases) {
    const tag = String(rel.tag_name ?? "");
    if (!tag || tag === MANIFEST_TAG || tag === LATEST_TAG) continue;
    const match = /^v(.+)$/.exec(tag);
    if (!match) continue;
    try {
      parseSemver(match[1]);
      versioned.push({
        release: rel,
        tag,
        version: match[1],
        prerelease: isPrerelease(match[1]) || Boolean(rel.prerelease),
      });
    } catch {
      // 非语义化 tag 不自动清理，避免误删手动记录。
    }
  }

  const byVersionDesc = (a, b) => compareSemver(b.version, a.version);
  const stables = versioned.filter((item) => !item.prerelease).sort(byVersionDesc);
  const betas = versioned.filter((item) => item.prerelease).sort(byVersionDesc);

  const keepTags = new Set(protectedTags);
  for (const item of stables.slice(0, keepStable)) keepTags.add(item.tag);
  for (const item of betas.slice(0, keepBeta)) keepTags.add(item.tag);

  return versioned.filter((item) => !keepTags.has(item.tag)).map((item) => item.release);
}
