import {
  HENJI_BRIDGE_HEADERS,
  HENJI_BRIDGE_SCHEMA_VERSION,
  type ComfyApiPrompt,
  type ComfyCapabilities,
  type ComfyExecutionStage,
  type ComfyLiveTaskState,
  type ComfyPreflightMissingModel,
  type ComfyPreflightResult,
  type ComfyRawBlobFormat,
  type ComfySystemTelemetry,
  type ComfyVramResolutionBudget,
  type ComfyWorkflowSummary,
  type HenjiWorkflowPackage,
} from "../../core/types/comfyui";
import type { CancelCheck } from "../../core/types";
import { t } from "../../i18n";
import { sanitizeLogValue } from "../ai-sdk/logger";
import {
  installUxpMultipartCompatibility,
  prepareUxpMultipart,
} from "../ai-sdk/uxp-multipart";
import { decodeUtf8, sha256Hex } from "./hash";
import {
  base64ToUint8Array,
  detectImageMimeType,
  encodeCompressedPng,
  encodePng,
  parseDataUrl,
  uint8ArrayToDataUrl,
} from "./png-encoder";
import {
  isSvgBytes,
  sanitizeSvgBytes,
} from "../../core/media/svg-sanitize";

export type ComfyClientErrorCode =
  | "invalid_url"
  | "unauthorized"
  | "ats_or_tls_blocked"
  | "unreachable"
  | "task_lost"
  | "timeout"
  | "cancelled"
  | "interrupted"
  | "node_errors"
  | "preflight_failed"
  | "http_error"
  | "protocol_error"
  | "protocol_mismatch"
  | "execution_error";

export class ComfyClientError extends Error {
  readonly code: ComfyClientErrorCode;
  readonly status?: number;
  readonly nodeId?: string;
  readonly nodeName?: string;
  readonly nodeType?: string;
  readonly nodeErrors?: Record<string, unknown>;
  readonly cause?: unknown;

  constructor(
    code: ComfyClientErrorCode,
    message: string,
    details?: {
      status?: number;
      nodeId?: string;
      nodeName?: string;
      nodeType?: string;
      nodeErrors?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = "ComfyClientError";
    this.code = code;
    this.status = details?.status;
    this.nodeId = details?.nodeId;
    this.nodeName = details?.nodeName;
    this.nodeType = details?.nodeType;
    this.nodeErrors = details?.nodeErrors;
    this.cause = details?.cause;
  }
}

export interface ComfyConnectionConfig {
  baseUrl: string;
  token?: string | null;
}

export interface ComfyRequestOptions {
  timeoutMs?: number;
  isCancelled?: CancelCheck;
}

export type ComfyUploadMedia =
  | {
      kind: "raw";
      pixels: Uint8Array;
      width: number;
      height: number;
      channels: 1 | 3 | 4;
    }
  | {
      kind: "encoded";
      bytes: Uint8Array;
      mimeType?: string;
      filename?: string;
    }
  | {
      kind: "dataUrl";
      dataUrl: string;
      filename?: string;
    };

export interface ComfyUploadResult {
  inputPath: string;
  sha256: string;
  deduplicated: boolean;
  name?: string;
  subfolder?: string;
}

export interface ComfySubmitPromptResult {
  promptId: string;
  number?: number;
  nodeErrors?: Record<string, unknown>;
}

export interface ComfyRemoteFileRef {
  filename: string;
  subfolder?: string;
  type?: "output" | "temp" | "input";
}

export interface ComfyDownloadedOutput {
  bytes: Uint8Array;
  mimeType: string;
  dataUrl: string;
  width?: number;
  height?: number;
  rawFormat?: ComfyRawBlobFormat;
}

export interface ComfyHistoryOutputNode {
  images?: Array<{
    filename: string;
    subfolder?: string;
    type?: "output" | "temp" | "input";
  }>;
  gifs?: Array<{
    filename: string;
    subfolder?: string;
    type?: "output" | "temp" | "input";
  }>;
  henjicc_outputs?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface ComfyHistoryEntry {
  prompt?: unknown;
  outputs?: Record<string, ComfyHistoryOutputNode>;
  status?: {
    status_str?: string;
    completed?: boolean;
    messages?: unknown[];
  };
}

export interface ComfyQueueSnapshot {
  queue_running: unknown[][];
  queue_pending: unknown[][];
}

export interface ComfyCancelResult {
  cancelled: boolean;
  method:
    | "bridge_cancel"
    | "jobs_api"
    | "queue_delete"
    | "interrupt"
    | "not_found";
}

export interface ComfyBinaryPreviewFrame {
  eventType: number;
  bytes: Uint8Array;
  mimeType: string;
  promptId?: string;
  nodeId?: string;
}

export interface ComfyWatchOptions {
  isCancelled?: CancelCheck;
  timeoutMs?: number;
  disconnectTimeoutMs?: number;
  pollIntervalMs?: number;
  previewThrottleMs?: number;
  maxReconnects?: number;
  nodeTitles?: Record<string, string>;
  nodeClasses?: Record<string, string>;
  onState?: (state: ComfyLiveTaskState) => void;
  onPreview?: (preview: {
    bytes: Uint8Array;
    mimeType: string;
    dataUrl: string;
  }) => void;
}

export interface ComfyWebSocketLike {
  binaryType: string;
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export type ComfyWebSocketConstructor = new (url: string) => ComfyWebSocketLike;

export interface ComfyClientLogger {
  info(message: string, context?: unknown): void;
  warn(message: string, context?: unknown): void;
  error(message: string, context?: unknown): void;
}

export type ComfyFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface ComfyUiClientOptions {
  fetchImpl?: ComfyFetch;
  WebSocketImpl?: ComfyWebSocketConstructor;
  logger?: ComfyClientLogger;
  now?: () => number;
  pollIntervalMs?: number;
  defaultTimeoutMs?: number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_CANCEL_TIMEOUT_MS = 5_000;
const DEFAULT_SUBMIT_PROMPT_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
/** Covers headers plus the whole image body, so slow remote links need more headroom. */
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1_000;
const ERROR_BODY_TIMEOUT_MS = 5_000;
const MAX_ERROR_DETAIL_LENGTH = 300;
const DEFAULT_WATCH_TIMEOUT_MS = 15 * 60 * 1_000;
const DEFAULT_DISCONNECT_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_PREVIEW_THROTTLE_MS = 250;
const DEFAULT_MAX_RECONNECTS = 5;
const CANCEL_CHECK_INTERVAL_MS = 100;

function generatePromptUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID().toLowerCase();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalizes and validates a ComfyUI HTTP(S) base URL.
 * Rejects non-HTTP(S) schemes and embedded credentials.
 */
export function normalizeComfyBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new ComfyClientError(
      "invalid_url",
      "ComfyUI server URL cannot be empty",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw new ComfyClientError(
      "invalid_url",
      `Invalid ComfyUI server URL: ${trimmed}`,
      { cause: error },
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ComfyClientError(
      "invalid_url",
      `Unsupported ComfyUI URL protocol "${parsed.protocol}"; expected http: or https:`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new ComfyClientError(
      "invalid_url",
      "ComfyUI URL must not contain embedded credentials; use the bearer token field instead",
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export function toWebSocketUrl(baseUrl: string, pathWithQuery: string): string {
  const normalized = normalizeComfyBaseUrl(baseUrl);
  const wsBase = normalized.replace(/^http/i, (m) =>
    m.toLowerCase() === "https" ? "wss" : "ws",
  );
  const path = pathWithQuery.startsWith("/") ? pathWithQuery : `/${pathWithQuery}`;
  return `${wsBase}${path}`;
}

export function isLocalOrLanHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".local") ||
      host.startsWith("127.") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.")
    ) {
      return true;
    }
    const m172 = /^172\.(\d+)\.\d+\.\d+$/.exec(host);
    if (m172) {
      const octet = Number(m172[1]);
      return octet >= 16 && octet <= 31;
    }
    return false;
  } catch {
    return false;
  }
}

export function buildHeaders(
  token?: string | null,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const trimmed = token?.trim();
  if (trimmed) {
    headers["Authorization"] = `Bearer ${trimmed}`;
  }
  return headers;
}

function unwrapRootCause(error: unknown): Error | undefined {
  let current: unknown = error;
  let lastCause: Error | undefined;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const next = (current as { cause?: unknown }).cause;
    if (next instanceof Error) {
      lastCause = next;
      current = next;
    } else if (typeof next === "string" && next.trim()) {
      lastCause = new Error(next);
      break;
    } else {
      break;
    }
  }
  return lastCause;
}

function errorLogFields(error: unknown): {
  error: unknown;
  code?: ComfyClientErrorCode;
  cause?: Error;
} {
  const cause = unwrapRootCause(error);
  return {
    error,
    ...(error instanceof ComfyClientError ? { code: error.code } : {}),
    ...(cause ? { cause } : {}),
  };
}

export function classifyNetworkError(
  error: unknown,
  baseUrl: string,
): ComfyClientError {
  if (error instanceof ComfyClientError) return error;

  const message =
    error instanceof Error ? error.message : String(error ?? "Network error");
  const name = error instanceof Error ? error.name : "";
  const rootCause = unwrapRootCause(error);
  const inspectText = rootCause?.message
    ? `${message} ${rootCause.message}`
    : message;
  const rawCause = error instanceof Error ? error : new Error(message);

  if (
    /app transport security|NSURLErrorAppTransportSecurity|cleartext|ERR_CERT|CERT_|SELF_SIGNED|UNABLE_TO_VERIFY|certificate|SSL|TLS/i.test(
      inspectText,
    )
  ) {
    const isHttp = /^http:\/\//i.test(baseUrl);
    return new ComfyClientError(
      "ats_or_tls_blocked",
      isHttp
        ? "Blocked by platform transport security (ATS/cleartext HTTP). Use HTTPS or localhost."
        : "TLS certificate verification failed (self-signed or untrusted certificate).",
      { cause: rawCause },
    );
  }

  if (
    name === "AbortError" ||
    name === "TimeoutError" ||
    /aborted|timeout|timed[\s_-]?out|etimedout|deadline exceeded/i.test(
      inspectText,
    )
  ) {
    return new ComfyClientError("timeout", "ComfyUI request timed out", {
      cause: rawCause,
    });
  }

  return new ComfyClientError("unreachable", t("comfy_error_disconnected"), {
    cause: rawCause,
  });
}

/**
 * Parses ComfyUI binary WebSocket preview frames:
 * - Event 1 (`PREVIEW_IMAGE`): [eventType:u32be, imgType:u32be, imgBytes...]
 * - Event 4 (`PREVIEW_IMAGE_WITH_METADATA`): [eventType:u32be, metaLen:u32be, metaJsonUtf8..., imgBytes...]
 */
export function parseBinaryPreviewFrame(
  raw: ArrayBuffer | Uint8Array,
): ComfyBinaryPreviewFrame | null {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eventType = view.getUint32(0, false);

  if (eventType === 1) {
    const imgType = view.getUint32(4, false);
    const imgBytes = bytes.slice(8);
    if (imgBytes.byteLength === 0) return null;
    const mimeType =
      imgType === 1
        ? "image/jpeg"
        : imgType === 2
          ? "image/png"
          : detectImageMimeType(imgBytes);
    return { eventType, bytes: imgBytes, mimeType };
  }

  if (eventType === 4) {
    const metaLen = view.getUint32(4, false);
    if (8 + metaLen > bytes.byteLength) return null;
    let meta: Record<string, unknown> | undefined;
    if (metaLen > 0) {
      try {
        const parsed: unknown = JSON.parse(
          decodeUtf8(bytes.subarray(8, 8 + metaLen)),
        );
        if (isPlainObject(parsed)) meta = parsed;
      } catch {
        // Ignore malformed preview metadata and fall back to image bytes.
      }
    }
    const imgBytes = bytes.slice(8 + metaLen);
    if (imgBytes.byteLength === 0) return null;
    const declaredMime =
      typeof meta?.image_type === "string" &&
      meta.image_type.startsWith("image/")
        ? meta.image_type
        : undefined;
    return {
      eventType,
      bytes: imgBytes,
      mimeType: declaredMime ?? detectImageMimeType(imgBytes),
      promptId:
        typeof meta?.prompt_id === "string" ? meta.prompt_id : undefined,
      nodeId:
        typeof meta?.display_node === "string"
          ? meta.display_node
          : typeof meta?.node_id === "string"
            ? meta.node_id
            : undefined,
    };
  }

  return null;
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower === "image/svg+xml") return "svg";
  if (lower === "image/jpeg" || lower === "image/jpg") return "jpg";
  if (lower === "image/webp") return "webp";
  return "png";
}

function formatNodeErrors(
  topError: unknown,
  nodeErrors: Record<string, unknown> | undefined,
): string {
  const parts: string[] = [];
  if (isPlainObject(topError) && typeof topError.message === "string") {
    parts.push(topError.message);
  } else if (typeof topError === "string" && topError.trim()) {
    parts.push(topError.trim());
  }

  if (nodeErrors) {
    for (const [nodeId, details] of Object.entries(nodeErrors)) {
      if (!isPlainObject(details)) continue;
      const cls =
        typeof details.class_type === "string" ? details.class_type : "Node";
      const errs = Array.isArray(details.errors)
        ? details.errors
            .map((e) =>
              isPlainObject(e) && typeof e.message === "string"
                ? e.details
                  ? `${e.message}: ${String(e.details)}`
                  : e.message
                : String(e),
            )
            .join("; ")
        : "";
      parts.push(`#${nodeId} (${cls})${errs ? `: ${errs}` : ""}`);
    }
  }

  return parts.length > 0
    ? `ComfyUI rejected prompt: ${parts.join(" | ")}`
    : "ComfyUI rejected prompt with node errors";
}

function extractQueuePromptId(entry: unknown): string | null {
  if (Array.isArray(entry) && entry.length >= 2 && typeof entry[1] === "string") {
    return entry[1];
  }
  return null;
}

/** Stopped from the ComfyUI side; "cancelled" is reserved for the user cancelling in the plugin. */
function interruptedError(): ComfyClientError {
  return new ComfyClientError("interrupted", t("comfy_error_interrupted"));
}

export function createHistoryError(
  entry: ComfyHistoryEntry,
  nodeTitles?: Record<string, string>,
): ComfyClientError {
  const messages = entry.status?.messages;
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (Array.isArray(msg) && msg[0] === "execution_interrupted") {
        return interruptedError();
      }
      if (
        Array.isArray(msg) &&
        msg[0] === "execution_error" &&
        isPlainObject(msg[1])
      ) {
        const err = msg[1];
        const nodeId =
          err.node_id !== undefined && err.node_id !== null
            ? String(err.node_id)
            : undefined;
        const nodeType =
          typeof err.node_type === "string" && err.node_type.trim()
            ? err.node_type.trim()
            : undefined;
        const nodeName =
          (nodeId && nodeTitles?.[nodeId]) ||
          (typeof err.node_title === "string" && err.node_title.trim()
            ? err.node_title.trim()
            : undefined);
        const node = nodeType ?? nodeId ?? "unknown";
        const exc = err.exception_message ?? err.exception_type ?? "execution error";
        return new ComfyClientError(
          "execution_error",
          `ComfyUI execution failed at ${String(node)}: ${String(exc)}`,
          {
            ...(nodeId ? { nodeId } : {}),
            ...(nodeName ? { nodeName } : {}),
            ...(nodeType ? { nodeType } : {}),
          },
        );
      }
    }
  }
  return new ComfyClientError(
    "execution_error",
    "ComfyUI workflow execution failed",
  );
}

/** Response whose body reads stay bound to the request deadline and cancellation. */
interface ComfyResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: Headers;
  text(maxMs?: number): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Extracts the human-readable reason from a Bridge / ComfyUI error body. */
function parseErrorDetail(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  let detail = trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainObject(parsed)) return "";
    const nested = isPlainObject(parsed.error) ? parsed.error.message : undefined;
    const found = [parsed.error, nested, parsed.message, parsed.detail].find(
      (value): value is string => typeof value === "string",
    );
    detail = found ?? "";
  } catch {
    // Reverse proxies answer with whole HTML pages that are useless to the user.
    if (trimmed.startsWith("<")) return "";
  }
  const singleLine = detail.replace(/\s+/g, " ").trim();
  return singleLine.length > MAX_ERROR_DETAIL_LENGTH
    ? `${singleLine.slice(0, MAX_ERROR_DETAIL_LENGTH)}…`
    : singleLine;
}

function assertSupportedProtocol(caps: ComfyCapabilities): void {
  if (caps.protocolVersion === HENJI_BRIDGE_SCHEMA_VERSION) return;
  throw new ComfyClientError(
    "protocol_mismatch",
    t(
      caps.protocolVersion > HENJI_BRIDGE_SCHEMA_VERSION
        ? "comfy_error_plugin_outdated"
        : "comfy_error_node_outdated",
    ),
  );
}

function isHistoryComplete(entry: ComfyHistoryEntry): boolean {
  if (entry.status?.status_str === "error") return true;
  if (entry.status?.completed === true) return true;
  if (entry.status?.status_str === "success") return true;
  if (
    entry.outputs &&
    Object.keys(entry.outputs).length > 0 &&
    entry.status?.completed !== false
  ) {
    return true;
  }
  return false;
}

function normalizeCapabilitiesPayload(raw: Record<string, unknown>): ComfyCapabilities {
  const bool = (camel: string, snake: string, fallback = false): boolean => {
    const val = raw[camel] ?? raw[snake];
    return typeof val === "boolean" ? val : fallback;
  };
  const proto = raw.protocolVersion ?? raw.protocol_version;
  const nodeVersion = raw.nodeVersion ?? raw.node_version;
  const version = raw.comfyuiVersion ?? raw.comfyui_version;
  const rawJobCancel = raw.jobCancel ?? raw.job_cancel;
  return {
    bridgeAvailable: bool("bridgeAvailable", "bridge_available", true),
    protocolVersion: typeof proto === "number" && Number.isFinite(proto) ? proto : 1,
    ...(typeof nodeVersion === "string" && nodeVersion.trim()
      ? { nodeVersion: nodeVersion.trim() }
      : {}),
    ...(typeof version === "string" && version.trim()
      ? { comfyuiVersion: version.trim() }
      : {}),
    rawBlobTransfer: bool("rawBlobTransfer", "raw_blob_transfer", false),
    workflowSync: bool("workflowSync", "workflow_sync", false),
    preflight: bool("preflight", "preflight", false),
    rawOutputTransfer: bool("rawOutputTransfer", "raw_output_transfer", false),
    svgOutput: bool("svgOutput", "svg_output", false),
    jobsApi: bool("jobsApi", "jobs_api", false),
    ...(typeof rawJobCancel === "boolean" ? { jobCancel: rawJobCancel } : {}),
    telemetry: bool("telemetry", "telemetry", false),
  };
}

/**
 * Classifies a ComfyUI node class / title into a coarse user-facing stage and
 * relative execution weight so multi-node progress reflects actual compute time.
 */
export function classifyComfyNodeStage(
  classType?: string,
  title?: string,
): { stage: ComfyExecutionStage; weight: number } {
  const combined = `${classType ?? ""} ${title ?? ""}`.trim();
  if (!combined) return { stage: "executing", weight: 0.5 };

  // Input / super loaders belong to preparation rather than heavy weight loading.
  if (/(?:superloader|layerinput|loadimage)/i.test(combined)) {
    return { stage: "preparing", weight: 1.0 };
  }
  if (
    /(?:vaedecode|henjiccoutput|saveimage|previewimage|savesvg|previewsvg|rmbg|rembg|birefnet|removebackground|matting)/i.test(
      combined,
    )
  ) {
    return { stage: "decoding", weight: 1.5 };
  }
  if (
    /(?:sampler|ultimatesdupscale|imageupscalewithmodel|detailer|seedvr|supir)/i.test(
      combined,
    )
  ) {
    return { stage: "sampling", weight: 8.0 };
  }
  if (
    /(?:checkpoint|unet|diffusionmodel|cliploader|dualcliploader|vaeloader|loraloader|upscalemodelloader|controlnetloader|stylemodelloader|clipvisionloader|gguf|nunchaku|loader)/i.test(
      combined,
    )
  ) {
    return { stage: "loading_model", weight: 1.5 };
  }
  if (
    /(?:clip|textencode|vaeencode|conditioning|imagescale|resize|crop|stitch|empty.*latent|controlnetapply|ipadapter|guidance|modelsampling)/i.test(
      combined,
    )
  ) {
    return { stage: "preparing", weight: 1.0 };
  }
  return { stage: "executing", weight: 0.5 };
}

function normalizePreflightPayload(raw: Record<string, unknown>): ComfyPreflightResult {
  const missingNodesRaw = raw.missingNodes ?? raw.missing_nodes;
  const missingNodes = Array.isArray(missingNodesRaw)
    ? missingNodesRaw.filter((item): item is string => typeof item === "string")
    : [];

  const missingModelsRaw = raw.missingModels ?? raw.missing_models;
  const missingModels: ComfyPreflightMissingModel[] = Array.isArray(missingModelsRaw)
    ? missingModelsRaw.filter(isPlainObject).map((item) => {
        const rawAvail = item.availableOptions ?? item.available_options;
        const availableOptions = Array.isArray(rawAvail)
          ? rawAvail.filter((opt): opt is string => typeof opt === "string" && opt.length > 0)
          : undefined;
        return {
          classType: String(item.classType ?? item.class_type ?? ""),
          field: String(item.field ?? ""),
          requested: String(item.requested ?? ""),
          normalizedMatch:
            typeof item.normalizedMatch === "string"
              ? item.normalizedMatch
              : typeof item.normalized_match === "string"
                ? item.normalized_match
                : null,
          ...(availableOptions ? { availableOptions } : {}),
        };
      })
    : [];

  const pathRemapsRaw = raw.pathRemaps ?? raw.path_remaps;
  const pathRemaps: Record<string, string> = {};
  if (isPlainObject(pathRemapsRaw)) {
    for (const [k, v] of Object.entries(pathRemapsRaw)) {
      if (typeof v === "string") pathRemaps[k] = v;
    }
  }

  const rawBudget = raw.vramBudget ?? raw.vram_budget;
  let vramBudget: ComfyVramResolutionBudget | undefined;
  if (isPlainObject(rawBudget)) {
    const readNum = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v) ? v : undefined;
    const safeMp = readNum(rawBudget.safeMegapixels ?? rawBudget.safe_megapixels);
    const maxSide = readNum(rawBudget.maxSide ?? rawBudget.max_side);
    const vramTotal = readNum(rawBudget.vramTotalBytes ?? rawBudget.vram_total_bytes);
    if (safeMp !== undefined && maxSide !== undefined) {
      const vramReserved = readNum(rawBudget.vramReservedBytes ?? rawBudget.vram_reserved_bytes);
      const ramTotal = readNum(rawBudget.ramTotalBytes ?? rawBudget.ram_total_bytes);
      const unetBytes = readNum(rawBudget.unetBytes ?? rawBudget.unet_bytes);
      const clipBytes = readNum(rawBudget.clipBytes ?? rawBudget.clip_bytes);
      vramBudget = {
        vramTotalBytes: vramTotal ?? 0,
        ...(vramReserved !== undefined ? { vramReservedBytes: vramReserved } : {}),
        ...(ramTotal !== undefined ? { ramTotalBytes: ramTotal } : {}),
        ...(unetBytes !== undefined ? { unetBytes } : {}),
        ...(clipBytes !== undefined ? { clipBytes } : {}),
        ...(typeof rawBudget.usesCfg === "boolean" ? { usesCfg: rawBudget.usesCfg } : {}),
        ...(typeof rawBudget.isMultiRef === "boolean" ? { isMultiRef: rawBudget.isMultiRef } : {}),
        ...(typeof rawBudget.isLayered === "boolean" ? { isLayered: rawBudget.isLayered } : {}),
        ...(typeof rawBudget.usesTiledVae === "boolean" ? { usesTiledVae: rawBudget.usesTiledVae } : {}),
        safeMegapixels: safeMp,
        maxSide: Math.round(maxSide),
      };
    }
  }

  return {
    ok:
      typeof raw.ok === "boolean"
        ? raw.ok
        : missingNodes.length === 0 && missingModels.length === 0,
    missingNodes,
    missingModels,
    pathRemaps,
    ...(vramBudget ? { vramBudget } : {}),
  };
}

export class ComfyUiClient {
  private readonly fetchImpl: ComfyFetch;
  private readonly WebSocketImpl?: ComfyWebSocketConstructor;
  private readonly logger?: ComfyClientLogger;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly defaultTimeoutMs: number;
  private multipartInitialized = false;

  constructor(options: ComfyUiClientOptions = {}) {
    this.fetchImpl =
      options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    this.WebSocketImpl =
      "WebSocketImpl" in options
        ? options.WebSocketImpl
        : typeof globalThis.WebSocket === "function"
          ? (globalThis.WebSocket as unknown as ComfyWebSocketConstructor)
          : undefined;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private logWarn(message: string, context?: unknown): void {
    this.logger?.warn(message, context ? sanitizeLogValue(context) : undefined);
  }

  private async request(
    config: ComfyConnectionConfig,
    path: string,
    init: RequestInit = {},
    options: ComfyRequestOptions = {},
  ): Promise<ComfyResponse> {
    const baseUrl = normalizeComfyBaseUrl(config.baseUrl);
    const url = `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : undefined;
    const controller = new AbortController();

    // Racing (not just aborting) also settles on UXP hosts that ignore the abort
    // signal, and must cover body reads: a stalled body would otherwise hang forever.
    const guard = async <T>(
      operation: () => Promise<T>,
      maxMs?: number,
    ): Promise<T> => {
      if (options.isCancelled?.()) {
        controller.abort();
        throw new ComfyClientError("cancelled", "ComfyUI request cancelled");
      }
      const limits = [
        ...(deadline !== undefined ? [Math.max(0, deadline - Date.now())] : []),
        ...(maxMs !== undefined ? [maxMs] : []),
      ];
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let cancelHandle: ReturnType<typeof setInterval> | undefined;
      const interrupted = new Promise<never>((_resolve, reject) => {
        const interrupt = (error: ComfyClientError) => {
          reject(error);
          controller.abort();
        };
        if (limits.length > 0) {
          timeoutHandle = setTimeout(
            () =>
              interrupt(
                new ComfyClientError(
                  "timeout",
                  `ComfyUI request timed out after ${timeoutMs}ms`,
                ),
              ),
            Math.min(...limits),
          );
        }
        if (options.isCancelled) {
          cancelHandle = setInterval(() => {
            if (options.isCancelled?.()) {
              interrupt(
                new ComfyClientError("cancelled", "ComfyUI request cancelled"),
              );
            }
          }, CANCEL_CHECK_INTERVAL_MS);
        }
      });
      try {
        return await Promise.race([operation(), interrupted]);
      } catch (error) {
        if (options.isCancelled?.()) {
          throw new ComfyClientError("cancelled", "ComfyUI request cancelled", {
            cause: error,
          });
        }
        throw classifyNetworkError(error, baseUrl);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (cancelHandle) clearInterval(cancelHandle);
      }
    };

    const mergedHeaders = new Headers(init.headers);
    const trimmedToken = config.token?.trim();
    if (trimmedToken && !mergedHeaders.has("Authorization")) {
      mergedHeaders.set("Authorization", `Bearer ${trimmedToken}`);
    }

    const raw = await guard(() =>
      this.fetchImpl(url, {
        ...init,
        headers: mergedHeaders,
        signal: controller.signal,
      }),
    );
    const response: ComfyResponse = {
      ok: raw.ok,
      status: raw.status,
      headers: raw.headers,
      text: (maxMs) => guard(() => raw.text(), maxMs),
      arrayBuffer: () => guard(() => raw.arrayBuffer()),
    };

    if (response.status === 401 || response.status === 403) {
      throw await this.httpError(
        response,
        "ComfyUI authentication failed",
        "unauthorized",
      );
    }
    return response;
  }

  private async httpError(
    response: ComfyResponse,
    summary: string,
    code: ComfyClientErrorCode = "http_error",
  ): Promise<ComfyClientError> {
    let detail = "";
    try {
      detail = parseErrorDetail(await response.text(ERROR_BODY_TIMEOUT_MS));
    } catch (error) {
      if (error instanceof ComfyClientError && error.code === "cancelled") {
        return error;
      }
      // The status code alone is still reportable when the body is unreadable.
    }
    return new ComfyClientError(
      code,
      `${summary} (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
      { status: response.status },
    );
  }

  private async parseJsonResponse<T>(
    response: ComfyResponse,
    context: string,
  ): Promise<T> {
    const text = await response.text();
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw new ComfyClientError(
        "protocol_error",
        `Invalid JSON response from ComfyUI (${context})`,
        { status: response.status, cause: error },
      );
    }
  }

  async probeCapabilities(
    config: ComfyConnectionConfig,
    options: ComfyRequestOptions = {},
  ): Promise<ComfyCapabilities> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

    const bridgeResp = await this.request(
      config,
      "/henjicc/ps/capabilities",
      { method: "GET" },
      { ...options, timeoutMs },
    );

    if (bridgeResp.ok) {
      const data = await this.parseJsonResponse<unknown>(
        bridgeResp,
        "/henjicc/ps/capabilities",
      );
      if (isPlainObject(data)) {
        const caps = normalizeCapabilitiesPayload(data);
        assertSupportedProtocol(caps);
        return caps;
      }
    } else if (bridgeResp.status !== 404 && bridgeResp.status !== 405) {
      throw await this.httpError(bridgeResp, "ComfyUI capabilities check failed");
    }

    // Fallback: vanilla ComfyUI server probe
    const statsResp = await this.request(
      config,
      "/system_stats",
      { method: "GET" },
      { ...options, timeoutMs },
    );

    if (!statsResp.ok) {
      throw await this.httpError(statsResp, "ComfyUI /system_stats probe failed");
    }

    const stats = await this.parseJsonResponse<unknown>(
      statsResp,
      "/system_stats",
    );
    const comfyuiVersion =
      isPlainObject(stats) &&
      isPlainObject(stats.system) &&
      typeof stats.system.comfyui_version === "string"
        ? stats.system.comfyui_version
        : undefined;

    return {
      bridgeAvailable: false,
      protocolVersion: 0,
      ...(comfyuiVersion ? { comfyuiVersion } : {}),
      rawBlobTransfer: false,
      workflowSync: false,
      preflight: false,
      rawOutputTransfer: false,
      svgOutput: false,
      jobsApi: false,
    };
  }

  async fetchObjectInfo(
    config: ComfyConnectionConfig,
    nodeClasses?: string[],
    options: ComfyRequestOptions = {},
  ): Promise<Record<string, unknown>> {
    const uniqueClasses = Array.from(
      new Set((nodeClasses ?? []).map((c) => c.trim()).filter(Boolean)),
    );

    if (uniqueClasses.length > 0 && uniqueClasses.length <= 8) {
      const merged: Record<string, unknown> = {};
      for (const cls of uniqueClasses) {
        const resp = await this.request(
          config,
          `/object_info/${encodeURIComponent(cls)}`,
          { method: "GET" },
          options,
        );
        if (resp.status === 404) continue;
        if (!resp.ok) {
          throw await this.httpError(resp, `ComfyUI /object_info/${cls} failed`);
        }
        const chunk = await this.parseJsonResponse<unknown>(
          resp,
          `/object_info/${cls}`,
        );
        if (isPlainObject(chunk)) {
          Object.assign(merged, chunk);
        }
      }
      return merged;
    }

    const resp = await this.request(
      config,
      "/object_info",
      { method: "GET" },
      options,
    );
    if (!resp.ok) {
      throw await this.httpError(resp, "ComfyUI /object_info failed");
    }
    const parsed = await this.parseJsonResponse<unknown>(resp, "/object_info");
    if (!isPlainObject(parsed)) {
      throw new ComfyClientError(
        "protocol_error",
        "Expected JSON object from ComfyUI /object_info",
      );
    }
    return parsed;
  }

  async listRemoteWorkflows(
    config: ComfyConnectionConfig,
    options: ComfyRequestOptions = {},
  ): Promise<ComfyWorkflowSummary[]> {
    const resp = await this.request(
      config,
      "/henjicc/ps/workflows",
      { method: "GET" },
      options,
    );
    if (!resp.ok) {
      throw await this.httpError(resp, "Failed to list remote workflows");
    }
    const parsed = await this.parseJsonResponse<unknown>(
      resp,
      "/henjicc/ps/workflows",
    );
    if (Array.isArray(parsed)) return parsed as ComfyWorkflowSummary[];
    if (isPlainObject(parsed) && Array.isArray(parsed.workflows)) {
      return parsed.workflows as ComfyWorkflowSummary[];
    }
    throw new ComfyClientError(
      "protocol_error",
      "Unexpected response shape from /henjicc/ps/workflows",
    );
  }

  async getRemoteWorkflow(
    config: ComfyConnectionConfig,
    workflowId: string,
    options: ComfyRequestOptions = {},
  ): Promise<HenjiWorkflowPackage> {
    const resp = await this.request(
      config,
      `/henjicc/ps/workflows/${encodeURIComponent(workflowId)}`,
      { method: "GET" },
      options,
    );
    if (!resp.ok) {
      throw await this.httpError(resp, `Failed to fetch remote workflow "${workflowId}"`);
    }
    const parsed = await this.parseJsonResponse<unknown>(
      resp,
      `/henjicc/ps/workflows/${workflowId}`,
    );
    if (!isPlainObject(parsed) || !isPlainObject(parsed.prompt)) {
      throw new ComfyClientError(
        "protocol_error",
        `Invalid workflow package payload for "${workflowId}"`,
      );
    }
    return parsed as unknown as HenjiWorkflowPackage;
  }

  async runPreflight(
    config: ComfyConnectionConfig,
    pkg: Pick<HenjiWorkflowPackage, "id" | "prompt" | "requirements">,
    options: ComfyRequestOptions = {},
  ): Promise<ComfyPreflightResult> {
    const resp = await this.request(
      config,
      "/henjicc/ps/preflight",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workflow_id: pkg.id,
          prompt: pkg.prompt,
          requirements: pkg.requirements,
        }),
      },
      options,
    );
    if (!resp.ok) {
      throw await this.httpError(resp, "ComfyUI preflight failed");
    }
    const parsed = await this.parseJsonResponse<unknown>(
      resp,
      "/henjicc/ps/preflight",
    );
    if (!isPlainObject(parsed)) {
      throw new ComfyClientError(
        "protocol_error",
        "Unexpected preflight response shape",
      );
    }
    return normalizePreflightPayload(parsed);
  }

  async uploadMedia(
    config: ComfyConnectionConfig,
    media: ComfyUploadMedia,
    caps: ComfyCapabilities,
    options: ComfyRequestOptions = {},
  ): Promise<ComfyUploadResult> {
    const baseUrl = normalizeComfyBaseUrl(config.baseUrl);

    if (caps.rawBlobTransfer) {
      let payloadBytes: Uint8Array;
      let formatHeader: string;
      let contentType: string;
      let widthHeader: string | undefined;
      let heightHeader: string | undefined;

      if (media.kind === "raw") {
        // Bridge /blob enforces a 64 MB body ceiling; encode lossless PNG when
        // uncompressed 4K raw RGBA exceeds 60 MB so 4K edit uploads never 413.
        if (
          isLocalOrLanHost(baseUrl) &&
          media.pixels.byteLength <= 60 * 1024 * 1024
        ) {
          payloadBytes = media.pixels;
          formatHeader =
            media.channels === 4
              ? "raw-rgba8"
              : media.channels === 3
                ? "raw-rgb8"
                : "raw-gray8";
          contentType = "application/octet-stream";
          widthHeader = String(media.width);
          heightHeader = String(media.height);
        } else {
          // Use fast level-1 DEFLATE compression so 4K RGBA (64 MB raw) shrinks well
          // below the bridge 64 MB /blob ceiling instead of growing larger with stored PNG.
          payloadBytes = encodeCompressedPng(
            media.pixels,
            media.width,
            media.height,
            media.channels,
            1,
          );
          formatHeader = "image/png";
          contentType = "image/png";
        }
      } else if (media.kind === "dataUrl") {
        const parsed = parseDataUrl(media.dataUrl);
        payloadBytes = parsed ? parsed.bytes : base64ToUint8Array(media.dataUrl);
        formatHeader = parsed?.mimeType ?? detectImageMimeType(payloadBytes);
        contentType = formatHeader;
      } else {
        payloadBytes = media.bytes;
        formatHeader = media.mimeType || detectImageMimeType(payloadBytes);
        contentType = formatHeader;
      }

      const digest = sha256Hex(payloadBytes);

      // 1. Deduplication check: 0 bytes uploaded on cache hit!
      const headResp = await this.request(
        config,
        `/henjicc/ps/blob/${digest}`,
        { method: "HEAD" },
        options,
      );
      if (headResp.status === 200) {
        const cachedPath = headResp.headers.get(HENJI_BRIDGE_HEADERS.inputPath);
        if (cachedPath && cachedPath.trim()) {
          return {
            inputPath: cachedPath.trim(),
            sha256: digest,
            deduplicated: true,
          };
        }
      }

      // 2. Upload raw/encoded blob to bridge endpoint
      const uploadHeaders: Record<string, string> = {
        "Content-Type": contentType,
        [HENJI_BRIDGE_HEADERS.format]: formatHeader,
        [HENJI_BRIDGE_HEADERS.sha256]: digest,
      };
      if (widthHeader && heightHeader) {
        uploadHeaders[HENJI_BRIDGE_HEADERS.width] = widthHeader;
        uploadHeaders[HENJI_BRIDGE_HEADERS.height] = heightHeader;
      }

      const postResp = await this.request(
        config,
        "/henjicc/ps/blob",
        {
          method: "POST",
          headers: uploadHeaders,
          body: toExactArrayBuffer(payloadBytes),
        },
        options,
      );

      if (!postResp.ok) {
        throw await this.httpError(postResp, "ComfyUI bridge blob upload failed");
      }

      const headerPath = postResp.headers.get(HENJI_BRIDGE_HEADERS.inputPath);
      if (headerPath && headerPath.trim()) {
        return {
          inputPath: headerPath.trim(),
          sha256: digest,
          deduplicated: false,
        };
      }

      const body = await this.parseJsonResponse<unknown>(
        postResp,
        "/henjicc/ps/blob",
      );
      if (isPlainObject(body)) {
        const inputPath =
          typeof body.inputPath === "string"
            ? body.inputPath
            : typeof body.input_path === "string"
              ? body.input_path
              : typeof body.name === "string"
                ? body.subfolder
                  ? `${String(body.subfolder)}/${body.name}`
                  : body.name
                : "";
        if (inputPath) {
          return { inputPath, sha256: digest, deduplicated: false };
        }
      }
      throw new ComfyClientError(
        "protocol_error",
        "ComfyUI bridge blob upload did not return an input path",
      );
    }

    // Vanilla ComfyUI fallback: PNG-encode if raw, upload via UXP-safe multipart /upload/image
    let encodedBytes: Uint8Array;
    let mimeType: string;
    if (media.kind === "raw") {
      encodedBytes = encodeCompressedPng(
        media.pixels,
        media.width,
        media.height,
        media.channels,
        1,
      );
      mimeType = "image/png";
    } else if (media.kind === "dataUrl") {
      const parsed = parseDataUrl(media.dataUrl);
      encodedBytes = parsed ? parsed.bytes : base64ToUint8Array(media.dataUrl);
      mimeType = parsed?.mimeType ?? detectImageMimeType(encodedBytes);
    } else {
      encodedBytes = media.bytes;
      mimeType = media.mimeType || detectImageMimeType(encodedBytes);
    }

    const digest = sha256Hex(encodedBytes);
    const filename = `henjicc_${digest.slice(0, 16)}.${extensionForMime(mimeType)}`;

    if (!this.multipartInitialized && typeof FormData !== "undefined") {
      try {
        installUxpMultipartCompatibility();
      } catch (error) {
        this.logWarn("UXP multipart init skipped", { error });
      }
      this.multipartInitialized = true;
    }

    const form = new FormData();
    const blob = new Blob([toExactArrayBuffer(encodedBytes)], { type: mimeType });
    form.append("image", blob, filename);
    form.append("type", "input");
    form.append("overwrite", "true");

    const preparedInit =
      (await prepareUxpMultipart({
        method: "POST",
        body: form,
      })) ?? { method: "POST", body: form };

    const resp = await this.request(
      config,
      "/upload/image",
      preparedInit,
      options,
    );

    if (!resp.ok) {
      throw await this.httpError(resp, "ComfyUI /upload/image failed");
    }

    const parsed = await this.parseJsonResponse<unknown>(resp, "/upload/image");
    if (!isPlainObject(parsed) || typeof parsed.name !== "string") {
      throw new ComfyClientError(
        "protocol_error",
        "ComfyUI /upload/image returned unexpected response",
      );
    }

    const subfolder =
      typeof parsed.subfolder === "string" ? parsed.subfolder : "";
    const inputPath = subfolder ? `${subfolder}/${parsed.name}` : parsed.name;
    return {
      inputPath,
      sha256: digest,
      deduplicated: false,
      name: parsed.name,
      subfolder,
    };
  }

  private async tryParseOptionalJson(response: ComfyResponse): Promise<unknown> {
    try {
      const text = await response.text();
      if (!text.trim()) return undefined;
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  }

  private async cancelPromptSafely(
    config: ComfyConnectionConfig,
    promptId: string,
    caps: ComfyCapabilities | undefined,
    logMessage: string,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.cancelPrompt(config, promptId, caps, {
          timeoutMs: DEFAULT_CANCEL_TIMEOUT_MS,
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, DEFAULT_CANCEL_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      this.logWarn(logMessage, { promptId, error });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async submitPrompt(
    config: ComfyConnectionConfig,
    prompt: ComfyApiPrompt,
    clientId: string,
    options: ComfyRequestOptions & {
      promptId?: string;
      caps?: ComfyCapabilities;
    } = {},
  ): Promise<ComfySubmitPromptResult> {
    if (options.isCancelled?.()) {
      throw new ComfyClientError("cancelled", "ComfyUI request cancelled");
    }

    const requestedPromptId = options.promptId?.trim() || generatePromptUuid();
    const submitTimeoutMs =
      options.timeoutMs ?? DEFAULT_SUBMIT_PROMPT_TIMEOUT_MS;

    try {
      // Do not pass `isCancelled` into the in-flight POST /prompt read: aborting
      // mid-flight drops the server-assigned prompt_id and leaves a zombie job
      // running on ComfyUI. Keep a bounded timeout instead and cancel explicitly
      // once the server confirms acceptance (or fall back to requestedPromptId).
      const resp = await this.request(
        config,
        "/prompt",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt,
            client_id: clientId,
            prompt_id: requestedPromptId,
          }),
        },
        { timeoutMs: submitTimeoutMs },
      );

      const parsed = await this.parseJsonResponse<unknown>(resp, "/prompt");
      if (!isPlainObject(parsed)) {
        throw new ComfyClientError(
          "protocol_error",
          `Unexpected /prompt response (HTTP ${resp.status})`,
          { status: resp.status },
        );
      }

      const nodeErrors = isPlainObject(parsed.node_errors)
        ? parsed.node_errors
        : undefined;
      const hasNodeErrors =
        nodeErrors !== undefined && Object.keys(nodeErrors).length > 0;

      if (!resp.ok || parsed.error || hasNodeErrors) {
        if (options.isCancelled?.()) {
          if (resp.status >= 500) {
            await this.cancelPromptSafely(
              config,
              requestedPromptId,
              options.caps,
              "ComfyUI fallback cancel after /prompt 5xx failed",
            );
          }
          throw new ComfyClientError("cancelled", "ComfyUI request cancelled");
        }
        throw new ComfyClientError(
          "node_errors",
          formatNodeErrors(parsed.error, nodeErrors),
          { status: resp.status, nodeErrors },
        );
      }

      if (typeof parsed.prompt_id !== "string" || !parsed.prompt_id.trim()) {
        throw new ComfyClientError(
          "protocol_error",
          "ComfyUI /prompt succeeded without returning prompt_id",
          { status: resp.status },
        );
      }

      const confirmedPromptId = parsed.prompt_id.trim();
      if (options.isCancelled?.()) {
        await this.cancelPromptSafely(
          config,
          confirmedPromptId,
          options.caps,
          "ComfyUI cancel after in-flight /prompt accept failed",
        );
        throw new ComfyClientError("cancelled", "ComfyUI request cancelled");
      }

      return {
        promptId: confirmedPromptId,
        number: typeof parsed.number === "number" ? parsed.number : undefined,
        nodeErrors,
      };
    } catch (error) {
      if (error instanceof ComfyClientError && error.code === "cancelled") {
        throw error;
      }
      if (options.isCancelled?.()) {
        const notEnqueued =
          error instanceof ComfyClientError &&
          (error.code === "unauthorized" || error.code === "node_errors");
        if (!notEnqueued) {
          await this.cancelPromptSafely(
            config,
            requestedPromptId,
            options.caps,
            "ComfyUI fallback cancel after in-flight /prompt error failed",
          );
        }
        throw new ComfyClientError("cancelled", "ComfyUI request cancelled", {
          cause: error,
        });
      }
      throw error;
    }
  }

  async getHistory(
    config: ComfyConnectionConfig,
    promptId: string,
    options: ComfyRequestOptions = {},
  ): Promise<ComfyHistoryEntry | null> {
    const resp = await this.request(
      config,
      `/history/${encodeURIComponent(promptId)}`,
      { method: "GET" },
      options,
    );
    if (!resp.ok) {
      throw await this.httpError(resp, "ComfyUI /history failed");
    }
    const parsed = await this.parseJsonResponse<unknown>(
      resp,
      `/history/${promptId}`,
    );
    if (!isPlainObject(parsed)) return null;
    const entry = parsed[promptId];
    return isPlainObject(entry) ? (entry as ComfyHistoryEntry) : null;
  }

  async getQueue(
    config: ComfyConnectionConfig,
    options: ComfyRequestOptions = {},
  ): Promise<ComfyQueueSnapshot> {
    const resp = await this.request(
      config,
      "/queue",
      { method: "GET" },
      options,
    );
    if (!resp.ok) {
      throw await this.httpError(resp, "ComfyUI /queue failed");
    }
    const parsed = await this.parseJsonResponse<unknown>(resp, "/queue");
    if (!isPlainObject(parsed)) {
      throw new ComfyClientError(
        "protocol_error",
        "Unexpected /queue response shape",
      );
    }
    return {
      queue_running: Array.isArray(parsed.queue_running)
        ? (parsed.queue_running as unknown[][])
        : [],
      queue_pending: Array.isArray(parsed.queue_pending)
        ? (parsed.queue_pending as unknown[][])
        : [],
    };
  }

  /**
   * Safely cancels a prompt without blindly interrupting another user's running job.
   * Priority:
   * 1. Henji Bridge atomic cancel (`POST /henjicc/ps/jobs/{promptId}/cancel`, 404 degrades)
   * 2. ComfyUI Jobs API (`POST /api/jobs/{promptId}/cancel`)
   * 3. Vanilla `/queue` delete + TOCTOU re-check + targeted `/interrupt`
   */
  async cancelPrompt(
    config: ComfyConnectionConfig,
    promptId: string,
    caps?: ComfyCapabilities,
    options: ComfyRequestOptions = {},
  ): Promise<ComfyCancelResult> {
    const reqOpts: ComfyRequestOptions = {
      ...options,
      timeoutMs: options.timeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS,
    };
    const encodedId = encodeURIComponent(promptId);

    if (caps?.bridgeAvailable && caps?.jobCancel !== false) {
      const bridgeResp = await this.request(
        config,
        `/henjicc/ps/jobs/${encodedId}/cancel`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
        reqOpts,
      );
      if (bridgeResp.ok) {
        const parsed = await this.tryParseOptionalJson(bridgeResp);
        if (isPlainObject(parsed) && typeof parsed.cancelled === "boolean") {
          return { cancelled: parsed.cancelled, method: "bridge_cancel" };
        }
        return { cancelled: true, method: "bridge_cancel" };
      }
      // 404/405/5xx degrades gracefully to the next tier below.
    }

    if (caps?.jobsApi) {
      const resp = await this.request(
        config,
        `/api/jobs/${encodedId}/cancel`,
        { method: "POST" },
        reqOpts,
      );
      if (resp.ok) {
        const parsed = await this.tryParseOptionalJson(resp);
        if (isPlainObject(parsed) && typeof parsed.cancelled === "boolean") {
          return { cancelled: parsed.cancelled, method: "jobs_api" };
        }
        return { cancelled: true, method: "jobs_api" };
      }
    }

    const queue = await this.getQueue(config, reqOpts);

    const isPending = queue.queue_pending.some(
      (entry) => extractQueuePromptId(entry) === promptId,
    );
    if (isPending) {
      const delResp = await this.request(
        config,
        "/queue",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ delete: [promptId] }),
        },
        reqOpts,
      );

      // Re-check /queue to close the pending -> running TOCTOU race: if the worker
      // dequeued this prompt just before POST /queue delete took effect, interrupt it now.
      try {
        const recheckQueue = await this.getQueue(config, reqOpts);
        const promotedToRunning = recheckQueue.queue_running.some(
          (entry) => extractQueuePromptId(entry) === promptId,
        );
        if (promotedToRunning) {
          const intResp = await this.request(
            config,
            "/interrupt",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ prompt_id: promptId }),
            },
            reqOpts,
          );
          return { cancelled: intResp.ok, method: "interrupt" };
        }
      } catch (error) {
        this.logWarn("ComfyUI /queue TOCTOU re-check failed after delete", {
          promptId,
          error,
        });
      }

      return { cancelled: delResp.ok, method: "queue_delete" };
    }

    const isRunning = queue.queue_running.some(
      (entry) => extractQueuePromptId(entry) === promptId,
    );
    if (isRunning) {
      const intResp = await this.request(
        config,
        "/interrupt",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt_id: promptId }),
        },
        reqOpts,
      );
      return { cancelled: intResp.ok, method: "interrupt" };
    }

    return { cancelled: false, method: "not_found" };
  }

  /**
   * Requests ComfyUI to unload loaded models and clear node execution caches (`POST /free`).
   */
  async freeMemory(
    config: ComfyConnectionConfig,
    options: ComfyRequestOptions & {
      unloadModels?: boolean;
      freeMemory?: boolean;
    } = {},
  ): Promise<void> {
    const resp = await this.request(
      config,
      "/free",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          unload_models: options.unloadModels ?? true,
          free_memory: options.freeMemory ?? true,
        }),
      },
      { ...options, timeoutMs: options.timeoutMs ?? 20_000 },
    );
    if (!resp.ok) {
      throw await this.httpError(resp, "ComfyUI /free failed");
    }
  }

  async downloadOutput(
    config: ComfyConnectionConfig,
    fileRef: ComfyRemoteFileRef,
    options: ComfyRequestOptions & {
      raw?: boolean | ComfyRawBlobFormat;
      svg?: boolean;
      caps?: ComfyCapabilities;
      /** Skip PNG + base64 dataUrl encoding when caller only consumes raw pixel bytes (e.g. masks). */
      skipDataUrl?: boolean;
    } = {},
  ): Promise<ComfyDownloadedOutput> {
    const requestOptions: ComfyRequestOptions = {
      isCancelled: options.isCancelled,
      timeoutMs: options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS,
    };
    const normalizedSubfolder = (fileRef.subfolder ?? "").replace(/\\/g, "/");
    const params = new URLSearchParams({
      filename: fileRef.filename,
      subfolder: normalizedSubfolder,
      type: fileRef.type ?? "output",
    });

    const isSvgRequest =
      Boolean(options.svg) || fileRef.filename.toLowerCase().endsWith(".svg");

    if (isSvgRequest && options.caps?.svgOutput) {
      params.set("format", "svg");
      const resp = await this.request(
        config,
        `/henjicc/ps/output?${params.toString()}`,
        { method: "GET" },
        requestOptions,
      );
      if (!resp.ok) {
        throw await this.httpError(resp, "ComfyUI SVG output download failed");
      }
      const rawBytes = new Uint8Array(await resp.arrayBuffer());
      const sanitized = sanitizeSvgBytes(rawBytes);
      return {
        bytes: sanitized.bytes,
        mimeType: "image/svg+xml",
        dataUrl: uint8ArrayToDataUrl(sanitized.bytes, "image/svg+xml"),
        width: sanitized.width,
        height: sanitized.height,
      };
    }

    if (!isSvgRequest && options.raw && options.caps?.rawOutputTransfer) {
      const requestedRawFormat =
        typeof options.raw === "string" ? options.raw : "raw-rgba8";
      params.set("format", requestedRawFormat);
      const resp = await this.request(
        config,
        `/henjicc/ps/output?${params.toString()}`,
        { method: "GET" },
        requestOptions,
      );
      if (!resp.ok) {
        throw await this.httpError(resp, "ComfyUI raw output download failed");
      }
      const bytes = new Uint8Array(await resp.arrayBuffer());
      const rawFormatHeader = resp.headers.get(HENJI_BRIDGE_HEADERS.format);
      const widthHeader = Number(resp.headers.get(HENJI_BRIDGE_HEADERS.width));
      const heightHeader = Number(resp.headers.get(HENJI_BRIDGE_HEADERS.height));
      if (
        rawFormatHeader === "raw-rgba8" ||
        rawFormatHeader === "raw-rgb8" ||
        rawFormatHeader === "raw-gray8"
      ) {
        const channels: 1 | 3 | 4 =
          rawFormatHeader === "raw-rgba8"
            ? 4
            : rawFormatHeader === "raw-rgb8"
              ? 3
              : 1;
        const width = Number.isFinite(widthHeader) ? widthHeader : undefined;
        const height = Number.isFinite(heightHeader) ? heightHeader : undefined;
        let dataUrl = "";
        if (!options.skipDataUrl) {
          const pngBytes =
            width && height ? encodePng(bytes, width, height, channels) : bytes;
          dataUrl = uint8ArrayToDataUrl(pngBytes, "image/png");
        }
        return {
          bytes,
          mimeType: "application/octet-stream",
          dataUrl,
          width,
          height,
          rawFormat: rawFormatHeader,
        };
      }
      const mimeType = detectImageMimeType(bytes);
      return {
        bytes,
        mimeType,
        dataUrl: uint8ArrayToDataUrl(bytes, mimeType),
      };
    }

    const resp = await this.request(
      config,
      `/view?${params.toString()}`,
      { method: "GET" },
      requestOptions,
    );
    if (!resp.ok) {
      throw await this.httpError(resp, "ComfyUI /view download failed");
    }

    const rawBytes = new Uint8Array(await resp.arrayBuffer());
    const contentType = resp.headers.get("content-type")?.split(";")[0]?.trim();
    const looksSvg =
      isSvgRequest ||
      contentType?.toLowerCase() === "image/svg+xml" ||
      isSvgBytes(rawBytes);

    if (looksSvg) {
      const sanitized = sanitizeSvgBytes(rawBytes);
      return {
        bytes: sanitized.bytes,
        mimeType: "image/svg+xml",
        dataUrl: uint8ArrayToDataUrl(sanitized.bytes, "image/svg+xml"),
        width: sanitized.width,
        height: sanitized.height,
      };
    }

    const mimeType =
      contentType && contentType.startsWith("image/")
        ? contentType
        : detectImageMimeType(rawBytes);

    return {
      bytes: rawBytes,
      mimeType,
      dataUrl: uint8ArrayToDataUrl(rawBytes, mimeType),
    };
  }

  /**
   * Watches a submitted prompt via WebSocket + bounded HTTP `/history/{promptId}` fallback.
   * WS drops or missing WebSocket support never lose task completion.
   */
  watchExecution(
    config: ComfyConnectionConfig,
    promptId: string,
    clientId: string,
    options: ComfyWatchOptions = {},
  ): Promise<ComfyHistoryEntry> {
    const baseUrl = normalizeComfyBaseUrl(config.baseUrl);
    const timeoutMs = options.timeoutMs ?? DEFAULT_WATCH_TIMEOUT_MS;
    const disconnectTimeoutMs =
      options.disconnectTimeoutMs ?? DEFAULT_DISCONNECT_TIMEOUT_MS;
    const pollIntervalMs = options.pollIntervalMs ?? this.pollIntervalMs;
    const previewThrottleMs =
      options.previewThrottleMs ?? DEFAULT_PREVIEW_THROTTLE_MS;
    const maxReconnects = options.maxReconnects ?? DEFAULT_MAX_RECONNECTS;

    if (options.isCancelled?.()) {
      return Promise.reject(
        new ComfyClientError("cancelled", "ComfyUI execution cancelled"),
      );
    }

    return new Promise<ComfyHistoryEntry>((resolve, reject) => {
      let settled = false;
      let ws: ComfyWebSocketLike | null = null;
      let reconnectCount = 0;
      let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let cancelTimer: ReturnType<typeof setInterval> | undefined;
      let pollInFlight = false;
      let lastPreviewAt = -Infinity;

      const liveState: ComfyLiveTaskState = {
        phase: "queued",
        stage: "queued",
        progress: 8,
      };
      const nodeWeights = new Map<string, number>();
      const nodeStages = new Map<string, ComfyExecutionStage>();
      const nodeIds = new Set<string>([
        ...Object.keys(options.nodeClasses ?? {}),
        ...Object.keys(options.nodeTitles ?? {}),
      ]);
      let totalWeight = 0;
      for (const id of nodeIds) {
        const meta = classifyComfyNodeStage(
          options.nodeClasses?.[id],
          options.nodeTitles?.[id],
        );
        nodeWeights.set(id, meta.weight);
        nodeStages.set(id, meta.stage);
        totalWeight += meta.weight;
      }
      const completedNodes = new Set<string>();
      let activeNodeId: string | undefined;
      let activeNodeFraction = 0;
      let maxProgress = 8;

      const stageForNode = (nodeId: string): ComfyExecutionStage => {
        const cached = nodeStages.get(nodeId);
        if (cached) return cached;
        return classifyComfyNodeStage(
          options.nodeClasses?.[nodeId],
          options.nodeTitles?.[nodeId],
        ).stage;
      };

      const computeExecutionProgress = (
        step?: number,
        maxSteps?: number,
      ): number => {
        let computed = maxProgress;
        if (totalWeight > 0) {
          let doneWeight = 0;
          for (const doneId of completedNodes) {
            doneWeight += nodeWeights.get(doneId) ?? 0.5;
          }
          if (activeNodeId && !completedNodes.has(activeNodeId)) {
            doneWeight +=
              (nodeWeights.get(activeNodeId) ?? 1) * activeNodeFraction;
          }
          const fraction = Math.max(0, Math.min(1, doneWeight / totalWeight));
          computed = Math.round(10 + fraction * 84);
        } else if (
          step !== undefined &&
          maxSteps !== undefined &&
          maxSteps > 0
        ) {
          const fraction = Math.max(0, Math.min(1, step / maxSteps));
          computed = Math.round(12 + fraction * 80);
        } else {
          computed = Math.max(12, maxProgress);
        }
        maxProgress = Math.max(maxProgress, Math.min(94, computed));
        return maxProgress;
      };

      const emitState = (patch: Partial<ComfyLiveTaskState>) => {
        if (settled) return;
        Object.assign(liveState, patch);
        options.onState?.({ ...liveState });
      };

      const closeSocket = () => {
        if (!ws) return;
        const current = ws;
        ws = null;
        current.onopen = null;
        current.onmessage = null;
        current.onerror = null;
        current.onclose = null;
        try {
          current.close(1000, "done");
        } catch {
          // Ignore close errors on already-closed sockets.
        }
      };

      let stableWsTimer: ReturnType<typeof setTimeout> | undefined;
      const clearStableWsTimer = () => {
        if (stableWsTimer !== undefined) {
          clearTimeout(stableWsTimer);
          stableWsTimer = undefined;
        }
      };

      const cleanup = () => {
        clearStableWsTimer();
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
        if (pollTimer) {
          clearTimeout(pollTimer);
          pollTimer = undefined;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (cancelTimer) {
          clearInterval(cancelTimer);
          cancelTimer = undefined;
        }
        closeSocket();
      };

      const settleResolve = (entry: ComfyHistoryEntry) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(entry);
      };

      const settleReject = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      let wsHealthy = false;
      let recheckPending = false;
      let unreachableSince: number | null = null;
      let lastUnreachableError: ComfyClientError | undefined;
      let needsPostDisconnectCheck = false;
      let missingQueueCount = 0;
      let queueCheckWarned = false;
      let pollFailureCount = 0;
      let pollFailureFirstAt: number | null = null;
      const isWatchCancelled = () => settled || Boolean(options.isCancelled?.());

      const flushPollFailureRecovery = (via: "http" | "ws") => {
        if (pollFailureCount === 0) return;
        const durationMs =
          pollFailureFirstAt !== null
            ? Math.max(0, this.now() - pollFailureFirstAt)
            : 0;
        this.logWarn("ComfyUI history poll recovered", {
          promptId,
          via,
          attempts: pollFailureCount,
          durationMs,
        });
        pollFailureCount = 0;
        pollFailureFirstAt = null;
      };

      const flushPollFailureAbandon = (reason: string, error?: unknown) => {
        if (pollFailureCount === 0) return;
        const durationMs =
          pollFailureFirstAt !== null
            ? Math.max(0, this.now() - pollFailureFirstAt)
            : 0;
        this.logWarn(`ComfyUI history poll gave up (${reason})`, {
          promptId,
          attempts: pollFailureCount,
          durationMs,
          ...(error !== undefined ? errorLogFields(error) : {}),
        });
        pollFailureCount = 0;
        pollFailureFirstAt = null;
      };

      const scheduleNextPoll = () => {
        if (settled) return;
        if (pollTimer) {
          clearTimeout(pollTimer);
        }
        const effectiveInterval =
          wsHealthy && !needsPostDisconnectCheck
            ? Math.max(pollIntervalMs, 6_000)
            : pollIntervalMs;
        pollTimer = setTimeout(() => {
          void checkHistory();
        }, effectiveInterval);
      };

      const checkHistory = async () => {
        if (settled) return;
        if (pollInFlight) {
          recheckPending = true;
          return;
        }
        if (options.isCancelled?.()) {
          settleReject(
            new ComfyClientError("cancelled", "ComfyUI execution cancelled"),
          );
          return;
        }
        pollInFlight = true;
        recheckPending = false;
        try {
          const entry = await this.getHistory(config, promptId, {
            isCancelled: isWatchCancelled,
            timeoutMs: Math.min(timeoutMs, 15_000),
          });
          if (settled) return;

          unreachableSince = null;
          lastUnreachableError = undefined;
          flushPollFailureRecovery("http");

          if (entry && isHistoryComplete(entry)) {
            if (entry.status?.status_str === "error") {
              settleReject(createHistoryError(entry, options.nodeTitles));
              return;
            }
            settleResolve(entry);
            return;
          }

          if (entry) {
            missingQueueCount = 0;
            needsPostDisconnectCheck = false;
            queueCheckWarned = false;
            return;
          }

          if (needsPostDisconnectCheck) {
            let queue: ComfyQueueSnapshot;
            try {
              queue = await this.getQueue(config, {
                isCancelled: isWatchCancelled,
                timeoutMs: Math.min(timeoutMs, 15_000),
              });
            } catch (queueError) {
              if (settled) return;
              if (
                queueError instanceof ComfyClientError &&
                (queueError.code === "cancelled" ||
                  queueError.code === "unauthorized")
              ) {
                settleReject(queueError);
                return;
              }
              // Failed /queue checks are not evidence of task loss.
              missingQueueCount = 0;
              if (!queueCheckWarned) {
                queueCheckWarned = true;
                this.logWarn("ComfyUI post-disconnect /queue check failed", {
                  promptId,
                  ...errorLogFields(queueError),
                });
              }
              return;
            }
            if (settled) return;
            queueCheckWarned = false;

            const inQueue = [
              ...queue.queue_running,
              ...queue.queue_pending,
            ].some((item) => extractQueuePromptId(item) === promptId);
            if (inQueue) {
              missingQueueCount = 0;
              needsPostDisconnectCheck = false;
              return;
            }

            // Guard against the "just left /queue, /history written right after" race.
            try {
              const recheckEntry = await this.getHistory(config, promptId, {
                isCancelled: isWatchCancelled,
                timeoutMs: Math.min(timeoutMs, 15_000),
              });
              if (settled) return;
              if (recheckEntry && isHistoryComplete(recheckEntry)) {
                if (recheckEntry.status?.status_str === "error") {
                  settleReject(
                    createHistoryError(recheckEntry, options.nodeTitles),
                  );
                  return;
                }
                settleResolve(recheckEntry);
                return;
              }
              if (recheckEntry) {
                missingQueueCount = 0;
                needsPostDisconnectCheck = false;
                return;
              }
            } catch (recheckError) {
              if (settled) return;
              if (
                recheckError instanceof ComfyClientError &&
                (recheckError.code === "cancelled" ||
                  recheckError.code === "unauthorized")
              ) {
                settleReject(recheckError);
                return;
              }
              missingQueueCount = 0;
              return;
            }

            missingQueueCount += 1;
            if (missingQueueCount >= 2) {
              const lostError = new ComfyClientError(
                "task_lost",
                t("comfy_error_task_lost"),
                {
                  cause: new Error(
                    `ComfyUI task ${promptId} is no longer in /queue or /history after disconnect`,
                  ),
                },
              );
              this.logWarn("ComfyUI task lost after disconnect", {
                promptId,
                missingChecks: missingQueueCount,
                ...errorLogFields(lostError),
              });
              settleReject(lostError);
              return;
            }
          }
        } catch (error) {
          if (settled) return;
          if (
            error instanceof ComfyClientError &&
            (error.code === "cancelled" || error.code === "unauthorized")
          ) {
            settleReject(error);
            return;
          }
          missingQueueCount = 0;
          const nowMs = this.now();
          pollFailureCount += 1;
          if (pollFailureCount === 1) {
            pollFailureFirstAt = nowMs;
            this.logWarn("ComfyUI history poll transient error", {
              promptId,
              ...errorLogFields(error),
            });
          }

          if (error instanceof ComfyClientError && error.code === "unreachable") {
            needsPostDisconnectCheck = true;
            queueCheckWarned = false;
            lastUnreachableError = error;
            if (unreachableSince === null) {
              unreachableSince = nowMs;
            }
            if (nowMs - unreachableSince >= disconnectTimeoutMs) {
              const rawCause =
                unwrapRootCause(lastUnreachableError) ?? lastUnreachableError;
              const disconnectError = new ComfyClientError(
                "unreachable",
                t("comfy_error_disconnected"),
                { cause: rawCause },
              );
              flushPollFailureAbandon("disconnected", disconnectError);
              settleReject(disconnectError);
              return;
            }
          }
        } finally {
          pollInFlight = false;
          if (!settled) {
            if (recheckPending) {
              recheckPending = false;
              void checkHistory();
            } else {
              scheduleNextPoll();
            }
          }
        }
      };

      const handleTextMessage = (rawText: string) => {
        if (settled) return;
        let msg: unknown;
        try {
          msg = JSON.parse(rawText);
        } catch {
          return;
        }
        if (!isPlainObject(msg) || typeof msg.type !== "string") return;
        const data = isPlainObject(msg.data) ? msg.data : {};
        const msgPromptId =
          typeof data.prompt_id === "string" ? data.prompt_id : undefined;

        if (msgPromptId && msgPromptId !== promptId) {
          return;
        }
        if (msgPromptId === promptId) {
          missingQueueCount = 0;
          needsPostDisconnectCheck = false;
          queueCheckWarned = false;
        }

        switch (msg.type) {
          case "status": {
            const execInfo =
              isPlainObject(data.status) && isPlainObject(data.status.exec_info)
                ? data.status.exec_info
                : undefined;
            if (
              execInfo &&
              typeof execInfo.queue_remaining === "number" &&
              liveState.phase === "queued"
            ) {
              emitState({ queuePosition: execInfo.queue_remaining });
            }
            break;
          }
          case "execution_start": {
            const progress = computeExecutionProgress();
            emitState({
              phase: "executing",
              stage: liveState.stage === "queued" ? "preparing" : liveState.stage,
              progress,
              queuePosition: undefined,
            });
            break;
          }
          case "executing": {
            if (data.node === null || data.node === undefined) {
              // Execution finished for this prompt; verify via authoritative history.
              if (activeNodeId) {
                completedNodes.add(activeNodeId);
                activeNodeId = undefined;
                activeNodeFraction = 0;
              }
              if (msgPromptId === promptId) {
                emitState({
                  phase: "executing",
                  stage: "decoding",
                  progress: Math.max(maxProgress, 94),
                  step: undefined,
                  maxSteps: undefined,
                });
                void checkHistory();
              }
            } else {
              const nodeId = String(data.node);
              if (activeNodeId && activeNodeId !== nodeId) {
                completedNodes.add(activeNodeId);
              }
              activeNodeId = nodeId;
              activeNodeFraction = 0.15;
              const stage = stageForNode(nodeId);
              const progress = computeExecutionProgress();
              emitState({
                phase: "executing",
                stage,
                progress,
                queuePosition: undefined,
                currentNodeId: nodeId,
                currentNodeTitle: options.nodeTitles?.[nodeId],
                step: undefined,
                maxSteps: undefined,
              });
            }
            break;
          }
          case "progress": {
            const step = Number(data.value);
            const maxSteps = Number(data.max);
            const hasValidStep =
              Number.isFinite(step) && Number.isFinite(maxSteps) && maxSteps > 0;
            const nodeId =
              data.node !== undefined ? String(data.node) : activeNodeId;
            if (nodeId) {
              if (activeNodeId && activeNodeId !== nodeId) {
                completedNodes.add(activeNodeId);
              }
              activeNodeId = nodeId;
            }
            if (hasValidStep) {
              activeNodeFraction = Math.max(0, Math.min(1, step / maxSteps));
            }
            const stage = nodeId
              ? stageForNode(nodeId)
              : (liveState.stage ?? "sampling");
            const progress = computeExecutionProgress(
              hasValidStep ? step : undefined,
              hasValidStep ? maxSteps : undefined,
            );
            emitState({
              phase: "executing",
              stage,
              progress,
              queuePosition: undefined,
              ...(hasValidStep ? { step, maxSteps } : {}),
              ...(nodeId
                ? {
                    currentNodeId: nodeId,
                    currentNodeTitle: options.nodeTitles?.[nodeId],
                  }
                : {}),
            });
            break;
          }
          case "progress_state": {
            const nodesMap = isPlainObject(data.nodes) ? data.nodes : null;
            if (!nodesMap) break;
            let runningNodeId: string | undefined;
            let runningStep: number | undefined;
            let runningMax: number | undefined;
            for (const [id, rawEntry] of Object.entries(nodesMap)) {
              if (!isPlainObject(rawEntry)) continue;
              const state = String(rawEntry.state ?? "");
              if (state === "finished") {
                completedNodes.add(id);
              } else if (state === "running") {
                runningNodeId = id;
                const val = Number(rawEntry.value);
                const max = Number(rawEntry.max);
                if (Number.isFinite(val) && Number.isFinite(max) && max > 0) {
                  runningStep = val;
                  runningMax = max;
                }
              }
            }
            if (runningNodeId) {
              activeNodeId = runningNodeId;
              activeNodeFraction =
                runningStep !== undefined && runningMax
                  ? Math.max(0, Math.min(1, runningStep / runningMax))
                  : 0.2;
            }
            const stage = runningNodeId
              ? stageForNode(runningNodeId)
              : (liveState.stage ?? "executing");
            const progress = computeExecutionProgress(runningStep, runningMax);
            emitState({
              phase: "executing",
              stage,
              progress,
              queuePosition: undefined,
              ...(runningNodeId
                ? {
                    currentNodeId: runningNodeId,
                    currentNodeTitle: options.nodeTitles?.[runningNodeId],
                  }
                : {}),
              step: runningStep,
              maxSteps: runningMax,
            });
            break;
          }
          case "execution_cached": {
            if (Array.isArray(data.nodes)) {
              for (const cachedId of data.nodes) {
                completedNodes.add(String(cachedId));
              }
            }
            const progress = computeExecutionProgress();
            emitState({
              phase: "executing",
              stage: liveState.stage === "queued" ? "preparing" : liveState.stage,
              progress,
              queuePosition: undefined,
            });
            break;
          }
          case "execution_success":
            if (msgPromptId === promptId) {
              emitState({
                phase: "executing",
                stage: "decoding",
                progress: Math.max(maxProgress, 94),
              });
              void checkHistory();
            }
            break;
          case "executed":
            if (msgPromptId === promptId) {
              if (data.node !== undefined) {
                completedNodes.add(String(data.node));
              }
              const progress = computeExecutionProgress();
              emitState({ phase: "executing", progress });
            }
            break;
          case "execution_error": {
            const nodeId =
              data.node_id !== undefined && data.node_id !== null
                ? String(data.node_id)
                : undefined;
            const nodeType =
              typeof data.node_type === "string" && data.node_type.trim()
                ? data.node_type.trim()
                : undefined;
            const nodeName =
              (nodeId && options.nodeTitles?.[nodeId]) ||
              (typeof data.node_title === "string" && data.node_title.trim()
                ? data.node_title.trim()
                : undefined);
            const nodeLabel = nodeType ?? nodeId ?? "unknown";
            const errMsg =
              data.exception_message ??
              data.exception_type ??
              "ComfyUI execution error";
            settleReject(
              new ComfyClientError(
                "execution_error",
                `ComfyUI execution failed at ${String(nodeLabel)}: ${String(errMsg)}`,
                {
                  ...(nodeId ? { nodeId } : {}),
                  ...(nodeName ? { nodeName } : {}),
                  ...(nodeType ? { nodeType } : {}),
                },
              ),
            );
            break;
          }
          case "execution_interrupted":
            settleReject(interruptedError());
            break;
        }
      };

      const handleBinaryMessage = (payload: ArrayBuffer | Uint8Array) => {
        if (settled) return;
        const frame = parseBinaryPreviewFrame(payload);
        if (!frame) return;
        if (frame.promptId && frame.promptId !== promptId) return;
        if (frame.promptId === promptId) {
          missingQueueCount = 0;
          needsPostDisconnectCheck = false;
          queueCheckWarned = false;
        }

        const nowMs = this.now();
        if (nowMs - lastPreviewAt < previewThrottleMs) return;
        lastPreviewAt = nowMs;

        const dataUrl = uint8ArrayToDataUrl(frame.bytes, frame.mimeType);
        emitState({ previewUrl: dataUrl });
        options.onPreview?.({
          bytes: frame.bytes,
          mimeType: frame.mimeType,
          dataUrl,
        });
      };

      const connectWebSocket = () => {
        if (settled || !this.WebSocketImpl) return;
        const wsUrl = toWebSocketUrl(
          baseUrl,
          `/ws?clientId=${encodeURIComponent(clientId)}`,
        );

        let socket: ComfyWebSocketLike;
        try {
          socket = new this.WebSocketImpl(wsUrl);
        } catch (error) {
          this.logWarn("ComfyUI WebSocket creation failed; using HTTP poll", {
            error,
          });
          return;
        }

        ws = socket;
        let socketOpened = socket.readyState === 1;
        try {
          socket.binaryType = "arraybuffer";
        } catch {
          // Some test mocks may make binaryType read-only.
        }

        socket.onopen = () => {
          socketOpened = true;
          wsHealthy = true;
          clearStableWsTimer();
          // Only reset backoff after the socket stays open long enough to prove stability,
          // preventing an infinite 500ms reconnect storm if the server closes right after upgrade.
          stableWsTimer = setTimeout(() => {
            stableWsTimer = undefined;
            if (!settled && ws === socket) {
              reconnectCount = 0;
            }
          }, 5_000);
        };

        socket.onmessage = (event) => {
          socketOpened = true;
          wsHealthy = true;
          unreachableSince = null;
          lastUnreachableError = undefined;
          flushPollFailureRecovery("ws");
          const data = event.data;
          if (typeof data === "string") {
            handleTextMessage(data);
          } else if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
            handleBinaryMessage(data);
          }
        };

        socket.onerror = () => {
          // Handled via onclose reconnect / HTTP poll fallback.
        };

        socket.onclose = () => {
          clearStableWsTimer();
          const wasHealthy = ws === socket && wsHealthy;
          if (ws === socket) {
            ws = null;
            wsHealthy = false;
          }
          if (settled) return;
          if (socketOpened) {
            needsPostDisconnectCheck = true;
            queueCheckWarned = false;
          }
          if (wasHealthy || !pollTimer) {
            scheduleNextPoll();
          }
          if (reconnectCount < maxReconnects) {
            const delayMs = Math.min(5_000, 500 * Math.pow(2, reconnectCount));
            reconnectCount += 1;
            reconnectTimer = setTimeout(() => {
              connectWebSocket();
            }, delayMs);
          }
        };
      };

      // Queue waits and slow models can outlast any fixed limit, so the deadline only
      // applies once the server no longer lists the prompt (or cannot be reached).
      const onDeadline = async () => {
        let active = false;
        try {
          const queue = await this.getQueue(config, {
            isCancelled: isWatchCancelled,
            timeoutMs: Math.min(timeoutMs, 15_000),
          });
          active = [...queue.queue_running, ...queue.queue_pending].some(
            (entry) => extractQueuePromptId(entry) === promptId,
          );
        } catch (error) {
          this.logWarn("ComfyUI queue check at deadline failed", {
            promptId,
            error,
          });
        }
        if (settled) return;
        if (active) {
          armDeadline();
          return;
        }
        // It may have just finished: leave room for the history poll to pick it up.
        timeoutTimer = setTimeout(() => {
          const timeoutError = new ComfyClientError(
            "timeout",
            `ComfyUI execution timed out after ${timeoutMs}ms`,
          );
          flushPollFailureAbandon("timeout", timeoutError);
          settleReject(timeoutError);
        }, pollIntervalMs * 3);
      };
      const armDeadline = () => {
        timeoutTimer = setTimeout(() => void onDeadline(), timeoutMs);
      };
      armDeadline();

      if (options.isCancelled) {
        cancelTimer = setInterval(() => {
          if (options.isCancelled?.()) {
            settleReject(
              new ComfyClientError("cancelled", "ComfyUI execution cancelled"),
            );
          }
        }, CANCEL_CHECK_INTERVAL_MS);
      }

      emitState({ phase: "queued", stage: "queued", progress: 8 });
      connectWebSocket();
      scheduleNextPoll();
    });
  }

  /**
   * Reads live hardware utilization from Henji Bridge `/henjicc/ps/telemetry`
   * when available, falling back seamlessly to vanilla ComfyUI `/system_stats`.
   */
  async fetchSystemTelemetry(
    config: ComfyConnectionConfig,
    caps?: ComfyCapabilities | null,
    options: ComfyRequestOptions = {},
  ): Promise<ComfySystemTelemetry | null> {
    const timeoutMs = options.timeoutMs ?? 2_500;
    const readNumber = (val: unknown): number | undefined =>
      typeof val === "number" && Number.isFinite(val) ? val : undefined;
    const readBoolean = (val: unknown): boolean | undefined =>
      typeof val === "boolean" ? val : undefined;
    const readString = (val: unknown): string | undefined =>
      typeof val === "string" && val.trim() ? val.trim() : undefined;
    const cleanGpuName = (val: unknown): string | undefined => {
      if (typeof val !== "string") return undefined;
      const cleaned = val
        .replace(/^cuda:\d+\s+/i, "")
        .replace(/\s*:\s*cudaMallocAsync$/i, "")
        .trim();
      return cleaned || undefined;
    };

    if (caps?.telemetry) {
      try {
        const resp = await this.request(
          config,
          "/henjicc/ps/telemetry",
          { method: "GET" },
          { ...options, timeoutMs },
        );
        if (resp.ok) {
          const data = await this.parseJsonResponse<unknown>(
            resp,
            "/henjicc/ps/telemetry",
          );
          if (isPlainObject(data)) {
            const unifiedMemory = readBoolean(data.unifiedMemory);
            const vramDedicatedTotalBytes = readNumber(
              data.vramDedicatedTotalBytes,
            );
            const vramDedicatedUsedBytes = readNumber(
              data.vramDedicatedUsedBytes,
            );
            const vramSharedTotalBytes = readNumber(data.vramSharedTotalBytes);
            const vramSharedUsedBytes = readNumber(data.vramSharedUsedBytes);
            const physicalRamTotalBytes = readNumber(data.physicalRamTotalBytes);
            const telemetrySource = readString(data.telemetrySource);
            return {
              gpuName: cleanGpuName(data.gpuName),
              gpuUtil: readNumber(data.gpuUtil),
              gpuTemp: readNumber(data.gpuTemp),
              vramUsedBytes: readNumber(data.vramUsedBytes),
              vramTotalBytes: readNumber(data.vramTotalBytes),
              vramReservedBytes: readNumber(data.vramReservedBytes),
              ramUsedBytes: readNumber(data.ramUsedBytes),
              ramTotalBytes: readNumber(data.ramTotalBytes),
              cpuUtil: readNumber(data.cpuUtil),
              queueRunning: readNumber(data.queueRunning),
              queuePending: readNumber(data.queuePending),
              ...(unifiedMemory !== undefined ? { unifiedMemory } : {}),
              ...(vramDedicatedTotalBytes !== undefined
                ? { vramDedicatedTotalBytes }
                : {}),
              ...(vramDedicatedUsedBytes !== undefined
                ? { vramDedicatedUsedBytes }
                : {}),
              ...(vramSharedTotalBytes !== undefined
                ? { vramSharedTotalBytes }
                : {}),
              ...(vramSharedUsedBytes !== undefined
                ? { vramSharedUsedBytes }
                : {}),
              ...(physicalRamTotalBytes !== undefined
                ? { physicalRamTotalBytes }
                : {}),
              ...(telemetrySource ? { telemetrySource } : {}),
            };
          }
        }
      } catch (error) {
        if (error instanceof ComfyClientError && error.code === "cancelled") {
          throw error;
        }
        // Fall through to vanilla /system_stats below.
      }
    }

    const statsResp = await this.request(
      config,
      "/system_stats",
      { method: "GET" },
      { ...options, timeoutMs },
    );
    if (!statsResp.ok) return null;
    const raw = await this.parseJsonResponse<unknown>(
      statsResp,
      "/system_stats",
    );
    if (!isPlainObject(raw)) return null;

    const sys = isPlainObject(raw.system) ? raw.system : undefined;
    const ramTotal = readNumber(sys?.ram_total);
    const ramFree = readNumber(sys?.ram_free);
    const ramUsed =
      ramTotal !== undefined && ramFree !== undefined
        ? Math.max(0, ramTotal - ramFree)
        : undefined;

    const devices = Array.isArray(raw.devices) ? raw.devices : [];
    const primaryDev = devices.find(isPlainObject);
    const gpuName = cleanGpuName(primaryDev?.name);
    const vramTotal = readNumber(primaryDev?.vram_total);
    const vramFree = readNumber(primaryDev?.vram_free);
    const vramUsed =
      vramTotal !== undefined && vramFree !== undefined
        ? Math.max(0, vramTotal - vramFree)
        : undefined;

    return {
      ...(gpuName ? { gpuName } : {}),
      ...(vramUsed !== undefined ? { vramUsedBytes: vramUsed } : {}),
      ...(vramTotal !== undefined ? { vramTotalBytes: vramTotal } : {}),
      ...(ramUsed !== undefined ? { ramUsedBytes: ramUsed } : {}),
      ...(ramTotal !== undefined ? { ramTotalBytes: ramTotal } : {}),
      telemetrySource: "system_stats",
    };
  }
}
