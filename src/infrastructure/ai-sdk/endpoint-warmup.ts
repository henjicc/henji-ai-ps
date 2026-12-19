import {
  warmApiMartEndpointPreference,
  warmGrsaiEndpointPreference,
} from "@henjicc/ai-sdk/providers";
import type { Transport } from "@henjicc/ai-sdk/runtime";

import { getUnifiedProviderApiKey, isProviderEnabled } from "../storage";
import { createUxpTransport, type UxpFetch } from "./runtime";

export type WarmableProviderId = "apimart" | "grsai";

const WARMABLE_PROVIDERS: readonly WarmableProviderId[] = ["apimart", "grsai"];
const FAILED_RETRY_COOLDOWN_MS = 30_000;

export interface EndpointWarmupDependencies {
  fetcher?: UxpFetch;
  isProviderEnabled?: (providerId: string) => boolean;
  readApiKey?: (providerId: string) => Promise<string | null | undefined>;
  now?: () => number;
}

const warmedProviders = new Set<WarmableProviderId>();
const inFlightWarmups = new Map<WarmableProviderId, Promise<boolean>>();
const lastFailedAt = new Map<WarmableProviderId, number>();

function isWarmableProviderId(id: string): id is WarmableProviderId {
  return id === "apimart" || id === "grsai";
}

function defaultFetcher(url: string, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(url, init);
}

async function runSdkWarmup(
  providerId: WarmableProviderId,
  transport: Transport,
): Promise<boolean> {
  let reached = false;
  const observedTransport: Transport = {
    async fetch(url, init) {
      const response = await transport.fetch(url, init);
      reached = true;
      return response;
    },
  };

  if (providerId === "apimart") {
    await warmApiMartEndpointPreference(observedTransport);
  } else {
    await warmGrsaiEndpointPreference(observedTransport);
  }
  return reached;
}

/**
 * Probe and warm up the preferred reachable endpoint for a single multi-endpoint
 * provider (`apimart` or `grsai`) when it is enabled and has an API key configured.
 * Never throws or blocks callers; caches session reachability to avoid repeated probes.
 */
export async function warmProviderEndpointIfConfigured(
  rawProviderId: string,
  deps: EndpointWarmupDependencies = {},
): Promise<boolean> {
  const providerId = rawProviderId.trim().toLowerCase();
  if (!isWarmableProviderId(providerId)) return false;

  const checkEnabled = deps.isProviderEnabled ?? isProviderEnabled;
  if (!checkEnabled(providerId)) return false;

  const readKey = deps.readApiKey ?? getUnifiedProviderApiKey;
  let apiKey: string | null | undefined;
  try {
    apiKey = await readKey(providerId);
  } catch {
    return false;
  }
  if (!apiKey?.trim()) return false;

  if (warmedProviders.has(providerId)) return true;

  const existing = inFlightWarmups.get(providerId);
  if (existing) return existing;

  const now = deps.now ?? Date.now;
  const failedTs = lastFailedAt.get(providerId);
  if (failedTs !== undefined && now() - failedTs < FAILED_RETRY_COOLDOWN_MS) {
    return false;
  }

  const transport = createUxpTransport(deps.fetcher ?? defaultFetcher);
  const task = runSdkWarmup(providerId, transport)
    .then((reached) => {
      if (reached) {
        warmedProviders.add(providerId);
        lastFailedAt.delete(providerId);
      } else {
        lastFailedAt.set(providerId, now());
      }
      return reached;
    })
    .catch(() => {
      lastFailedAt.set(providerId, now());
      return false;
    })
    .finally(() => {
      if (inFlightWarmups.get(providerId) === task) {
        inFlightWarmups.delete(providerId);
      }
    });

  inFlightWarmups.set(providerId, task);
  return task;
}

/**
 * Background startup warmup for all configured multi-endpoint providers
 * (`apimart`, `grsai`). Mirrors desktop app behavior so domestic users do not
 * hit an unreachable primary host on their first generation request.
 */
export async function warmConfiguredProviderEndpoints(
  deps: EndpointWarmupDependencies = {},
): Promise<void> {
  await Promise.all(
    WARMABLE_PROVIDERS.map((providerId) =>
      warmProviderEndpointIfConfigured(providerId, deps),
    ),
  );
}

/** Reset internal session warmup cache (intended for unit tests). */
export function resetProviderEndpointWarmupState(): void {
  warmedProviders.clear();
  inFlightWarmups.clear();
  lastFailedAt.clear();
}
