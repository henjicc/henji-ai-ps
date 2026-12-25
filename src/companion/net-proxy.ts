export interface NetProxyConfig {
  proxyBaseUrl: string;
  proxyToken: string;
}

function isExternalHttpUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr, window.location.href);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.origin === window.location.origin) return false;
    if (u.hostname === "mygo.localhost") return false;
    return true;
  } catch {
    return false;
  }
}

function isExternalWsUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return u.protocol === "ws:" || u.protocol === "wss:";
  } catch {
    return false;
  }
}

export function createProxiedFetch(
  nativeFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  cfg: NetProxyConfig,
): typeof fetch {
  const proxyBase = cfg.proxyBaseUrl.replace(/\/+$/, "");
  const proxyEndpoint = `${proxyBase}/proxy`;
  let proxyOrigin = "";
  try {
    proxyOrigin = new URL(proxyBase).origin;
  } catch {
    proxyOrigin = "";
  }

  const isProxyOrigin = (urlStr: string): boolean => {
    if (!proxyOrigin) return urlStr.startsWith(`${proxyBase}/`);
    try {
      return new URL(urlStr, window.location.href).origin === proxyOrigin;
    } catch {
      return false;
    }
  };

  const proxied = async function proxiedFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (!isExternalHttpUrl(rawUrl) || isProxyOrigin(rawUrl)) {
      return nativeFetch(input, init);
    }

    const baseHeaders =
      typeof input === "object" && "headers" in input && input.headers
        ? new Headers(input.headers)
        : new Headers();
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => baseHeaders.set(k, v));
    }
    baseHeaders.set("X-Henji-Proxy-Token", cfg.proxyToken);
    baseHeaders.set("X-Henji-Target-Url", rawUrl);

    const method =
      init?.method ??
      (typeof input === "object" && "method" in input && input.method
        ? input.method
        : "GET");
    const body =
      init?.body !== undefined
        ? init.body
        : typeof input === "object" && "body" in input
          ? (input as Request).body
          : undefined;
    const signal =
      init?.signal ??
      (typeof input === "object" && "signal" in input
        ? (input as Request).signal
        : undefined);

    const resp = await nativeFetch(proxyEndpoint, {
      method,
      headers: baseHeaders,
      body,
      signal,
      // All external URLs share the single /proxy endpoint (keyed by X-Henji-Target-Url
      // header), so browser HTTP caching must be disabled to prevent cross-URL response reuse.
      cache: "no-store",
    });

    // Surface upstream DNS/TCP/TLS transport errors as real Fetch network exceptions
    // (instead of HTTP 502) so SDK endpoint warmup/failover and ComfyUI error classification work.
    const proxyErr = resp.headers.get("x-henji-proxy-error");
    if (proxyErr) {
      const proxyCode = resp.headers.get("x-henji-proxy-error-code") || undefined;
      try {
        await resp.body?.cancel();
      } catch {
        // Ignore body cancel failure on synthetic error response.
      }
      const err = new TypeError(proxyErr) as TypeError & { code?: string };
      if (proxyCode) err.code = proxyCode;
      throw err;
    }

    // Restore the real upstream final URL so redirect SSRF checks in `readImageBytes`
    // inspect the upstream origin rather than 127.0.0.1.
    const finalUrl = resp.headers.get("x-henji-final-url") || rawUrl;
    try {
      Object.defineProperty(resp, "url", {
        value: finalUrl,
        configurable: true,
      });
    } catch {
      // Non-configurable Response.url fallback: wrap only if needed.
    }
    return resp;
  };
  return proxied as unknown as typeof fetch;
}

export function createProxiedWebSocketClass(
  NativeWebSocket: typeof WebSocket,
  cfg: NetProxyConfig,
): typeof WebSocket {
  const wsProxyBase = `${cfg.proxyBaseUrl.replace(/^http/i, "ws").replace(/\/+$/, "")}/ws`;

  return class ProxiedWebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      const targetStr = typeof url === "string" ? url : url.toString();
      if (isExternalWsUrl(targetStr) && !targetStr.startsWith(wsProxyBase)) {
        const proxied = `${wsProxyBase}?token=${encodeURIComponent(cfg.proxyToken)}&target=${encodeURIComponent(targetStr)}`;
        super(proxied, protocols);
      } else {
        super(url, protocols);
      }
    }
  };
}

let activeDesktopNetProxy: NetProxyConfig | null = null;
let nativeHistoryAssetMode = false;

export function setNativeHistoryAssetMode(enabled: boolean): void {
  nativeHistoryAssetMode = enabled;
}

export function isNativeHistoryAssetUrl(url: string): boolean {
  return typeof url === "string" && url.startsWith("henji-asset://history/");
}

export function parseNativeHistoryAssetFile(url: string): string | null {
  if (!isNativeHistoryAssetUrl(url)) return null;
  const rest = url.slice("henji-asset://history/".length);
  const qIdx = rest.search(/[?#]/);
  const rawSegment = (qIdx >= 0 ? rest.slice(0, qIdx) : rest).trim();
  if (!rawSegment || rawSegment.includes("/") || rawSegment.includes("\\")) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment).trim();
  } catch {
    return null;
  }
  if (decoded === "." || decoded === ".." || decoded.includes("..")) {
    return null;
  }
  return /^[a-zA-Z0-9._-]+$/.test(decoded) ? decoded : null;
}

export function getCompanionProxyOrigin(): string | null {
  if (!activeDesktopNetProxy?.proxyBaseUrl) return null;
  try {
    return new URL(activeDesktopNetProxy.proxyBaseUrl).origin;
  } catch {
    return null;
  }
}

export function buildCompanionHistoryAssetUrl(
  fileName: string,
  options: {
    maxEdge?: number;
    expectedWidth?: number;
    expectedHeight?: number;
  } = {},
): string | null {
  const cleanName = fileName.trim();
  if (!cleanName || !/^[a-zA-Z0-9._-]+$/.test(cleanName)) return null;

  if (nativeHistoryAssetMode) {
    const params = new URLSearchParams();
    if (
      typeof options.maxEdge === "number" &&
      Number.isFinite(options.maxEdge) &&
      options.maxEdge > 0
    ) {
      params.set("maxEdge", String(Math.round(options.maxEdge)));
    }
    if (
      typeof options.expectedWidth === "number" &&
      options.expectedWidth > 0 &&
      typeof options.expectedHeight === "number" &&
      options.expectedHeight > 0
    ) {
      params.set("expectedW", String(Math.round(options.expectedWidth)));
      params.set("expectedH", String(Math.round(options.expectedHeight)));
    }
    const qs = params.toString();
    return `henji-asset://history/${encodeURIComponent(cleanName)}${qs ? `?${qs}` : ""}`;
  }

  if (!activeDesktopNetProxy?.proxyBaseUrl || !activeDesktopNetProxy.proxyToken) {
    return null;
  }
  const base = activeDesktopNetProxy.proxyBaseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({
    token: activeDesktopNetProxy.proxyToken,
    file: cleanName,
  });
  if (
    typeof options.maxEdge === "number" &&
    Number.isFinite(options.maxEdge) &&
    options.maxEdge > 0
  ) {
    params.set("maxEdge", String(Math.round(options.maxEdge)));
  }
  if (
    typeof options.expectedWidth === "number" &&
    options.expectedWidth > 0 &&
    typeof options.expectedHeight === "number" &&
    options.expectedHeight > 0
  ) {
    params.set("expectedW", String(Math.round(options.expectedWidth)));
    params.set("expectedH", String(Math.round(options.expectedHeight)));
  }
  return `${base}/local-asset?${params.toString()}`;
}

export function installDesktopNetProxy(cfg: NetProxyConfig): void {
  if (!cfg.proxyBaseUrl || !cfg.proxyToken) return;
  activeDesktopNetProxy = {
    proxyBaseUrl: cfg.proxyBaseUrl,
    proxyToken: cfg.proxyToken,
  };
  const nativeFetch = globalThis.fetch.bind(globalThis) as (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
  globalThis.fetch = createProxiedFetch(nativeFetch, cfg);
  if (typeof globalThis.WebSocket === "function") {
    globalThis.WebSocket = createProxiedWebSocketClass(
      globalThis.WebSocket,
      cfg,
    );
  }
}
