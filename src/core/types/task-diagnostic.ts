export type TaskTraceStage =
  | "created"
  | "capture"
  | "upload"
  | "submit"
  | "queued"
  | "polling"
  | "executing"
  | "download"
  | "decode"
  | "align_color"
  | "thumbnail"
  | "place"
  | "cancel"
  | "retry"
  | "fail"
  | "resume"
  | "complete";

export interface TaskTraceEvent {
  ts: number;
  stage: TaskTraceStage;
  detail?: string;
  durationMs?: number;
  meta?: Record<string, string | number | boolean>;
}

export type TaskPlacementOutcomeStatus = "succeeded" | "failed";

export interface TaskDiagnosticRecord {
  providerId?: string;
  providerSite?: string;
  providerTaskId?: string;
  comfyPromptId?: string;
  comfyWorkflowId?: string;
  comfyErrorNodeId?: string;
  comfyErrorNodeName?: string;
  comfyErrorNodeType?: string;
  httpStatus?: number;
  errorCode?: string;
  errorDetail?: string;
  errorStack?: string;
  lastPlacementStatus?: TaskPlacementOutcomeStatus;
  lastPlacementAction?: string;
  lastPlacementAt?: number;
  lastPlacementError?: string;
  lastPlacementStack?: string;
  inputWidth?: number;
  inputHeight?: number;
  refImageCount?: number;
  outputCount?: number;
  outputWidth?: number;
  outputHeight?: number;
  outputBytes?: number;
  totalEvents: number;
  droppedEvents: number;
  events: TaskTraceEvent[];
}

export type TaskDiagnosticPatch = Partial<
  Omit<TaskDiagnosticRecord, "events" | "totalEvents" | "droppedEvents">
>;

export const TASK_TRACE_MAX_EVENTS = 64;
export const TASK_TRACE_HEAD_EVENTS = 16;
export const TASK_TRACE_TAIL_EVENTS =
  TASK_TRACE_MAX_EVENTS - TASK_TRACE_HEAD_EVENTS;

const MAX_DETAIL_LEN = 120;
const MAX_META_KEYS = 8;
const MAX_META_VAL_LEN = 80;
const MAX_ERROR_DETAIL_LEN = 1500;
const MAX_ERROR_STACK_LEN = 2000;
const MAX_SAFE_PARAM_KEYS = 32;

const VALID_STAGES = new Set<TaskTraceStage>([
  "created",
  "capture",
  "upload",
  "submit",
  "queued",
  "polling",
  "executing",
  "download",
  "decode",
  "align_color",
  "thumbnail",
  "place",
  "cancel",
  "retry",
  "fail",
  "resume",
  "complete",
]);

const FORBIDDEN_KEY_PATTERN =
  /(?:prompt|negative[-_]?prompt|document[-_]?name|doc[-_]?name|file[-_]?name|layer[-_]?name|native[-_]?path|file[-_]?path|path|authorization|api[-_]?key|token|secret|password|passwd|credential|signature|cookie|base64|image[-_]?url|data[-_]?url|selection[-_]?image|reference[-_]?images?|mask[-_]?image|input[-_]?images?)/i;

const DATA_URL_BASE64_PATTERN = /data:[^;,\s"']+;base64,[A-Za-z0-9+/=]{16,}/gi;
const SIGNED_URL_QUERY_HINT =
  /(?:^|[?&])(?:x-amz-[^=&]*|x-goog-[^=&]*|x-oss-[^=&]*|signature|sig|sign|token|expires|policy|credential|auth|key|access_token|api_key)=/i;
const HTTP_URL_PATTERN = /\bhttps?:\/\/[^\s"'<>)\]]+/gi;
const FILE_URI_PATTERN = /\bfile:\/\/[^\s"'`,;)\]}]+/gi;
const WINDOWS_DRIVE_PATH_PATTERN =
  /\b[A-Za-z]:[\\/][^\s"'`<>|*?:,;)\]}]+(?: [^\s"'`<>|*?:,;)\]}]*[\\/][^\s"'`<>|*?:,;)\]}]+)*/g;
const WINDOWS_UNC_PATH_PATTERN =
  /(^|[\s"'`(=])\\\\[^\s"'`<>|*?:,;)\]}]+(?: [^\s"'`<>|*?:,;)\]}]*\\[^\s"'`<>|*?:,;)\]}]+)*/g;
const POSIX_PATH_PATTERN =
  /(^|[\s"'`(=])\/(?:Users|home|root|Volumes|var|tmp|private|Library|Applications|opt|etc)\/[^\s"'`,;)\]}]*(?: [^\s"'`,;)\]}]*\/[^\s"'`,;)\]}]*)*/gi;
const AUTH_HEADER_PATTERN =
  /\b(Bearer|Key|Authorization\s*:\s*(?:Bearer|Key))\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const INLINE_SECRET_KV_PATTERN =
  /\b(api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|henjicc_ps_token|client_secret|secret|token|password|passwd|x-api-key|fal-key)\s*([:=])\s*[^\s,;'"&)\]}]+/gi;
const KNOWN_API_KEY_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|(?:sk|pk|rk|hf|fal)_[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,})\b/g;
const INLINE_LONG_BASE64_PATTERN = /\b[A-Za-z0-9+/]{80,}={0,2}\b/g;

function truncateStr(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, Math.max(0, maxLen - 3))}...`;
}

function scrubHttpUrl(rawUrl: string): string {
  let trimmed = rawUrl;
  let trailing = "";
  while (trimmed.length > 0 && ".,;:".includes(trimmed[trimmed.length - 1])) {
    trailing = trimmed[trimmed.length - 1] + trailing;
    trimmed = trimmed.slice(0, -1);
  }
  const qIndex = trimmed.indexOf("?");
  const hashIndex = trimmed.indexOf("#");
  const cutIndex =
    qIndex >= 0 && hashIndex >= 0
      ? Math.min(qIndex, hashIndex)
      : qIndex >= 0
        ? qIndex
        : hashIndex;
  const queryPart = qIndex >= 0 ? trimmed.slice(qIndex) : "";
  if (queryPart && SIGNED_URL_QUERY_HINT.test(queryPart)) {
    return `<redacted-signed-url>${trailing}`;
  }
  const withoutQuery = cutIndex >= 0 ? trimmed.slice(0, cutIndex) : trimmed;
  const withoutUserInfo = withoutQuery.replace(
    /^(https?:\/\/)[^/@\s]+@/i,
    "$1",
  );
  return `${withoutUserInfo}${cutIndex >= 0 ? "?<redacted>" : ""}${trailing}`;
}

function scrubSingleLine(raw: string): string {
  let out = raw.trim();
  if (!out) return "";
  out = out.replace(DATA_URL_BASE64_PATTERN, "<redacted-data-url>");
  out = out.replace(HTTP_URL_PATTERN, scrubHttpUrl);
  out = out.replace(FILE_URI_PATTERN, "<redacted-path>");
  out = out.replace(AUTH_HEADER_PATTERN, "$1 <redacted>");
  out = out.replace(INLINE_SECRET_KV_PATTERN, "$1$2<redacted>");
  out = out.replace(KNOWN_API_KEY_PATTERN, "<redacted-key>");
  out = out.replace(WINDOWS_DRIVE_PATH_PATTERN, "<redacted-path>");
  out = out.replace(WINDOWS_UNC_PATH_PATTERN, "$1<redacted-path>");
  out = out.replace(POSIX_PATH_PATTERN, "$1<redacted-path>");
  out = out.replace(
    INLINE_LONG_BASE64_PATTERN,
    (match) => `<redacted-base64:${match.length}>`,
  );
  return out;
}

export function sanitizeDiagnosticText(
  raw: string,
  maxLen = MAX_DETAIL_LEN,
  preserveLines = false,
): string {
  if (!raw) return "";
  if (!preserveLines) {
    const collapsed = raw.replace(/[\r\n\t]+/g, " ");
    return truncateStr(scrubSingleLine(collapsed), maxLen);
  }
  const lines = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => scrubSingleLine(line))
    .filter((line) => line.length > 0);
  return truncateStr(lines.join("\n"), maxLen);
}

export function sanitizeDiagnosticMeta(
  meta?: Record<string, unknown>,
): Record<string, string | number | boolean> | undefined {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  const out: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [key, value] of Object.entries(meta)) {
    if (count >= MAX_META_KEYS) break;
    if (value === undefined || value === null) continue;
    if (FORBIDDEN_KEY_PATTERN.test(key)) continue;
    if (typeof value === "boolean") {
      out[key] = value;
      count += 1;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
      count += 1;
    } else if (typeof value === "string") {
      const cleaned = sanitizeDiagnosticText(value, MAX_META_VAL_LEN, false);
      if (cleaned) {
        out[key] = cleaned;
        count += 1;
      }
    }
  }
  return count > 0 ? out : undefined;
}

function sanitizePatch(patch?: TaskDiagnosticPatch): TaskDiagnosticPatch {
  if (!patch) return {};
  const out: TaskDiagnosticPatch = {};
  if (typeof patch.providerId === "string" && patch.providerId.trim()) {
    out.providerId = sanitizeDiagnosticText(patch.providerId, 64);
  }
  if (typeof patch.providerSite === "string" && patch.providerSite.trim()) {
    out.providerSite = sanitizeDiagnosticText(patch.providerSite, 16);
  }
  if (typeof patch.providerTaskId === "string" && patch.providerTaskId.trim()) {
    out.providerTaskId = sanitizeDiagnosticText(patch.providerTaskId, 128);
  }
  if (typeof patch.comfyPromptId === "string" && patch.comfyPromptId.trim()) {
    out.comfyPromptId = sanitizeDiagnosticText(patch.comfyPromptId, 128);
  }
  if (
    typeof patch.comfyWorkflowId === "string" &&
    patch.comfyWorkflowId.trim()
  ) {
    out.comfyWorkflowId = sanitizeDiagnosticText(patch.comfyWorkflowId, 128);
  }
  if (
    typeof patch.comfyErrorNodeId === "string" &&
    patch.comfyErrorNodeId.trim()
  ) {
    out.comfyErrorNodeId = sanitizeDiagnosticText(patch.comfyErrorNodeId, 64);
  }
  if (
    typeof patch.comfyErrorNodeName === "string" &&
    patch.comfyErrorNodeName.trim()
  ) {
    out.comfyErrorNodeName = sanitizeDiagnosticText(
      patch.comfyErrorNodeName,
      120,
    );
  }
  if (
    typeof patch.comfyErrorNodeType === "string" &&
    patch.comfyErrorNodeType.trim()
  ) {
    out.comfyErrorNodeType = sanitizeDiagnosticText(
      patch.comfyErrorNodeType,
      120,
    );
  }
  if (
    typeof patch.httpStatus === "number" &&
    Number.isInteger(patch.httpStatus) &&
    patch.httpStatus >= 100 &&
    patch.httpStatus <= 599
  ) {
    out.httpStatus = patch.httpStatus;
  }
  if (typeof patch.errorCode === "string" && patch.errorCode.trim()) {
    out.errorCode = sanitizeDiagnosticText(patch.errorCode, 80);
  }
  if (typeof patch.errorDetail === "string" && patch.errorDetail.trim()) {
    out.errorDetail = sanitizeDiagnosticText(
      patch.errorDetail,
      MAX_ERROR_DETAIL_LEN,
      true,
    );
  }
  if (typeof patch.errorStack === "string" && patch.errorStack.trim()) {
    out.errorStack = sanitizeDiagnosticText(
      patch.errorStack,
      MAX_ERROR_STACK_LEN,
      true,
    );
  }
  if (
    patch.lastPlacementStatus === "succeeded" ||
    patch.lastPlacementStatus === "failed"
  ) {
    out.lastPlacementStatus = patch.lastPlacementStatus;
  }
  if (
    typeof patch.lastPlacementAction === "string" &&
    patch.lastPlacementAction.trim()
  ) {
    out.lastPlacementAction = sanitizeDiagnosticText(
      patch.lastPlacementAction,
      64,
    );
  }
  if (
    typeof patch.lastPlacementAt === "number" &&
    Number.isFinite(patch.lastPlacementAt) &&
    patch.lastPlacementAt > 0
  ) {
    out.lastPlacementAt = Math.round(patch.lastPlacementAt);
  }
  if (
    typeof patch.lastPlacementError === "string" &&
    patch.lastPlacementError.trim()
  ) {
    out.lastPlacementError = sanitizeDiagnosticText(
      patch.lastPlacementError,
      MAX_ERROR_DETAIL_LEN,
      true,
    );
  }
  if (
    typeof patch.lastPlacementStack === "string" &&
    patch.lastPlacementStack.trim()
  ) {
    out.lastPlacementStack = sanitizeDiagnosticText(
      patch.lastPlacementStack,
      MAX_ERROR_STACK_LEN,
      true,
    );
  }
  const numKeys = [
    "inputWidth",
    "inputHeight",
    "refImageCount",
    "outputCount",
    "outputWidth",
    "outputHeight",
    "outputBytes",
  ] as const;
  for (const key of numKeys) {
    const v = patch[key];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      out[key] = Math.round(v);
    }
  }
  return out;
}

export function mergeTaskDiagnosticPatch(
  prev: TaskDiagnosticRecord | undefined,
  patch: TaskDiagnosticPatch,
): TaskDiagnosticRecord {
  const clean = sanitizePatch(patch);
  const base: TaskDiagnosticRecord = prev ?? {
    totalEvents: 0,
    droppedEvents: 0,
    events: [],
  };
  const next: TaskDiagnosticRecord = {
    ...base,
    ...clean,
  };
  if (clean.lastPlacementStatus === "succeeded") {
    delete next.lastPlacementError;
    delete next.lastPlacementStack;
  }
  return next;
}

export function appendBoundedTraceEvent(
  prev: TaskDiagnosticRecord | undefined,
  input: {
    ts?: number;
    stage: TaskTraceStage;
    detail?: string;
    durationMs?: number;
    meta?: Record<string, unknown>;
  },
  options?: {
    dedupeSameStage?: boolean;
    patch?: TaskDiagnosticPatch;
  },
): TaskDiagnosticRecord {
  const cleanPatch = sanitizePatch(options?.patch);
  const base: TaskDiagnosticRecord = prev
    ? {
        ...prev,
        ...cleanPatch,
        events: [...prev.events],
      }
    : {
        ...cleanPatch,
        totalEvents: 0,
        droppedEvents: 0,
        events: [],
      };
  if (cleanPatch.lastPlacementStatus === "succeeded") {
    delete base.lastPlacementError;
    delete base.lastPlacementStack;
  }

  const detail = input.detail
    ? sanitizeDiagnosticText(input.detail, MAX_DETAIL_LEN, false)
    : undefined;
  const durationMs =
    typeof input.durationMs === "number" &&
    Number.isFinite(input.durationMs) &&
    input.durationMs >= 0
      ? Math.round(input.durationMs)
      : undefined;
  const meta = sanitizeDiagnosticMeta(input.meta);

  if (options?.dedupeSameStage && base.events.length > 0) {
    const last = base.events[base.events.length - 1];
    if (last.stage === input.stage && (last.detail ?? "") === (detail ?? "")) {
      return base;
    }
  }

  const event: TaskTraceEvent = {
    ts:
      typeof input.ts === "number" && Number.isFinite(input.ts)
        ? Math.round(input.ts)
        : Date.now(),
    stage: input.stage,
    ...(detail ? { detail } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(meta ? { meta } : {}),
  };

  base.totalEvents += 1;
  if (base.events.length < TASK_TRACE_MAX_EVENTS) {
    base.events.push(event);
  } else {
    // Keep the initial startup events (head) and the most recent events (tail).
    const head = base.events.slice(0, TASK_TRACE_HEAD_EVENTS);
    const tailKeep = Math.max(1, TASK_TRACE_TAIL_EVENTS - 1);
    const tail = base.events.slice(base.events.length - tailKeep);
    base.events = [...head, ...tail, event];
    base.droppedEvents += 1;
  }

  return base;
}

export function normalizePersistedDiagnostics(
  raw: unknown,
): TaskDiagnosticRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const rawEvents = Array.isArray(obj.events) ? obj.events : [];
  const events: TaskTraceEvent[] = [];
  for (const item of rawEvents) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const ev = item as Record<string, unknown>;
    if (
      typeof ev.ts !== "number" ||
      !Number.isFinite(ev.ts) ||
      typeof ev.stage !== "string" ||
      !VALID_STAGES.has(ev.stage as TaskTraceStage)
    ) {
      continue;
    }
    const detail =
      typeof ev.detail === "string"
        ? sanitizeDiagnosticText(ev.detail, MAX_DETAIL_LEN, false)
        : undefined;
    const durationMs =
      typeof ev.durationMs === "number" &&
      Number.isFinite(ev.durationMs) &&
      ev.durationMs >= 0
        ? Math.round(ev.durationMs)
        : undefined;
    const meta = sanitizeDiagnosticMeta(
      ev.meta as Record<string, unknown> | undefined,
    );
    events.push({
      ts: Math.round(ev.ts),
      stage: ev.stage as TaskTraceStage,
      ...(detail ? { detail } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(meta ? { meta } : {}),
    });
  }

  let boundedEvents = events;
  let extraDropped = 0;
  if (boundedEvents.length > TASK_TRACE_MAX_EVENTS) {
    const head = boundedEvents.slice(0, TASK_TRACE_HEAD_EVENTS);
    const tail = boundedEvents.slice(
      boundedEvents.length - TASK_TRACE_TAIL_EVENTS,
    );
    extraDropped = boundedEvents.length - TASK_TRACE_MAX_EVENTS;
    boundedEvents = [...head, ...tail];
  }

  const patch = sanitizePatch(obj as TaskDiagnosticPatch);
  const droppedEvents =
    (typeof obj.droppedEvents === "number" &&
    Number.isFinite(obj.droppedEvents) &&
    obj.droppedEvents >= 0
      ? Math.round(obj.droppedEvents)
      : 0) + extraDropped;
  const totalEvents =
    typeof obj.totalEvents === "number" &&
    Number.isFinite(obj.totalEvents) &&
    obj.totalEvents >= boundedEvents.length
      ? Math.round(obj.totalEvents)
      : boundedEvents.length + droppedEvents;

  return {
    ...patch,
    totalEvents,
    droppedEvents,
    events: boundedEvents,
  };
}

function readHttpStatus(val: unknown): number | undefined {
  if (
    typeof val === "number" &&
    Number.isInteger(val) &&
    val >= 100 &&
    val <= 599
  ) {
    return val;
  }
  return undefined;
}

function readFirstNodeError(
  nodeErrors: unknown,
): { nodeId?: string; nodeType?: string } | undefined {
  if (
    !nodeErrors ||
    typeof nodeErrors !== "object" ||
    Array.isArray(nodeErrors)
  ) {
    return undefined;
  }
  for (const [nodeId, entry] of Object.entries(
    nodeErrors as Record<string, unknown>,
  )) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const nodeType =
      typeof rec.class_type === "string"
        ? rec.class_type
        : typeof rec.node_type === "string"
          ? rec.node_type
          : undefined;
    return { nodeId, nodeType };
  }
  return undefined;
}

export function extractTaskErrorPatch(
  error: unknown,
  fallbackMessage?: string,
): TaskDiagnosticPatch {
  const patch: TaskDiagnosticPatch = {};
  const msgParts: string[] = [];

  if (error instanceof Error) {
    if (error.message) msgParts.push(error.message);
    if (typeof error.stack === "string" && error.stack.trim()) {
      patch.errorStack = error.stack;
    }
    const errRec = error as unknown as Record<string, unknown>;
    if (typeof errRec.code === "string" && errRec.code.trim()) {
      patch.errorCode = errRec.code;
    }
    const directStatus =
      readHttpStatus(errRec.status) ??
      readHttpStatus(errRec.httpStatus) ??
      readHttpStatus(errRec.statusCode);
    if (directStatus !== undefined) {
      patch.httpStatus = directStatus;
    }
    if (typeof errRec.nodeId === "string" && errRec.nodeId.trim()) {
      patch.comfyErrorNodeId = errRec.nodeId;
    }
    if (typeof errRec.nodeName === "string" && errRec.nodeName.trim()) {
      patch.comfyErrorNodeName = errRec.nodeName;
    }
    if (typeof errRec.nodeType === "string" && errRec.nodeType.trim()) {
      patch.comfyErrorNodeType = errRec.nodeType;
    }
    if (errRec.nodeErrors) {
      const firstNode = readFirstNodeError(errRec.nodeErrors);
      if (firstNode?.nodeId && !patch.comfyErrorNodeId) {
        patch.comfyErrorNodeId = firstNode.nodeId;
      }
      if (firstNode?.nodeType && !patch.comfyErrorNodeType) {
        patch.comfyErrorNodeType = firstNode.nodeType;
      }
    }
    const details = errRec.details;
    if (details && typeof details === "object" && !Array.isArray(details)) {
      const d = details as Record<string, unknown>;
      const detailStatus =
        readHttpStatus(d.status) ??
        readHttpStatus(d.httpStatus) ??
        readHttpStatus(d.statusCode);
      if (detailStatus !== undefined && patch.httpStatus === undefined) {
        patch.httpStatus = detailStatus;
      }
      if (typeof d.taskId === "string" && d.taskId.trim()) {
        patch.providerTaskId = d.taskId;
      }
      const rawBody =
        typeof d.body === "string"
          ? d.body
          : typeof d.responseBody === "string"
            ? d.responseBody
            : typeof d.providerMessage === "string"
              ? d.providerMessage
              : undefined;
      if (rawBody && !msgParts.some((m) => m.includes(rawBody))) {
        msgParts.push(`body: ${rawBody}`);
      }
    }
    const cause = errRec.cause;
    if (cause instanceof Error && cause.message) {
      if (!msgParts.some((m) => m.includes(cause.message))) {
        msgParts.push(`cause: ${cause.message}`);
      }
      if (!patch.errorStack && cause.stack) {
        patch.errorStack = cause.stack;
      }
    }
  } else if (typeof error === "string" && error.trim()) {
    msgParts.push(error);
  } else if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message.trim()) {
      msgParts.push(rec.message);
    }
    if (typeof rec.code === "string" && rec.code.trim()) {
      patch.errorCode = rec.code;
    }
    const st =
      readHttpStatus(rec.status) ??
      readHttpStatus(rec.httpStatus) ??
      readHttpStatus(rec.statusCode);
    if (st !== undefined) patch.httpStatus = st;
  }

  if (fallbackMessage && !msgParts.some((m) => m.includes(fallbackMessage))) {
    msgParts.unshift(fallbackMessage);
  }
  const combined = msgParts.join("\n").trim();
  if (combined) {
    patch.errorDetail = combined;
    if (patch.httpStatus === undefined) {
      const m = /\b(?:HTTP|status(?:\s+code)?)\s*[:=]?\s*([45]\d{2})\b/i.exec(
        combined,
      );
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isInteger(parsed)) patch.httpStatus = parsed;
      }
    }
  }

  return sanitizePatch(patch);
}

/**
 * Extracts strictly non-sensitive generation parameters for diagnostic reports.
 * Never returns prompt text, negative prompt text, URLs, paths, secrets, or media data.
 */
export function extractSafeTaskParams(
  options: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return {};
  }
  const out: Record<string, string | number | boolean> = {};
  let count = 0;

  const visit = (prefix: string, obj: Record<string, unknown>, depth: number) => {
    if (depth > 2 || count >= MAX_SAFE_PARAM_KEYS) return;
    for (const [key, value] of Object.entries(obj)) {
      if (count >= MAX_SAFE_PARAM_KEYS) break;
      if (value === undefined || value === null) continue;
      if (key.startsWith("_")) continue;
      const fullKey = prefix ? `${prefix}.${key}` : key;
      if (FORBIDDEN_KEY_PATTERN.test(key) || FORBIDDEN_KEY_PATTERN.test(fullKey)) {
        continue;
      }
      if (typeof value === "boolean") {
        out[fullKey] = value;
        count += 1;
      } else if (typeof value === "number" && Number.isFinite(value)) {
        out[fullKey] = value;
        count += 1;
      } else if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed || /^https?:\/\//i.test(trimmed) || /^data:/i.test(trimmed)) {
          continue;
        }
        const cleaned = sanitizeDiagnosticText(trimmed, MAX_META_VAL_LEN, false);
        if (cleaned) {
          out[fullKey] = cleaned;
          count += 1;
        }
      } else if (
        typeof value === "object" &&
        !Array.isArray(value) &&
        (key === "modelParams" || key === "expansion")
      ) {
        visit(key === "modelParams" ? "" : fullKey, value as Record<string, unknown>, depth + 1);
      }
    }
  };

  visit("", options, 0);
  return out;
}

export function buildPlacementFailureTraceOptions(
  action: string,
  error: unknown,
  durationMs: number,
): TaskTraceEmitOptions {
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error ?? "placement failed");
  const errPatch = extractTaskErrorPatch(error, rawMessage);
  const reason = sanitizeDiagnosticText(rawMessage, MAX_META_VAL_LEN, false);
  const errorDetail =
    errPatch.errorDetail ||
    sanitizeDiagnosticText(rawMessage, MAX_ERROR_DETAIL_LEN, true) ||
    "placement failed";

  return {
    detail: `${action}:failed`,
    durationMs: Math.max(0, Math.round(durationMs)),
    meta: {
      ...(reason ? { reason } : {}),
      ...(errPatch.errorCode ? { code: errPatch.errorCode } : {}),
    },
    patch: {
      lastPlacementStatus: "failed",
      lastPlacementAction: action,
      lastPlacementAt: Date.now(),
      lastPlacementError: errorDetail,
      ...(errPatch.errorStack
        ? { lastPlacementStack: errPatch.errorStack }
        : {}),
    },
  };
}

export interface TaskTraceEmitOptions {
  detail?: string;
  durationMs?: number;
  meta?: Record<string, unknown>;
  dedupeSameStage?: boolean;
  patch?: TaskDiagnosticPatch;
}

export interface TaskDiagnosticSink {
  recordEvent: (
    taskIdOrRequestId: string,
    stage: TaskTraceStage,
    options?: TaskTraceEmitOptions,
  ) => void;
  patchTask: (taskIdOrRequestId: string, patch: TaskDiagnosticPatch) => void;
}

let activeTaskDiagnosticSink: TaskDiagnosticSink | null = null;

/**
 * Registers the store-level sink so lower layers (infrastructure/ai-sdk,
 * infrastructure/comfyui, infrastructure/extensions) can emit per-task
 * diagnostic events without importing `src/store/*`.
 */
export function registerTaskDiagnosticSink(
  sink: TaskDiagnosticSink | null,
): void {
  activeTaskDiagnosticSink = sink;
}

export function emitTaskTraceEvent(
  taskIdOrRequestId: string,
  stage: TaskTraceStage,
  options?: TaskTraceEmitOptions,
): void {
  if (!activeTaskDiagnosticSink || !taskIdOrRequestId) return;
  try {
    activeTaskDiagnosticSink.recordEvent(taskIdOrRequestId, stage, options);
  } catch {
    // Diagnostic emission must never disrupt task execution.
  }
}

export function emitTaskDiagnosticPatch(
  taskIdOrRequestId: string,
  patch: TaskDiagnosticPatch,
): void {
  if (!activeTaskDiagnosticSink || !taskIdOrRequestId) return;
  try {
    activeTaskDiagnosticSink.patchTask(taskIdOrRequestId, patch);
  } catch {
    // Diagnostic emission must never disrupt task execution.
  }
}
