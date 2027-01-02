import { ModelManager } from "../../core/models/model-manager";
import type { Model } from "../../core/types";
import { t } from "../../i18n";
import { sanitizeLogValue } from "../ai-sdk/logger";
import * as storage from "../storage";
import { RunningHubGenerationBridge } from "./bridge";
import { RunningHubClient } from "./client";
import { RunningHubError } from "./errors";
import { compileRunningHubEntryToModel } from "./mapper";
import {
  parseRunningHubInput,
  type ParsedRunningHubInputItem,
} from "./parser";
import { RunningHubEntryRepository } from "./repository";
import {
  normalizeRunningHubSite,
  parseRunningHubModelId,
  RUNNINGHUB_PROVIDER_ID,
  toRunningHubEntryKey,
  type RunningHubBalanceResult,
  type RunningHubEntryKind,
  type RunningHubEntrySummary,
  type RunningHubSite,
  type RunningHubStateResult,
  type RunningHubStoredEntry,
} from "./types";

let defaultClient: RunningHubClient | null = null;
let defaultRepository: RunningHubEntryRepository | null = null;
let defaultBridge: RunningHubGenerationBridge | null = null;
let cachedEntries: RunningHubStoredEntry[] = [];

export function getDefaultRunningHubClient(): RunningHubClient {
  if (!defaultClient) {
    defaultClient = new RunningHubClient();
  }
  return defaultClient;
}

export function getDefaultRunningHubRepository(): RunningHubEntryRepository {
  if (!defaultRepository) {
    defaultRepository = new RunningHubEntryRepository();
  }
  return defaultRepository;
}

export function getDefaultRunningHubGenerationBridge(): RunningHubGenerationBridge {
  if (!defaultBridge) {
    defaultBridge = new RunningHubGenerationBridge({
      client: getDefaultRunningHubClient(),
    });
  }
  return defaultBridge;
}

/** Test-only injection seam for deterministic unit tests. */
export function configureRunningHubRuntimeForTests(overrides: {
  client?: RunningHubClient | null;
  repository?: RunningHubEntryRepository | null;
  bridge?: RunningHubGenerationBridge | null;
  entries?: RunningHubStoredEntry[];
}): void {
  if ("client" in overrides) defaultClient = overrides.client ?? null;
  if ("repository" in overrides)
    defaultRepository = overrides.repository ?? null;
  if ("bridge" in overrides) defaultBridge = overrides.bridge ?? null;
  if ("entries" in overrides) cachedEntries = [...(overrides.entries ?? [])];
}

export function resetRunningHubRuntimeForTests(): void {
  defaultClient = null;
  defaultRepository = null;
  defaultBridge = null;
  cachedEntries = [];
  ModelManager.clearDynamicModels(RUNNINGHUB_PROVIDER_ID);
}

export function serializeRunningHubEntries(
  entries: readonly RunningHubStoredEntry[],
): RunningHubEntrySummary[] {
  return entries.map((entry) => ({
    key: entry.key,
    kind: entry.kind,
    id: entry.id,
    name: entry.name,
    enabled: entry.enabled,
    ...(entry.error ? { error: entry.error } : {}),
  }));
}

/** Compiles enabled cached entries into `ModelManager` dynamic models (zero network). */
export function syncRunningHubModelsToManager(): Model[] {
  const models = cachedEntries
    .filter((entry) => entry.enabled)
    .map((entry) => compileRunningHubEntryToModel(entry));
  ModelManager.setDynamicModels(RUNNINGHUB_PROVIDER_ID, models);
  return models;
}

/** Boot-time offline hydration from local storage. */
export async function hydrateRunningHubEntries(): Promise<
  RunningHubStoredEntry[]
> {
  try {
    cachedEntries = await getDefaultRunningHubRepository().list();
  } catch (error) {
    console.warn(
      "[RunningHub] Local entry hydration failed:",
      sanitizeLogValue(error),
    );
    cachedEntries = [];
  }
  syncRunningHubModelsToManager();
  return [...cachedEntries];
}

export function getCachedRunningHubEntries(): RunningHubStoredEntry[] {
  return [...cachedEntries];
}

export async function resolveRunningHubEntryByModelId(
  modelId: string,
): Promise<RunningHubStoredEntry | undefined> {
  const parsed = parseRunningHubModelId(modelId);
  if (!parsed) return undefined;
  const cached = cachedEntries.find((entry) => entry.key === parsed.key);
  if (cached) return cached;
  const list = await getDefaultRunningHubRepository().list();
  cachedEntries = list;
  return list.find((entry) => entry.key === parsed.key);
}

export async function buildRunningHubState(
  message?: string,
): Promise<RunningHubStateResult> {
  const site = storage.getRunningHubSite();
  const [cnKey, intlKey, entries] = await Promise.all([
    storage.getRunningHubApiKey("cn"),
    storage.getRunningHubApiKey("intl"),
    getDefaultRunningHubRepository().list(),
  ]);
  cachedEntries = entries;
  return {
    site,
    keys: {
      cn: cnKey,
      intl: intlKey,
    },
    entries: serializeRunningHubEntries(entries),
    ...(message ? { message } : {}),
  };
}

export async function saveRunningHubSiteAndRefresh(
  rawSite: unknown,
): Promise<RunningHubStateResult> {
  storage.setRunningHubSite(normalizeRunningHubSite(rawSite));
  syncRunningHubModelsToManager();
  ModelManager.handleProviderAvailabilityChange();
  return buildRunningHubState();
}

export async function saveRunningHubKeyAndRefresh(
  rawSite: unknown,
  rawKey: string,
): Promise<RunningHubStateResult> {
  const site = normalizeRunningHubSite(rawSite);
  const hadKeyBefore = Boolean((await storage.getRunningHubApiKey(site)).trim());
  await storage.saveRunningHubApiKey(site, rawKey);
  const hasKeyNow = Boolean(rawKey.trim());
  if (hasKeyNow && !hadKeyBefore) {
    storage.setProviderEnabled(RUNNINGHUB_PROVIDER_ID, true);
  }
  syncRunningHubModelsToManager();
  ModelManager.handleProviderAvailabilityChange();
  return buildRunningHubState();
}

async function fetchEntryMetadata(
  site: RunningHubSite,
  apiKey: string,
  kind: RunningHubEntryKind,
  id: string,
  existing?: RunningHubStoredEntry,
): Promise<RunningHubStoredEntry> {
  const client = getDefaultRunningHubClient();
  const fetchedAt = new Date().toISOString();

  if (kind === "app") {
    const demo = await client.getWebAppDemo(site, apiKey, id);
    return {
      key: toRunningHubEntryKey("app", id),
      kind: "app",
      id,
      name: demo.webappName,
      enabled: existing?.enabled ?? true,
      fetchedAt,
      fetchedSite: site,
      accessEncrypted: demo.accessEncrypted,
      appNodeInfoList: demo.nodeInfoList,
    };
  }

  const wf = await client.getWorkflowApiJson(site, apiKey, id);
  return {
    key: toRunningHubEntryKey("workflow", id),
    kind: "workflow",
    id,
    name: wf.name || existing?.name || `Workflow ${id.slice(-6)}`,
    enabled: existing?.enabled ?? true,
    fetchedAt,
    fetchedSite: site,
    workflowPrompt: wf.prompt,
  };
}

async function resolveUnknownEntryMetadata(
  site: RunningHubSite,
  apiKey: string,
  id: string,
  existingByKey: ReadonlyMap<string, RunningHubStoredEntry>,
): Promise<RunningHubStoredEntry> {
  try {
    return await fetchEntryMetadata(
      site,
      apiKey,
      "app",
      id,
      existingByKey.get(toRunningHubEntryKey("app", id)),
    );
  } catch (error) {
    // Only fall back to workflow lookup when RunningHub explicitly reports app not found.
    const isExplicitAppNotFound =
      error instanceof RunningHubError && error.kind === "app_not_found";
    if (!isExplicitAppNotFound) {
      throw error;
    }
    return fetchEntryMetadata(
      site,
      apiKey,
      "workflow",
      id,
      existingByKey.get(toRunningHubEntryKey("workflow", id)),
    );
  }
}

export async function addRunningHubEntriesFromInput(
  input: string,
): Promise<RunningHubStateResult> {
  const parsed = parseRunningHubInput(input);
  if (parsed.items.length === 0) {
    throw new RunningHubError("invalid_input", t("rh_error_invalid_input"));
  }

  const site = storage.getRunningHubSite();
  const apiKey = (await storage.getRunningHubApiKey(site)).trim();
  if (!apiKey) {
    throw new RunningHubError("missing_key", t("rh_error_missing_key"), {
      site,
    });
  }

  const repo = getDefaultRunningHubRepository();
  const existingList = await repo.list();
  const existingByKey = new Map(existingList.map((e) => [e.key, e]));

  const succeeded: RunningHubStoredEntry[] = [];
  const failures: string[] = [];

  if (parsed.invalidTokens.length > 0) {
    failures.push(...parsed.invalidTokens.map((tok) => `${tok}: ${t("rh_error_invalid_input")}`));
  }

  const resolveItem = async (item: ParsedRunningHubInputItem) => {
    try {
      const entry =
        item.kind === "unknown"
          ? await resolveUnknownEntryMetadata(site, apiKey, item.id, existingByKey)
          : await fetchEntryMetadata(
              site,
              apiKey,
              item.kind,
              item.id,
              existingByKey.get(toRunningHubEntryKey(item.kind, item.id)),
            );
      succeeded.push(entry);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      failures.push(`${item.id}: ${msg}`);
    }
  };

  for (const item of parsed.items) {
    await resolveItem(item);
  }

  if (succeeded.length > 0) {
    cachedEntries = await repo.upsertMany(succeeded);
    syncRunningHubModelsToManager();
    ModelManager.handleProviderAvailabilityChange();
  }

  if (succeeded.length === 0 && failures.length > 0) {
    throw new RunningHubError("api_error", failures[0], { site });
  }

  const message =
    failures.length > 0
      ? t("rh_add_partial_failed", { detail: failures.join("; ") })
      : undefined;

  return buildRunningHubState(message);
}

export async function removeRunningHubEntry(
  key: string,
): Promise<RunningHubStateResult> {
  const repo = getDefaultRunningHubRepository();
  cachedEntries = await repo.remove(key.trim());
  syncRunningHubModelsToManager();
  ModelManager.handleProviderAvailabilityChange();
  return buildRunningHubState();
}

export async function toggleRunningHubEntry(
  key: string,
  enabled: boolean,
): Promise<RunningHubStateResult> {
  const repo = getDefaultRunningHubRepository();
  cachedEntries = await repo.setEnabled(key.trim(), enabled);
  syncRunningHubModelsToManager();
  ModelManager.handleProviderAvailabilityChange();
  return buildRunningHubState();
}

export async function refreshRunningHubEntries(
  targetKey?: string,
): Promise<RunningHubStateResult> {
  const site = storage.getRunningHubSite();
  const apiKey = (await storage.getRunningHubApiKey(site)).trim();
  if (!apiKey) {
    throw new RunningHubError("missing_key", t("rh_error_missing_key"), {
      site,
    });
  }

  const repo = getDefaultRunningHubRepository();
  const current = await repo.list();
  const cleanKey = targetKey?.trim() || "";
  const targets = cleanKey
    ? current.filter((entry) => entry.key === cleanKey)
    : current;

  if (targets.length === 0) {
    return buildRunningHubState();
  }

  const updated: RunningHubStoredEntry[] = [];
  for (const entry of targets) {
    try {
      const fresh = await fetchEntryMetadata(
        site,
        apiKey,
        entry.kind,
        entry.id,
        entry,
      );
      updated.push(fresh);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // Preserve cached schema so offline / site-switch listing still works.
      updated.push({
        ...entry,
        error: msg,
      });
    }
  }

  cachedEntries = await repo.upsertMany(updated);
  syncRunningHubModelsToManager();
  ModelManager.handleProviderAvailabilityChange();
  return buildRunningHubState();
}

export async function fetchRunningHubBalance(): Promise<RunningHubBalanceResult> {
  const site = storage.getRunningHubSite();
  const apiKey = (await storage.getRunningHubApiKey(site)).trim();
  if (!apiKey) {
    throw new RunningHubError("missing_key", t("rh_error_missing_key"), {
      site,
    });
  }
  return getDefaultRunningHubClient().getAccountStatus(site, apiKey);
}
