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
  const proxyEndpoint = `${cfg.proxyBaseUrl.replace(/\/+$/, "")}/proxy`;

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

    if (!isExternalHttpUrl(rawUrl) || rawUrl.startsWith(cfg.proxyBaseUrl)) {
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

export function installDesktopNetProxy(cfg: NetProxyConfig): void {
  if (!cfg.proxyBaseUrl || !cfg.proxyToken) return;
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
