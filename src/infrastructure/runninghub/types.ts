import type { ComfyApiPrompt } from "../../core/types/comfyui";

export const RUNNINGHUB_PROVIDER_ID = "runninghub" as const;
export const RUNNINGHUB_INTL_CREDENTIAL_ID = "runninghub-intl" as const;
export const RUNNINGHUB_SITE_PREF_KEY = "runninghub_site" as const;
export const RUNNINGHUB_MODEL_ID_PREFIX = "runninghub:" as const;
export const RUNNINGHUB_STORE_SCHEMA_VERSION = 1 as const;
export const RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID = "rh_instance_type" as const;

export type RunningHubSite = "cn" | "intl";
export type RunningHubEntryKind = "app" | "workflow";
export type RunningHubInstanceType = "default" | "plus" | "ultra";
export type RunningHubSubmitInstanceType = "plus" | "ultra";

export interface RunningHubSiteMeta {
  readonly id: RunningHubSite;
  readonly origin: string;
  readonly host: string;
  readonly apiKeyUrl: string;
}

export const RUNNINGHUB_SITES: Readonly<
  Record<RunningHubSite, RunningHubSiteMeta>
> = {
  cn: {
    id: "cn",
    origin: "https://www.runninghub.cn",
    host: "www.runninghub.cn",
    apiKeyUrl: "https://www.runninghub.cn/enterprise-api/consumerApi",
  },
  intl: {
    id: "intl",
    origin: "https://www.runninghub.ai",
    host: "www.runninghub.ai",
    apiKeyUrl: "https://www.runninghub.ai/enterprise-api/consumerApi",
  },
};

export function normalizeRunningHubSite(value: unknown): RunningHubSite {
  return value === "intl" ? "intl" : "cn";
}

export function getRunningHubSiteMeta(site: RunningHubSite): RunningHubSiteMeta {
  return RUNNINGHUB_SITES[site];
}

export function runningHubCredentialProviderId(
  site: RunningHubSite,
): typeof RUNNINGHUB_PROVIDER_ID | typeof RUNNINGHUB_INTL_CREDENTIAL_ID {
  return site === "intl"
    ? RUNNINGHUB_INTL_CREDENTIAL_ID
    : RUNNINGHUB_PROVIDER_ID;
}

const VALID_RUNNINGHUB_ID_RE = /^\d{6,30}$/;

export function isValidRunningHubNumericId(raw: string): boolean {
  return VALID_RUNNINGHUB_ID_RE.test(raw);
}

export function toRunningHubEntryKey(
  kind: RunningHubEntryKind,
  id: string,
): string {
  return `${kind}:${id}`;
}

export function toRunningHubModelId(
  kind: RunningHubEntryKind,
  id: string,
): string {
  return `${RUNNINGHUB_MODEL_ID_PREFIX}${kind}:${id}`;
}

export interface ParsedRunningHubIdentity {
  readonly kind: RunningHubEntryKind;
  readonly id: string;
  readonly key: string;
  readonly modelId: string;
}

export function parseRunningHubEntryKey(
  key: string | undefined,
): ParsedRunningHubIdentity | null {
  if (typeof key !== "string") return null;
  const trimmed = key.trim();
  const sep = trimmed.indexOf(":");
  if (sep <= 0) return null;
  const kindRaw = trimmed.slice(0, sep);
  const id = trimmed.slice(sep + 1).trim();
  if ((kindRaw !== "app" && kindRaw !== "workflow") || !isValidRunningHubNumericId(id)) {
    return null;
  }
  return {
    kind: kindRaw,
    id,
    key: toRunningHubEntryKey(kindRaw, id),
    modelId: toRunningHubModelId(kindRaw, id),
  };
}

export function parseRunningHubModelId(
  modelId: string | undefined,
): ParsedRunningHubIdentity | null {
  if (typeof modelId !== "string") return null;
  const trimmed = modelId.trim();
  if (!trimmed.startsWith(RUNNINGHUB_MODEL_ID_PREFIX)) return null;
  return parseRunningHubEntryKey(trimmed.slice(RUNNINGHUB_MODEL_ID_PREFIX.length));
}

export function isRunningHubModelId(modelId: string | undefined): boolean {
  return parseRunningHubModelId(modelId) !== null;
}

export interface RunningHubNodeInfo {
  nodeId: string;
  nodeName?: string;
  fieldName: string;
  fieldValue: string;
  fieldData?: string;
  fieldType?: string;
  description?: string;
  descriptionEn?: string;
}

export interface RunningHubSubmitNodeInfo {
  nodeId: string;
  fieldName: string;
  fieldValue: string;
}

export interface RunningHubStoredEntry {
  key: string;
  kind: RunningHubEntryKind;
  id: string;
  name: string;
  enabled: boolean;
  error?: string;
  fetchedAt?: string;
  fetchedSite?: RunningHubSite;
  accessEncrypted?: boolean;
  appNodeInfoList?: RunningHubNodeInfo[];
  workflowPrompt?: ComfyApiPrompt;
}

export interface RunningHubEntrySummary {
  key: string;
  kind: RunningHubEntryKind;
  id: string;
  name: string;
  enabled: boolean;
  error?: string;
}

export interface RunningHubStateResult {
  site: RunningHubSite;
  keys: {
    cn: string;
    intl: string;
  };
  entries: RunningHubEntrySummary[];
  message?: string;
}

export interface RunningHubBalanceResult {
  site: RunningHubSite;
  points?: string;
  coins?: string;
  money?: string;
  currency?: string;
  runningTasks?: number;
}
