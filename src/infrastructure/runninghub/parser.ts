import {
  isValidRunningHubNumericId,
  type RunningHubEntryKind,
} from "./types";

export interface ParsedRunningHubInputItem {
  readonly raw: string;
  readonly kind: RunningHubEntryKind | "unknown";
  readonly id: string;
}

export interface RunningHubInputParseResult {
  readonly items: ParsedRunningHubInputItem[];
  readonly invalidTokens: string[];
}

const ALLOWED_HOSTS = new Set([
  "runninghub.cn",
  "www.runninghub.cn",
  "runninghub.ai",
  "www.runninghub.ai",
]);

const LOCALE_SEGMENT_RE = /^[a-z]{2}(?:-[a-z]{2,4})?$/i;
const APP_SEGMENTS = new Set(["ai-detail", "ai-app", "webapp"]);
const WORKFLOW_SEGMENTS = new Set(["workflow", "workflows", "workflow-detail"]);

function stripTrailingPunctuation(token: string): string {
  return token.trim().replace(/^[<("'`[\s]+|[>)"'`\]\s.,;!?。，；！？]+$/g, "");
}

function parseSingleUrl(rawUrl: string): ParsedRunningHubInputItem | null {
  const withScheme = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return null;

  const segments = parsed.pathname
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);

  // Strip optional leading language prefix (e.g. /zh/, /en/, /zh-CN/, /en-US/).
  let idx = 0;
  if (segments.length > 1 && LOCALE_SEGMENT_RE.test(segments[0])) {
    idx = 1;
  }

  for (let i = idx; i < segments.length - 1; i += 1) {
    const seg = segments[i].toLowerCase();
    const next = segments[i + 1];
    if (APP_SEGMENTS.has(seg) && isValidRunningHubNumericId(next)) {
      return { raw: rawUrl, kind: "app", id: next };
    }
    if (WORKFLOW_SEGMENTS.has(seg) && isValidRunningHubNumericId(next)) {
      return { raw: rawUrl, kind: "workflow", id: next };
    }
  }

  const webappId = parsed.searchParams.get("webappId")?.trim() ?? "";
  if (isValidRunningHubNumericId(webappId)) {
    return { raw: rawUrl, kind: "app", id: webappId };
  }

  const workflowId = parsed.searchParams.get("workflowId")?.trim() ?? "";
  if (isValidRunningHubNumericId(workflowId)) {
    return { raw: rawUrl, kind: "workflow", id: workflowId };
  }

  return null;
}

function parseSingleToken(rawToken: string): ParsedRunningHubInputItem | null {
  const token = stripTrailingPunctuation(rawToken);
  if (!token) return null;

  // Explicit internal prefix: runninghub:app:<id> / app:<id> / workflow:<id>
  const prefixed = /^(?:runninghub:)?(app|workflow):(\d{6,30})$/i.exec(token);
  if (prefixed) {
    const kind = prefixed[1].toLowerCase() as RunningHubEntryKind;
    return { raw: token, kind, id: prefixed[2] };
  }

  // Pure numeric ID (19-digit Snowflake ID kept strictly as string).
  if (isValidRunningHubNumericId(token)) {
    return { raw: token, kind: "unknown", id: token };
  }

  // URL with or without scheme
  if (
    /^https?:\/\//i.test(token) ||
    /^(?:www\.)?runninghub\.(?:cn|ai)\//i.test(token)
  ) {
    return parseSingleUrl(token);
  }

  return null;
}

/**
 * Parses one or more RunningHub links (cn/ai, optional locale prefix and query params)
 * or raw numeric IDs separated by whitespace, commas, or semicolons.
 */
export function parseRunningHubInput(input: string): RunningHubInputParseResult {
  const rawTokens = input
    .split(/[\r\n,，;；\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);

  const items: ParsedRunningHubInputItem[] = [];
  const invalidTokens: string[] = [];
  const seen = new Set<string>();

  for (const token of rawTokens) {
    const parsed = parseSingleToken(token);
    if (!parsed) {
      invalidTokens.push(token);
      continue;
    }
    const dedupeKey = `${parsed.kind}:${parsed.id}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    items.push(parsed);
  }

  return { items, invalidTokens };
}
