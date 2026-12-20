import { sanitizeLogValue } from "../ai-sdk/logger";

export type DiagnosticCategory =
  | "capture"
  | "place"
  | "align"
  | "color"
  | "host";

export interface DiagnosticEntry {
  ts: string;
  cat: DiagnosticCategory;
  event: string;
  detail?: Record<string, unknown>;
}

export interface DiagnosticDocumentSummary {
  open: boolean;
  width?: number;
  height?: number;
  mode?: string;
  bitsPerChannel?: number | string;
  isArtboard?: boolean;
  artboardCount?: number;
}

export interface DiagnosticReportMeta {
  pluginVersion: string;
  psVersion?: string;
  uxpVersion?: string;
  platform?: string;
  arch?: string;
  settings: {
    autoAlignment: boolean;
    colorCorrection: boolean;
    editMaskMode: string;
    adjustRatio?: boolean;
  };
  document?: DiagnosticDocumentSummary;
}

export const DIAGNOSTIC_RING_CAPACITY = 100;
const MAX_FIELD_STRING_LENGTH = 160;
const MAX_ARRAY_ITEMS = 12;
const MAX_OBJECT_KEYS = 24;
const MAX_SANITIZE_DEPTH = 4;

const FORBIDDEN_KEY_PATTERN =
  /(?:prompt|document[-_]?name|doc[-_]?name|file[-_]?name|layer[-_]?name|native[-_]?path|file[-_]?path|path|authorization|api[-_]?key|token|secret|password|credential|signature|cookie|base64|image[-_]?url|data[-_]?url)/i;

const URL_QUERY_PATTERN = /\b(https?:\/\/[^\s"'`?#]+)[?#][^\s"'`]+/gi;
const FILE_URI_PATTERN = /\bfile:\/\/[^\s"'`,;)\]}]+/gi;
const WINDOWS_DRIVE_PATH_PATTERN =
  /\b[A-Za-z]:[\\/][^\s"'`<>|*?:,;)\]}]+(?: [^\s"'`<>|*?:,;)\]}]*[\\/][^\s"'`<>|*?:,;)\]}]+)*/g;
const WINDOWS_UNC_PATH_PATTERN =
  /(^|[\s"'`(=])\\\\[^\s"'`<>|*?:,;)\]}]+(?: [^\s"'`<>|*?:,;)\]}]*\\[^\s"'`<>|*?:,;)\]}]+)*/g;
const POSIX_PATH_PATTERN =
  /(^|[\s"'`(=])\/(?:Users|home|Volumes|var|tmp|private|Library|Applications|opt|etc)\/[^\s"'`,;)\]}]*(?: [^\s"'`,;)\]}]*\/[^\s"'`,;)\]}]*)*/gi;
const INLINE_KEY_VALUE_SECRET_PATTERN =
  /\b(api[-_]?key|token|secret|password|authorization)\s*[:=]\s*[^\s,;'"&]+/gi;
const INLINE_API_KEY_TOKEN_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|pk|rk|hf)_[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g;
const INLINE_BASE64_PAYLOAD_PATTERN = /\b[A-Za-z0-9+/]{64,}={0,2}\b/g;
const LONG_BASE64_PAYLOAD_PATTERN = /^[A-Za-z0-9+/]{64,}={0,2}$/;

const ring: Array<DiagnosticEntry | undefined> = new Array(
  DIAGNOSTIC_RING_CAPACITY,
);
let writeHead = 0;
let storedCount = 0;

function truncateField(value: string): string {
  if (value.length <= MAX_FIELD_STRING_LENGTH) return value;
  return `${value.slice(0, MAX_FIELD_STRING_LENGTH - 3)}...`;
}

function scrubString(input: string): string {
  let out = input.replace(/[\r\n]+/g, " ").trim();
  if (!out) return "";

  out = out.replace(URL_QUERY_PATTERN, "$1?[REDACTED]");
  out = out.replace(FILE_URI_PATTERN, "[PATH_REDACTED]");
  out = out.replace(WINDOWS_DRIVE_PATH_PATTERN, "[PATH_REDACTED]");
  out = out.replace(WINDOWS_UNC_PATH_PATTERN, "$1[PATH_REDACTED]");
  out = out.replace(POSIX_PATH_PATTERN, "$1[PATH_REDACTED]");
  out = out.replace(INLINE_KEY_VALUE_SECRET_PATTERN, "$1=[REDACTED]");
  out = out.replace(INLINE_API_KEY_TOKEN_PATTERN, "[REDACTED]");

  if (LONG_BASE64_PAYLOAD_PATTERN.test(out)) {
    return `[BASE64:${out.length} chars]`;
  }
  out = out.replace(
    INLINE_BASE64_PAYLOAD_PATTERN,
    (match) => `[BASE64:${match.length} chars]`,
  );

  return truncateField(out);
}

function scrubSanitizedValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "string") {
    return scrubString(value);
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return "[TRUNCATED]";
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => scrubSanitizedValue(item, depth + 1))
      .filter((item) => item !== undefined);
    if (value.length > MAX_ARRAY_ITEMS) {
      items.push(`...(+${value.length - MAX_ARRAY_ITEMS})`);
    }
    return items;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).slice(
      0,
      MAX_OBJECT_KEYS,
    );
    const out: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      if (item === undefined) continue;
      if (FORBIDDEN_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
        continue;
      }
      const cleaned = scrubSanitizedValue(item, depth + 1);
      if (cleaned !== undefined) {
        out[key] = cleaned;
      }
    }
    return out;
  }
  return scrubString(String(value));
}

function sanitizeDetail(
  detail: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!detail) return undefined;
  const firstPass = sanitizeLogValue(detail);
  const secondPass = scrubSanitizedValue(firstPass, 0);
  if (
    !secondPass ||
    typeof secondPass !== "object" ||
    Array.isArray(secondPass)
  ) {
    return undefined;
  }
  const record = secondPass as Record<string, unknown>;
  return Object.keys(record).length > 0 ? record : undefined;
}

export function recordDiagnostic(
  cat: DiagnosticCategory,
  event: string,
  detail?: Record<string, unknown>,
): void {
  try {
    const entry: DiagnosticEntry = {
      ts: new Date().toISOString(),
      cat,
      event: scrubString(event) || "event",
      ...(detail ? { detail: sanitizeDetail(detail) } : {}),
    };
    ring[writeHead] = entry;
    writeHead = (writeHead + 1) % DIAGNOSTIC_RING_CAPACITY;
    if (storedCount < DIAGNOSTIC_RING_CAPACITY) {
      storedCount += 1;
    }
  } catch {
    // Diagnostic telemetry must never disrupt runtime execution.
  }
}

export function getDiagnosticCount(): number {
  return storedCount;
}

export function getDiagnosticEntries(): DiagnosticEntry[] {
  if (storedCount === 0) return [];
  const start =
    storedCount < DIAGNOSTIC_RING_CAPACITY
      ? 0
      : writeHead % DIAGNOSTIC_RING_CAPACITY;
  const entries: DiagnosticEntry[] = [];
  for (let i = 0; i < storedCount; i += 1) {
    const item = ring[(start + i) % DIAGNOSTIC_RING_CAPACITY];
    if (item) entries.push(item);
  }
  return entries;
}

export function clearDiagnostics(): void {
  ring.fill(undefined);
  writeHead = 0;
  storedCount = 0;
}

function formatDocumentLine(doc: DiagnosticDocumentSummary | undefined): string {
  if (!doc || !doc.open) return "none";
  const parts: string[] = [];
  if (
    typeof doc.width === "number" &&
    typeof doc.height === "number" &&
    Number.isFinite(doc.width) &&
    Number.isFinite(doc.height)
  ) {
    parts.push(`${Math.round(doc.width)}x${Math.round(doc.height)}`);
  }
  if (doc.mode) parts.push(`mode=${scrubString(String(doc.mode))}`);
  if (doc.bitsPerChannel !== undefined) {
    parts.push(`bits=${scrubString(String(doc.bitsPerChannel))}`);
  }
  if (doc.isArtboard !== undefined) {
    parts.push(`artboard=${doc.isArtboard ? "true" : "false"}`);
  }
  if (typeof doc.artboardCount === "number" && Number.isFinite(doc.artboardCount)) {
    parts.push(`artboards=${doc.artboardCount}`);
  }
  return parts.length > 0 ? parts.join(" ") : "open";
}

export function formatDiagnosticReport(meta: DiagnosticReportMeta): string {
  const entries = getDiagnosticEntries();
  const platformParts = [
    meta.platform ? scrubString(meta.platform) : "",
    meta.arch ? scrubString(meta.arch) : "",
  ].filter(Boolean);
  const settingsParts = [
    `autoAlignment=${Boolean(meta.settings.autoAlignment)}`,
    `colorCorrection=${Boolean(meta.settings.colorCorrection)}`,
    `editMaskMode=${scrubString(meta.settings.editMaskMode || "unknown")}`,
    ...(meta.settings.adjustRatio !== undefined
      ? [`adjustRatio=${Boolean(meta.settings.adjustRatio)}`]
      : []),
  ];

  const lines: string[] = [
    "# Henji AI Diagnostics",
    `generatedAt: ${new Date().toISOString()}`,
    `pluginVersion: ${scrubString(meta.pluginVersion || "unknown")}`,
    `psVersion: ${scrubString(meta.psVersion || "unknown")}`,
    `uxpVersion: ${scrubString(meta.uxpVersion || "unknown")}`,
    `platform: ${platformParts.length > 0 ? platformParts.join("/") : "unknown"}`,
    `settings: ${settingsParts.join(" ")}`,
    `document: ${formatDocumentLine(meta.document)}`,
    `events: ${entries.length}`,
  ];

  if (entries.length > 0) {
    lines.push("");
    for (const entry of entries) {
      const detailJson = entry.detail ? ` ${JSON.stringify(entry.detail)}` : "";
      lines.push(`${entry.ts} [${entry.cat}] ${entry.event}${detailJson}`);
    }
  }

  return lines.join("\n");
}
