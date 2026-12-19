import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildApiMartEndpoints,
  buildGrsaiEndpoints,
  resetApiMartEndpointPreference,
  resetGrsaiEndpointPreference,
} from "@henjicc/ai-sdk/providers";

import {
  resetProviderEndpointWarmupState,
  warmConfiguredProviderEndpoints,
  warmProviderEndpointIfConfigured,
} from "./endpoint-warmup";

describe("provider endpoint warmup (APIMart / Grsai)", () => {
  beforeEach(() => {
    resetProviderEndpointWarmupState();
    resetApiMartEndpointPreference();
    resetGrsaiEndpointPreference();
  });

  it("skips network probes when providers are disabled or have no API key", async () => {
    const fetcher = vi.fn();

    await warmConfiguredProviderEndpoints({
      fetcher,
      isProviderEnabled: (id) => id === "apimart",
      readApiKey: async () => "",
    });
    await warmConfiguredProviderEndpoints({
      fetcher,
      isProviderEnabled: () => false,
      readApiKey: async () => "sk-test",
    });

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("switches APIMart preferred endpoint to the first reachable domestic mirror", async () => {
    const calledUrls: string[] = [];
    const fetcher = vi.fn(async (url: string) => {
      calledUrls.push(url);
      if (url.startsWith("https://api.apimart.ai")) {
        throw new TypeError("Failed to fetch");
      }
      return new Response(null, { status: 401 });
    });

    const reached = await warmProviderEndpointIfConfigured("apimart", {
      fetcher,
      isProviderEnabled: () => true,
      readApiKey: async () => "sk-apimart-key",
    });

    expect(reached).toBe(true);
    expect(calledUrls).toEqual([
      "https://api.apimart.ai/v1/balance",
      "https://api.apib.ai/v1/balance",
    ]);
    expect(buildApiMartEndpoints("/v1/images/generations")[0]).toBe(
      "https://api.apib.ai/v1/images/generations",
    );

    // Subsequent calls in the same session reuse the cached preference without re-probing.
    const reachedAgain = await warmProviderEndpointIfConfigured("apimart", {
      fetcher,
      isProviderEnabled: () => true,
      readApiKey: async () => "sk-apimart-key",
    });
    expect(reachedAgain).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("warms Grsai domestic endpoint when primary host is unreachable", async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.startsWith("https://grsaiapi.com")) {
        throw new TypeError("Failed to fetch");
      }
      return new Response(null, { status: 400 });
    });

    await warmConfiguredProviderEndpoints({
      fetcher,
      isProviderEnabled: (id) => id === "grsai",
      readApiKey: async (id) => (id === "grsai" ? "grsai-key" : ""),
    });

    expect(buildGrsaiEndpoints("/v1/draw/nano-banana")[0]).toBe(
      "https://grsai.dakka.com.cn/v1/draw/nano-banana",
    );
  });

  it("ignores non-warmable providers and enforces cooldown after offline failure", async () => {
    let clock = 1_000;
    const fetcher = vi.fn(async () => {
      throw new TypeError("offline");
    });

    const unrelated = await warmProviderEndpointIfConfigured("fal", {
      fetcher,
      isProviderEnabled: () => true,
      readApiKey: async () => "fal-key",
    });
    expect(unrelated).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();

    const first = await warmProviderEndpointIfConfigured("apimart", {
      fetcher,
      isProviderEnabled: () => true,
      readApiKey: async () => "sk-key",
      now: () => clock,
    });
    expect(first).toBe(false);
    const probesAfterFirst = fetcher.mock.calls.length;
    expect(probesAfterFirst).toBe(4);

    // Within cooldown window: does not re-probe.
    clock += 5_000;
    await warmProviderEndpointIfConfigured("apimart", {
      fetcher,
      isProviderEnabled: () => true,
      readApiKey: async () => "sk-key",
      now: () => clock,
    });
    expect(fetcher).toHaveBeenCalledTimes(probesAfterFirst);

    // After cooldown expires: retries once.
    clock += 31_000;
    await warmProviderEndpointIfConfigured("apimart", {
      fetcher,
      isProviderEnabled: () => true,
      readApiKey: async () => "sk-key",
      now: () => clock,
    });
    expect(fetcher).toHaveBeenCalledTimes(probesAfterFirst * 2);
  });
});
