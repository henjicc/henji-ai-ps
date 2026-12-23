export interface AssetLinks {
  primaryUrl: string;
  cnbUrl: string | null;
  githubUrl: string;
  filename?: string | null;
  sha256?: string | null;
  sizeBytes?: number | null;
}

export interface PluginDownloadLinks {
  readonly windowsUniversal: AssetLinks;
  readonly windowsX64: AssetLinks;
  readonly windowsArm64: AssetLinks;
  readonly macosArm64: AssetLinks;
  readonly ccx: AssetLinks;
  readonly zip: AssetLinks;
}

export interface LatestPluginReleaseInfo {
  version: string;
  pubDate: string | null;
  channel: "stable" | "beta";
  notes: string | null;
  releaseUrl: string | null;
  links: PluginDownloadLinks;
}

export interface LatestComfyReleaseInfo {
  version: string;
  pubDate: string | null;
  zip: AssetLinks;
}

const PS_REPO = "henjicc/henji-ai-ps";
const COMFY_REPO = "henjicc/ComfyUI-Henjicc";
const SITE_ORIGIN_PREFIX = "https://henjicc.com/t/henji-ai-ps";
const EXPECTED_UPDATER_KEY_ID = "henjicc-henji-ai-ps-updater-v1";

const CNB_PS_PREFIX = `https://cnb.cool/${PS_REPO}/-/releases/download/`;
const GH_PS_PREFIX = `https://github.com/${PS_REPO}/releases/download/`;
const GH_PS_LATEST = `https://github.com/${PS_REPO}/releases/latest/download/`;

const CNB_COMFY_PREFIX = `https://cnb.cool/${COMFY_REPO}/-/releases/download/`;
const GH_COMFY_PREFIX = `https://github.com/${COMFY_REPO}/releases/download/`;
const GH_COMFY_LATEST = `https://github.com/${COMFY_REPO}/releases/latest/download/`;

const LATEST_SCRIPT_TIMEOUT_MS = 6_000;
const MANIFEST_FETCH_TIMEOUT_MS = 4_500;
const SHA256_RE = /^[a-f0-9]{64}$/i;

export const REPO_LINKS = {
  authorHome: "https://henjicc.com/",
  bilibili: "https://space.bilibili.com/39337803",
  icpUrl: "https://beian.miit.gov.cn/",
  icpLabel: "苏ICP备2026104281号-2",
  psGithub: `https://github.com/${PS_REPO}`,
  psReleases: `https://github.com/${PS_REPO}/releases`,
  psChangelog: `https://github.com/${PS_REPO}/blob/main/CHANGELOG.md`,
  psLicense: `https://github.com/${PS_REPO}/blob/main/LICENSE`,
  psIssues: `https://github.com/${PS_REPO}/issues`,
  comfyGithub: `https://github.com/${COMFY_REPO}`,
  comfyReleases: `https://github.com/${COMFY_REPO}/releases`,
  comfyChangelog: `https://github.com/${COMFY_REPO}/blob/main/CHANGELOG.md`,
  comfyRegistry: "https://registry.comfy.org/zh/publishers/henjicc/nodes/comfyui-henjicc",
  comfyOfficialDownload: "https://www.comfy.org/download",
} as const;

export const FALLBACK_PLUGIN_VERSION =
  typeof __HENJI_PS_FALLBACK_VERSION__ === "string"
    ? __HENJI_PS_FALLBACK_VERSION__
    : "0.2.3";

export const FALLBACK_PLUGIN_LINKS: PluginDownloadLinks = {
  windowsUniversal: {
    primaryUrl: `${GH_PS_LATEST}HenjiAI-PS-windows-installer.exe`,
    cnbUrl: null,
    githubUrl: `${GH_PS_LATEST}HenjiAI-PS-windows-installer.exe`,
    filename: "HenjiAI-PS-windows-installer.exe",
  },
  windowsX64: {
    primaryUrl: `${GH_PS_LATEST}HenjiAI-PS-windows-x64-installer.exe`,
    cnbUrl: null,
    githubUrl: `${GH_PS_LATEST}HenjiAI-PS-windows-x64-installer.exe`,
    filename: "HenjiAI-PS-windows-x64-installer.exe",
  },
  windowsArm64: {
    primaryUrl: `${GH_PS_LATEST}HenjiAI-PS-windows-arm64-installer.exe`,
    cnbUrl: null,
    githubUrl: `${GH_PS_LATEST}HenjiAI-PS-windows-arm64-installer.exe`,
    filename: "HenjiAI-PS-windows-arm64-installer.exe",
  },
  macosArm64: {
    primaryUrl: `${GH_PS_LATEST}HenjiAI-PS-macos-arm64.dmg`,
    cnbUrl: null,
    githubUrl: `${GH_PS_LATEST}HenjiAI-PS-macos-arm64.dmg`,
    filename: "HenjiAI-PS-macos-arm64.dmg",
  },
  ccx: {
    primaryUrl: `${GH_PS_LATEST}HenjiAI-PS.ccx`,
    cnbUrl: null,
    githubUrl: `${GH_PS_LATEST}HenjiAI-PS.ccx`,
    filename: "HenjiAI-PS.ccx",
  },
  zip: {
    primaryUrl: `${GH_PS_LATEST}HenjiAI-PS.zip`,
    cnbUrl: null,
    githubUrl: `${GH_PS_LATEST}HenjiAI-PS.zip`,
    filename: "HenjiAI-PS.zip",
  },
};

export const FALLBACK_COMFY_LINK: AssetLinks = {
  primaryUrl: `${GH_COMFY_LATEST}ComfyUI-Henjicc.zip`,
  cnbUrl: null,
  githubUrl: `${GH_COMFY_LATEST}ComfyUI-Henjicc.zip`,
  filename: "ComfyUI-Henjicc.zip",
};

function normalizeVersion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/^v/i, "");
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(trimmed) ? trimmed : null;
}

function safePrefix(url: unknown, prefixes: readonly string[]): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  return prefixes.some((p) => trimmed.startsWith(p)) ? trimmed : null;
}

function safeSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return SHA256_RE.test(trimmed) ? trimmed : null;
}

function safePositiveBytes(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function parseAssetLinks(
  raw: unknown,
  fallback: AssetLinks,
  cnbPrefix: string,
  ghPrefixes: readonly string[],
): AssetLinks {
  if (!raw || typeof raw !== "object") return fallback;
  const rec = raw as {
    primaryUrl?: unknown;
    cnbUrl?: unknown;
    githubUrl?: unknown;
    filename?: unknown;
    sha256?: unknown;
    sizeBytes?: unknown;
  };
  const cnbUrl = safePrefix(rec.cnbUrl, [cnbPrefix]);
  const githubUrl = safePrefix(rec.githubUrl, ghPrefixes) ?? fallback.githubUrl;
  const primaryUrl =
    safePrefix(rec.primaryUrl, [cnbPrefix, ...ghPrefixes]) ?? cnbUrl ?? githubUrl;
  return {
    primaryUrl,
    cnbUrl,
    githubUrl,
    filename: typeof rec.filename === "string" && rec.filename.trim() ? rec.filename.trim() : fallback.filename ?? null,
    sha256: safeSha256(rec.sha256),
    sizeBytes: safePositiveBytes(rec.sizeBytes),
  };
}

function parseManifestAsset(
  raw: unknown,
  fallback: AssetLinks,
  cnbPrefix: string,
  ghPrefixes: readonly string[],
): AssetLinks {
  if (!raw || typeof raw !== "object") return fallback;
  const rec = raw as {
    filename?: unknown;
    sizeBytes?: unknown;
    sha256?: unknown;
    urls?: unknown;
  };
  const urls = Array.isArray(rec.urls) ? rec.urls : [];
  let cnbUrl: string | null = null;
  let githubUrl: string | null = null;
  for (const item of urls) {
    if (!cnbUrl) cnbUrl = safePrefix(item, [cnbPrefix]);
    if (!githubUrl) githubUrl = safePrefix(item, ghPrefixes);
  }
  const resolvedGithub = githubUrl ?? fallback.githubUrl;
  return {
    primaryUrl: cnbUrl ?? resolvedGithub,
    cnbUrl,
    githubUrl: resolvedGithub,
    filename: typeof rec.filename === "string" && rec.filename.trim() ? rec.filename.trim() : fallback.filename ?? null,
    sha256: safeSha256(rec.sha256),
    sizeBytes: safePositiveBytes(rec.sizeBytes),
  };
}

function parsePluginLatest(raw: unknown): LatestPluginReleaseInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as {
    version?: unknown;
    pubDate?: unknown;
    prerelease?: unknown;
    notes?: unknown;
    releaseUrl?: unknown;
    links?: Record<string, unknown>;
  };
  const version = normalizeVersion(rec.version);
  if (!version || !rec.links || typeof rec.links !== "object") return null;
  const ghPrefixes = [GH_PS_PREFIX, GH_PS_LATEST];
  const isBeta = rec.prerelease === true || version.includes("-");
  const releaseUrl = safePrefix(rec.releaseUrl, [`https://github.com/${PS_REPO}/releases`]);
  return {
    version,
    pubDate: typeof rec.pubDate === "string" ? rec.pubDate : null,
    channel: isBeta ? "beta" : "stable",
    notes: typeof rec.notes === "string" && rec.notes.trim() ? rec.notes.trim() : null,
    releaseUrl,
    links: {
      windowsUniversal: parseAssetLinks(
        rec.links.windowsUniversal,
        FALLBACK_PLUGIN_LINKS.windowsUniversal,
        CNB_PS_PREFIX,
        ghPrefixes,
      ),
      windowsX64: parseAssetLinks(rec.links.windowsX64, FALLBACK_PLUGIN_LINKS.windowsX64, CNB_PS_PREFIX, ghPrefixes),
      windowsArm64: parseAssetLinks(rec.links.windowsArm64, FALLBACK_PLUGIN_LINKS.windowsArm64, CNB_PS_PREFIX, ghPrefixes),
      macosArm64: parseAssetLinks(rec.links.macosArm64, FALLBACK_PLUGIN_LINKS.macosArm64, CNB_PS_PREFIX, ghPrefixes),
      ccx: parseAssetLinks(rec.links.ccx, FALLBACK_PLUGIN_LINKS.ccx, CNB_PS_PREFIX, ghPrefixes),
      zip: parseAssetLinks(rec.links.zip, FALLBACK_PLUGIN_LINKS.zip, CNB_PS_PREFIX, ghPrefixes),
    },
  };
}

function parsePluginUpdateManifest(raw: unknown): LatestPluginReleaseInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const envelope = raw as {
    formatVersion?: unknown;
    keyId?: unknown;
    payload?: unknown;
  };
  if (
    envelope.formatVersion !== 1 ||
    envelope.keyId !== EXPECTED_UPDATER_KEY_ID ||
    typeof envelope.payload !== "string"
  ) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(envelope.payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const channels = (parsed as { channels?: { stable?: unknown; beta?: unknown } }).channels;
  if (!channels || typeof channels !== "object") return null;

  // Prefer stable; gracefully fall back to beta preview when no stable release is published yet.
  const stableEntry = channels.stable && typeof channels.stable === "object" ? channels.stable : null;
  const betaEntry = channels.beta && typeof channels.beta === "object" ? channels.beta : null;
  const entry = (stableEntry ?? betaEntry) as {
    version?: unknown;
    pubDate?: unknown;
    prerelease?: unknown;
    notes?: unknown;
    releaseUrl?: unknown;
    assets?: Record<string, unknown>;
  } | null;
  if (!entry) return null;

  const version = normalizeVersion(entry.version);
  if (!version || !entry.assets || typeof entry.assets !== "object") return null;

  const ghPrefixes = [GH_PS_PREFIX, GH_PS_LATEST];
  const isBeta = !stableEntry || entry.prerelease === true || version.includes("-");
  const releaseUrl = safePrefix(entry.releaseUrl, [`https://github.com/${PS_REPO}/releases`]);
  return {
    version,
    pubDate: typeof entry.pubDate === "string" ? entry.pubDate : null,
    channel: isBeta ? "beta" : "stable",
    notes: typeof entry.notes === "string" && entry.notes.trim() ? entry.notes.trim() : null,
    releaseUrl,
    links: {
      windowsUniversal: parseManifestAsset(
        entry.assets["windows-universal"],
        FALLBACK_PLUGIN_LINKS.windowsUniversal,
        CNB_PS_PREFIX,
        ghPrefixes,
      ),
      windowsX64: parseManifestAsset(entry.assets["windows-x86_64"], FALLBACK_PLUGIN_LINKS.windowsX64, CNB_PS_PREFIX, ghPrefixes),
      windowsArm64: parseManifestAsset(entry.assets["windows-aarch64"], FALLBACK_PLUGIN_LINKS.windowsArm64, CNB_PS_PREFIX, ghPrefixes),
      macosArm64: parseManifestAsset(entry.assets["darwin-aarch64"], FALLBACK_PLUGIN_LINKS.macosArm64, CNB_PS_PREFIX, ghPrefixes),
      ccx: parseManifestAsset(entry.assets.ccx, FALLBACK_PLUGIN_LINKS.ccx, CNB_PS_PREFIX, ghPrefixes),
      zip: parseManifestAsset(entry.assets.zip, FALLBACK_PLUGIN_LINKS.zip, CNB_PS_PREFIX, ghPrefixes),
    },
  };
}

function parseComfyLatest(raw: unknown): LatestComfyReleaseInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as { version?: unknown; pubDate?: unknown; zip?: unknown };
  const version = normalizeVersion(rec.version);
  if (!version) return null;
  return {
    version,
    pubDate: typeof rec.pubDate === "string" ? rec.pubDate : null,
    zip: parseAssetLinks(rec.zip, FALLBACK_COMFY_LINK, CNB_COMFY_PREFIX, [GH_COMFY_PREFIX, GH_COMFY_LATEST]),
  };
}

declare global {
  interface Window {
    __henjiAiPsLatestRelease?: (payload: unknown) => void;
    __henjiComfyLatestRelease?: (payload: unknown) => void;
  }
}

function isProductionSiteOrigin(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname.toLowerCase();
  return (
    host === "henjicc.com" ||
    host === "www.henjicc.com" ||
    host === "henjihenji.com" ||
    host === "www.henjihenji.com"
  );
}

async function fetchSameOriginManifest(signal?: AbortSignal): Promise<LatestPluginReleaseInfo | null> {
  if (!isProductionSiteOrigin() || typeof fetch !== "function" || signal?.aborted) {
    return null;
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), MANIFEST_FETCH_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const res = await fetch(`./update.json?t=${Math.floor(Date.now() / 60_000)}`, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const raw: unknown = await res.json();
    return parsePluginUpdateManifest(raw);
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

function loadJsonp<T>(
  urls: readonly string[],
  callbackName: "__henjiAiPsLatestRelease" | "__henjiComfyLatestRelease",
  parser: (raw: unknown) => T | null,
  signal?: AbortSignal,
): Promise<T | null> {
  if (typeof document === "undefined" || typeof window === "undefined" || signal?.aborted) {
    return Promise.resolve(null);
  }
  const tryOne = (url: string): Promise<T | null> =>
    new Promise((resolve) => {
      let settled = false;
      const script = document.createElement("script");
      const timer = window.setTimeout(() => finish(null), LATEST_SCRIPT_TIMEOUT_MS);

      const cleanup = () => {
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (window[callbackName] === onPayload) {
          delete window[callbackName];
        }
        script.onload = null;
        script.onerror = null;
        script.remove();
      };

      const finish = (result: T | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onAbort = () => finish(null);
      const onPayload = (payload: unknown) => finish(parser(payload));

      window[callbackName] = onPayload;
      signal?.addEventListener("abort", onAbort, { once: true });

      script.async = true;
      script.referrerPolicy = "no-referrer";
      script.src = `${url}?t=${Math.floor(Date.now() / 60_000)}`;
      script.onerror = () => finish(null);
      script.onload = () => finish(null);
      document.head.appendChild(script);
    });

  return (async () => {
    for (const url of urls) {
      if (signal?.aborted) return null;
      const result = await tryOne(url);
      if (result) return result;
    }
    return null;
  })();
}

export async function fetchLatestPluginRelease(
  signal?: AbortSignal,
): Promise<LatestPluginReleaseInfo | null> {
  const fromManifest = await fetchSameOriginManifest(signal);
  if (fromManifest) return fromManifest;

  return loadJsonp(
    [
      `${SITE_ORIGIN_PREFIX}/latest.js`,
      `${CNB_PS_PREFIX}update-manifest/latest.js`,
    ],
    "__henjiAiPsLatestRelease",
    parsePluginLatest,
    signal,
  );
}

export function fetchLatestComfyRelease(
  signal?: AbortSignal,
): Promise<LatestComfyReleaseInfo | null> {
  return loadJsonp(
    [
      `${SITE_ORIGIN_PREFIX}/comfyui-latest.js`,
      `${CNB_COMFY_PREFIX}update-manifest/comfyui-latest.js`,
    ],
    "__henjiComfyLatestRelease",
    parseComfyLatest,
    signal,
  );
}

/** 数量太少时不展示，只保留“Star”入口。 */
const MIN_VISIBLE_STARS = 10;

export async function fetchStarCount(signal?: AbortSignal): Promise<number | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${PS_REPO}`, { signal });
    if (!res.ok) return null;
    const count = ((await res.json()) as { stargazers_count?: unknown }).stargazers_count;
    return typeof count === "number" && count >= MIN_VISIBLE_STARS ? count : null;
  } catch {
    return null;
  }
}

export function detectVisitorPlatform(): "mac" | "win" {
  if (typeof navigator === "undefined") return "win";
  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  if ((/Mac/i.test(ua) || /Mac/i.test(platform)) && !/iPhone|iPad|iPod/i.test(ua)) {
    return "mac";
  }
  return "win";
}

export function formatBytes(bytes: number | null | undefined): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
