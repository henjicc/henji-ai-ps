import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProviderNodeRegistry,
  createTimedHttpProbe,
  selectFastestProviderNode,
  type ProviderNodeConfig,
  type ProviderNodeProbe,
} from "./provider-node-selector";

const config: ProviderNodeConfig = {
  id: "example",
  defaultBaseUrl: "https://default.example.com",
  baseUrls: [
    "https://default.example.com",
    "https://fast.example.com",
    "https://blocked.example.com",
  ],
  probePath: "/health",
};

describe("provider node selection", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("selects the reachable node with the lowest latency", async () => {
    const probe: ProviderNodeProbe = vi.fn(async (baseUrl) => {
      if (baseUrl.includes("blocked")) return null;
      return baseUrl.includes("fast") ? 18 : 52;
    });

    await expect(selectFastestProviderNode(config, probe)).resolves.toEqual({
      baseUrl: "https://fast.example.com",
      latencyMs: 18,
      usedFallback: false,
    });
  });

  it("falls back to the default node when all probes fail", async () => {
    const probe: ProviderNodeProbe = vi.fn(async () => null);

    await expect(selectFastestProviderNode(config, probe)).resolves.toEqual({
      baseUrl: "https://default.example.com",
      latencyMs: null,
      usedFallback: true,
    });
  });

  it("runs detection only once for concurrent and later resolutions", async () => {
    const probe: ProviderNodeProbe = vi.fn(async (baseUrl) =>
      baseUrl.includes("fast") ? 10 : 20,
    );
    const registry = new ProviderNodeRegistry({ example: config }, probe);

    await expect(
      Promise.all([
        registry.resolve("example"),
        registry.resolve("example"),
        registry.initialize(),
      ]),
    ).resolves.toEqual([
      "https://fast.example.com",
      "https://fast.example.com",
      undefined,
    ]);
    await expect(registry.resolve("example")).resolves.toBe(
      "https://fast.example.com",
    );
    expect(probe).toHaveBeenCalledTimes(config.baseUrls.length);
  });

  it("treats a probe that exceeds the timeout as unavailable", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(() => new Promise<Response>(() => undefined));
    const probe = createTimedHttpProbe(fetcher, 100);
    const result = probe("https://slow.example.com", "/health");

    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toBeNull();
  });
});
