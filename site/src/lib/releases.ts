export interface AssetLinks {
  primaryUrl: string;
  cnbUrl: string | null;
  githubUrl: string;
}

export interface PluginDownloadLinks {
  readonly windowsX64: AssetLinks;
  readonly windowsArm64: AssetLinks;
  readonly ccx: AssetLinks;
  readonly zip: AssetLinks;
}

export interface LatestPluginReleaseInfo {
  version: string;
  pubDate: string | null;
  links: PluginDownloadLinks;
}

export interface LatestComfyReleaseInfo {
  version: string;
  pubDate: string | null;
  zip: AssetLinks;
}

const PS_REPO = "henjicc/henji-ai-ps";
const COMFY_REPO = "henjicc/ComfyUI-Henjicc";
const SITE_ORIGIN_PREFIX = "https://henjihenji.com/t/henji-ai-ps";

const CNB_PS_PREFIX = `https://cnb.cool/${PS_REPO}/-/releases/download/`;
const GH_PS_PREFIX = `https://github.com/${PS_REPO}/releases/download/`;
const GH_PS_LATEST = `https://github.com/${PS_REPO}/releases/latest/download/`;

const CNB_COMFY_PREFIX = `https://cnb.cool/${COMFY_REPO}/-/releases/download/`;
const GH_COMFY_PREFIX = `https://github.com/${COMFY_REPO}/releases/download/`;
const GH_COMFY_LATEST = `https://github.com/${COMFY_REPO}/releases/latest/download/`;

const LATEST_SCRIPT_TIMEOUT_MS = 6_000;

export const REPO_LINKS = {
  authorHome: "https://henjihenji.com/",
  bilibili: "https://space.bilibili.com/39337803",
  icpUrl: "https://beian.miit.gov.cn/",
  icpLabel: "苏ICP备2026104281号-1",
  psGithub: `https://github.com/${PS_REPO}`,
  psReleases: `https://github.com/${PS_REPO}/releases`,
  psChangelog: `https://github.com/${PS_REPO}/blob/main/CHANGELOG.md`,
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
    : "1.0.1";

export const FALLBACK_PLUGIN_LINKS: PluginDownloadLinks = {
  windowsX64: {
    primaryUrl: `${GH_PS_LATEST}HenjiAI-PS-windows-x64-installer.exe`,
    cnbUrl: null,
    githubUrl: `${GH_PS_LATEST}HenjiAI-PS-windows-x64-installer.exe`,
  },
  windowsArm64: {
    primaryUrl: `${GH_PS_LATEST}HenjiAI-PS-windows-arm64-installer.exe`,
    cnbUrl: null,
    githubUrl: `${GH_PS_LATEST}HenjiAI-PS-windows-arm64-installer.exe`,
  },
  ccx: {
    primaryUrl: `${GH_PS_LATEST}HenjiAI-PS.ccx`,
    cnbUrl: null,
    githubUrl: `${GH_PS_LATEST}HenjiAI-PS.ccx`,
  },
  zip: {
    primaryUrl: `${GH_PS_LATEST}HenjiAI-PS.zip`,
    cnbUrl: null,
    githubUrl: `${GH_PS_LATEST}HenjiAI-PS.zip`,
  },
};

export const FALLBACK_COMFY_LINK: AssetLinks = {
  primaryUrl: `${GH_COMFY_LATEST}ComfyUI-Henjicc.zip`,
  cnbUrl: null,
  githubUrl: `${GH_COMFY_LATEST}ComfyUI-Henjicc.zip`,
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

function parseAssetLinks(
  raw: unknown,
  fallback: AssetLinks,
  cnbPrefix: string,
  ghPrefixes: readonly string[],
): AssetLinks {
  if (!raw || typeof raw !== "object") return fallback;
  const rec = raw as { primaryUrl?: unknown; cnbUrl?: unknown; githubUrl?: unknown };
  const cnbUrl = safePrefix(rec.cnbUrl, [cnbPrefix]);
  const githubUrl = safePrefix(rec.githubUrl, ghPrefixes) ?? fallback.githubUrl;
  const primaryUrl =
    safePrefix(rec.primaryUrl, [cnbPrefix, ...ghPrefixes]) ?? cnbUrl ?? githubUrl;
  return { primaryUrl, cnbUrl, githubUrl };
}

function parsePluginLatest(raw: unknown): LatestPluginReleaseInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as {
    version?: unknown;
    pubDate?: unknown;
    links?: Record<string, unknown>;
  };
  const version = normalizeVersion(rec.version);
  if (!version || !rec.links || typeof rec.links !== "object") return null;
  const ghPrefixes = [GH_PS_PREFIX, GH_PS_LATEST];
  return {
    version,
    pubDate: typeof rec.pubDate === "string" ? rec.pubDate : null,
    links: {
      windowsX64: parseAssetLinks(rec.links.windowsX64, FALLBACK_PLUGIN_LINKS.windowsX64, CNB_PS_PREFIX, ghPrefixes),
      windowsArm64: parseAssetLinks(rec.links.windowsArm64, FALLBACK_PLUGIN_LINKS.windowsArm64, CNB_PS_PREFIX, ghPrefixes),
      ccx: parseAssetLinks(rec.links.ccx, FALLBACK_PLUGIN_LINKS.ccx, CNB_PS_PREFIX, ghPrefixes),
      zip: parseAssetLinks(rec.links.zip, FALLBACK_PLUGIN_LINKS.zip, CNB_PS_PREFIX, ghPrefixes),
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

export function fetchLatestPluginRelease(signal?: AbortSignal): Promise<LatestPluginReleaseInfo | null> {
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

export function fetchLatestComfyRelease(signal?: AbortSignal): Promise<LatestComfyReleaseInfo | null> {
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

export function detectVisitorPlatform(): "mac" | "win" {
  if (typeof navigator === "undefined") return "win";
  const ua = navigator.userAgent || "";
  if (/Mac/i.test(ua) && !/iPhone|iPad/i.test(ua)) return "mac";
  return "win";
}
