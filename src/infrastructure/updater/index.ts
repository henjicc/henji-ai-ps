import { verifyEd25519Signature } from "./ed25519-verify";
import { base64ToUint8Array } from "../comfyui/png-encoder";

export const UPDATER_FORMAT_VERSION = 1;
export const UPDATER_KEY_ID = "henjicc-henji-ai-ps-updater-v1";
export const UPDATER_PUBLIC_KEY_BASE64 =
  "ykPnFEL2qvjeqHvFKhII6HRgRvvftvhm+mcjtt0DU6o=";

export const SITE_BASE_URL = "https://henjihenji.com/t/henji-ai-ps";
export const SITE_DOWNLOAD_URL = `${SITE_BASE_URL}/#download`;
export const SITE_COMFY_URL = `${SITE_BASE_URL}/#comfyui`;
export const MAX_MANIFEST_BYTES = 512 * 1024;
export const SILENT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_PLUGIN_MANIFEST_URLS: readonly string[] = [
  `${SITE_BASE_URL}/update.json`,
  "https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/update-manifest/update.json",
  "https://github.com/henjicc/henji-ai-ps/releases/download/update-manifest/update.json",
];

export const DEFAULT_NODE_MANIFEST_URLS: readonly string[] = [
  `${SITE_BASE_URL}/comfyui-update.json`,
  "https://cnb.cool/henjicc/ComfyUI-Henjicc/-/releases/download/update-manifest/comfyui-update.json",
  "https://github.com/henjicc/ComfyUI-Henjicc/releases/download/update-manifest/comfyui-update.json",
];

const SEMVER_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;

const TRUSTED_HOSTS = new Set([
  "henjihenji.com",
  "www.henjihenji.com",
  "henjicc.com",
  "www.henjicc.com",
  "cnb.cool",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "codeload.github.com",
]);

export interface SignedManifestEnvelope {
  formatVersion: number;
  keyId: string;
  payload: string;
  signature: string;
}

export interface ManifestAsset {
  filename: string;
  sizeBytes: number;
  sha256: string;
  urls: string[];
}

export interface ManifestReleaseEntry {
  version: string;
  tag: string;
  pubDate: string;
  prerelease: boolean;
  notes: string;
  releaseUrl: string;
  siteUrl?: string;
  assets: Record<string, ManifestAsset>;
}

export interface ManifestPayload {
  formatVersion: number;
  component?: string;
  generatedAt: string;
  channels: {
    stable: ManifestReleaseEntry | null;
    beta: ManifestReleaseEntry | null;
  };
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  notes: string;
  pubDate: string | null;
  downloadUrl: string;
  releaseUrl: string;
  sourceUrl: string | null;
  checkedAt: number;
  comfyNode?: {
    installedVersion: string | null;
    latestVersion: string;
    hasUpdate: boolean;
    releaseUrl: string;
  } | null;
}

function encodeUtf8(text: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text);
  }
  const encoded = unescape(encodeURIComponent(text));
  const out = new Uint8Array(encoded.length);
  for (let i = 0; i < encoded.length; i += 1) {
    out[i] = encoded.charCodeAt(i);
  }
  return out;
}

export function parseSemver(raw: string): {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<number | string>;
} {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/^v/i, "");
  const match = SEMVER_RE.exec(cleaned);
  if (!match) {
    throw new Error(`Invalid SemVer version: ${raw}`);
  }
  const prerelease = match[4]
    ? match[4]
        .split(".")
        .map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

export function isPrerelease(version: string): boolean {
  try {
    return parseSemver(version).prerelease.length > 0;
  } catch {
    return false;
  }
}

export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  const ap = a.prerelease;
  const bp = b.prerelease;
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return 1;
  if (bp.length === 0) return -1;
  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= ap.length) return -1;
    if (i >= bp.length) return 1;
    const x = ap[i];
    const y = bp[i];
    if (x === y) continue;
    const xNum = typeof x === "number";
    const yNum = typeof y === "number";
    if (xNum && yNum) return x < y ? -1 : 1;
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function isTrustedUpdateUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return TRUSTED_HOSTS.has(host) || host.endsWith(".cnb.cool");
  } catch {
    return false;
  }
}

export function verifySignedManifestEnvelope(
  envelope: unknown,
  publicKeyBase64: string = UPDATER_PUBLIC_KEY_BASE64,
  expectedKeyId: string = UPDATER_KEY_ID,
): ManifestPayload {
  if (!envelope || typeof envelope !== "object") {
    throw new Error("更新清单格式无效");
  }
  const env = envelope as Partial<SignedManifestEnvelope>;
  if (env.formatVersion !== UPDATER_FORMAT_VERSION) {
    throw new Error(`不支持的更新清单格式版本：${String(env.formatVersion)}`);
  }
  if (env.keyId !== expectedKeyId) {
    throw new Error(`不受信任的签名密钥标识：${String(env.keyId)}`);
  }
  if (typeof env.payload !== "string" || typeof env.signature !== "string") {
    throw new Error("更新清单缺少正文或签名");
  }
  if (env.payload.length > MAX_MANIFEST_BYTES) {
    throw new Error("更新清单体积超出安全上限");
  }

  const pubKey = base64ToUint8Array(publicKeyBase64.trim());
  const sig = base64ToUint8Array(env.signature.trim());
  const ok = verifyEd25519Signature(encodeUtf8(env.payload), sig, pubKey);
  if (!ok) {
    throw new Error("更新清单 Ed25519 签名验证失败");
  }

  const parsed = JSON.parse(env.payload) as ManifestPayload;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.formatVersion !== UPDATER_FORMAT_VERSION ||
    !parsed.channels ||
    typeof parsed.channels !== "object"
  ) {
    throw new Error("更新清单正文结构无效");
  }
  return parsed;
}

export function isValidManifestAsset(
  asset: unknown,
  requiredExt: string = "",
): asset is ManifestAsset {
  if (!asset || typeof asset !== "object" || Array.isArray(asset)) {
    return false;
  }
  const candidate = asset as Partial<ManifestAsset>;
  if (
    typeof candidate.filename !== "string" ||
    !SAFE_FILENAME_RE.test(candidate.filename) ||
    candidate.filename.includes("..")
  ) {
    return false;
  }
  if (
    requiredExt &&
    !candidate.filename.toLowerCase().endsWith(requiredExt.toLowerCase())
  ) {
    return false;
  }
  if (
    typeof candidate.sizeBytes !== "number" ||
    !Number.isFinite(candidate.sizeBytes) ||
    candidate.sizeBytes <= 0
  ) {
    return false;
  }
  if (
    typeof candidate.sha256 !== "string" ||
    !SHA256_HEX_RE.test(candidate.sha256.trim())
  ) {
    return false;
  }
  if (!Array.isArray(candidate.urls) || candidate.urls.length === 0) {
    return false;
  }
  return candidate.urls.every(
    (url) => typeof url === "string" && isTrustedUpdateUrl(url),
  );
}

export function hasValidReleaseAssets(
  entry: ManifestReleaseEntry | null | undefined,
): entry is ManifestReleaseEntry {
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.version !== "string" || !entry.version.trim()) return false;
  if (
    !entry.assets ||
    typeof entry.assets !== "object" ||
    Array.isArray(entry.assets)
  ) {
    return false;
  }
  return Object.values(entry.assets).some((asset) =>
    isValidManifestAsset(asset),
  );
}

function hasValidNodeZipAsset(
  entry: ManifestReleaseEntry | null | undefined,
): entry is ManifestReleaseEntry {
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.version !== "string" || !entry.version.trim()) return false;
  if (
    !entry.assets ||
    typeof entry.assets !== "object" ||
    Array.isArray(entry.assets)
  ) {
    return false;
  }
  for (const key of ["zip", "node-zip"] as const) {
    if (isValidManifestAsset(entry.assets[key], ".zip")) {
      return true;
    }
  }
  return false;
}

export function pickCandidateForChannel(
  payload: ManifestPayload,
  channel: "stable" | "beta",
): ManifestReleaseEntry | null {
  const s = hasValidReleaseAssets(payload.channels?.stable)
    ? payload.channels.stable
    : null;
  if (channel !== "beta") {
    return s;
  }
  const b = hasValidReleaseAssets(payload.channels?.beta)
    ? payload.channels.beta
    : null;
  if (!s) return b;
  if (!b) return s;
  try {
    return compareSemver(s.version, b.version) >= 0 ? s : b;
  } catch {
    return b;
  }
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<unknown> {
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller?.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    if (res.url && res.url !== url && !isTrustedUpdateUrl(res.url)) {
      throw new Error("Redirected manifest URL is untrusted");
    }
    const contentLen = Number(res.headers?.get?.("content-length") ?? 0);
    if (Number.isFinite(contentLen) && contentLen > MAX_MANIFEST_BYTES) {
      throw new Error("Manifest size exceeds limit");
    }
    const text = await res.text();
    if (text.length > MAX_MANIFEST_BYTES) {
      throw new Error("Manifest size exceeds limit");
    }
    return JSON.parse(text) as unknown;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function fetchVerifiedManifest(options: {
  urls: readonly string[];
  publicKeyBase64?: string;
  keyId?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ payload: ManifestPayload; sourceUrl: string }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const pubKey = options.publicKeyBase64 ?? UPDATER_PUBLIC_KEY_BASE64;
  const keyId = options.keyId ?? UPDATER_KEY_ID;

  const errors: string[] = [];
  for (let i = 0; i < options.urls.length; i += 1) {
    const url = options.urls[i];
    if (!isTrustedUpdateUrl(url)) {
      errors.push(`${url}: untrusted host`);
      continue;
    }
    const timeoutMs = i === 0 ? 6000 : 10000;
    try {
      const raw = await fetchJsonWithTimeout(fetchImpl, url, timeoutMs);
      const payload = verifySignedManifestEnvelope(raw, pubKey, keyId);
      return { payload, sourceUrl: url };
    } catch (error) {
      errors.push(
        `${url}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new Error(errors.join("; ") || "No manifest source available");
}

export async function checkForPluginAndNodeUpdates(options: {
  currentVersion: string;
  installedNodeVersion?: string | null;
  pluginManifestUrls?: readonly string[];
  nodeManifestUrls?: readonly string[];
  publicKeyBase64?: string;
  keyId?: string;
  fetchImpl?: typeof fetch;
}): Promise<UpdateCheckResult> {
  const channel: "stable" | "beta" = isPrerelease(options.currentVersion)
    ? "beta"
    : "stable";
  const { payload, sourceUrl } = await fetchVerifiedManifest({
    urls: options.pluginManifestUrls ?? DEFAULT_PLUGIN_MANIFEST_URLS,
    publicKeyBase64: options.publicKeyBase64,
    keyId: options.keyId,
    fetchImpl: options.fetchImpl,
  });

  const candidate = pickCandidateForChannel(payload, channel);
  const latestVersion = candidate?.version ?? options.currentVersion;
  const hasUpdate = candidate
    ? compareSemver(candidate.version, options.currentVersion) > 0
    : false;
  const safeReleaseUrl =
    candidate?.releaseUrl && isTrustedUpdateUrl(candidate.releaseUrl)
      ? candidate.releaseUrl
      : SITE_DOWNLOAD_URL;
  const safeDownloadUrl =
    candidate?.siteUrl && isTrustedUpdateUrl(candidate.siteUrl)
      ? candidate.siteUrl
      : SITE_DOWNLOAD_URL;

  let comfyNode: UpdateCheckResult["comfyNode"] = null;
  if (
    options.installedNodeVersion &&
    options.installedNodeVersion !== "unknown"
  ) {
    try {
      const nodeRes = await fetchVerifiedManifest({
        urls: options.nodeManifestUrls ?? DEFAULT_NODE_MANIFEST_URLS,
        publicKeyBase64: options.publicKeyBase64,
        keyId: options.keyId,
        fetchImpl: options.fetchImpl,
      });
      const rawNodeCandidate = pickCandidateForChannel(
        nodeRes.payload,
        "stable",
      );
      const nodeCandidate = hasValidNodeZipAsset(rawNodeCandidate)
        ? rawNodeCandidate
        : null;
      if (nodeCandidate) {
        const nodeHasUpdate =
          compareSemver(nodeCandidate.version, options.installedNodeVersion) >
          0;
        comfyNode = {
          installedVersion: options.installedNodeVersion,
          latestVersion: nodeCandidate.version,
          hasUpdate: nodeHasUpdate,
          releaseUrl:
            nodeCandidate.releaseUrl &&
            isTrustedUpdateUrl(nodeCandidate.releaseUrl)
              ? nodeCandidate.releaseUrl
              : SITE_COMFY_URL,
        };
      }
    } catch {
      // Optional companion node check fails silently so plugin update check still succeeds.
    }
  }

  return {
    currentVersion: options.currentVersion,
    latestVersion,
    hasUpdate,
    notes: candidate?.notes ?? "",
    pubDate: candidate?.pubDate ?? null,
    downloadUrl: safeDownloadUrl,
    releaseUrl: safeReleaseUrl,
    sourceUrl,
    checkedAt: Date.now(),
    comfyNode,
  };
}
