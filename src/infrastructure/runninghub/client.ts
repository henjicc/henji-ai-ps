import { inspectImageBytes } from "../../core/media/image-inspection";
import { isSvgBytes, sanitizeSvgBytes } from "../../core/media/svg-sanitize";
import type { CancelCheck } from "../../core/types";
import type { ComfyApiPrompt } from "../../core/types/comfyui";
import { t } from "../../i18n";
import { sanitizeLogValue } from "../ai-sdk/logger";
import {
  installUxpMultipartCompatibility,
  prepareUxpMultipart,
} from "../ai-sdk/uxp-multipart";
import { isComfyApiPrompt } from "../comfyui/graph-analyzer";
import { sha256Hex } from "../comfyui/hash";
import {
  base64ToUint8Array,
  detectImageMimeType,
  parseDataUrl,
  uint8ArrayToDataUrl,
} from "../comfyui/png-encoder";
import {
  mapRunningHubApiError,
  RunningHubError,
  sanitizeRunningHubText,
} from "./errors";
import {
  getRunningHubSiteMeta,
  type RunningHubBalanceResult,
  type RunningHubNodeInfo,
  type RunningHubSite,
  type RunningHubSubmitInstanceType,
  type RunningHubSubmitNodeInfo,
} from "./types";

export type RunningHubFetch = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

export interface RunningHubClientOptions {
  fetchImpl?: RunningHubFetch;
  defaultTimeoutMs?: number;
  uploadTimeoutMs?: number;
  downloadTimeoutMs?: number;
}

export interface RunningHubRequestOptions {
  timeoutMs?: number;
  isCancelled?: CancelCheck;
}

export interface RunningHubSubmitOptions extends RunningHubRequestOptions {
  instanceType?: RunningHubSubmitInstanceType;
}

export interface RunningHubWebAppDemoResult {
  webappName: string;
  nodeInfoList: RunningHubNodeInfo[];
  accessEncrypted: boolean;
}

export interface RunningHubWorkflowJsonResult {
  prompt: ComfyApiPrompt;
  name?: string;
}

export interface RunningHubUploadResult {
  fileName: string;
  type?: string;
}

export interface RunningHubSubmitResult {
  taskId: string;
  clientId?: string;
  taskStatus?: string;
  promptTips?: string;
}

export interface RunningHubQueryOutputItem {
  url: string;
  outputType?: string;
}

export interface RunningHubQueryResult {
  taskId: string;
  status: string;
  errorCode: string;
  errorMessage: string;
  results: RunningHubQueryOutputItem[];
  promptTips?: string;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
const CANCEL_CHECK_INTERVAL_MS = 100;
const MAX_DOWNLOAD_IMAGE_BYTES = 128 * 1024 * 1024;
/** Transient server/rate-limit codes tolerated during polling when task status is not FAILED. */
const TRANSIENT_POLL_API_CODES = new Set([
  "1003",
  "1005",
  "1010",
  "1011",
  "500",
  "1000",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer;
  }
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower === "image/jpeg" || lower === "image/jpg") return "jpg";
  if (lower === "image/webp") return "webp";
  return "png";
}

/**
 * Quotes bare integer literals >= 16 digits inside JSON before `JSON.parse` so
 * 19-digit RunningHub Snowflake IDs never lose precision when converted to JS Number.
 * Preserves all string literal contents untouched.
 */
export function parseJsonPreservingLargeIds(rawText: string): unknown {
  let out = "";
  let i = 0;
  const len = rawText.length;

  while (i < len) {
    const ch = rawText[i];

    // Copy string literals verbatim (handling escaped quotes/backslashes).
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        const c = rawText[j];
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      out += rawText.slice(i, j);
      i = j;
      continue;
    }

    // Detect standalone integer tokens outside strings (not decimal/exponent floats).
    if (ch >= "0" && ch <= "9") {
      let j = i;
      while (j < len && rawText[j] >= "0" && rawText[j] <= "9") {
        j += 1;
      }
      const next = j < len ? rawText[j] : "";
      const prev = i > 0 ? rawText[i - 1] : "";
      const isBareLargeInt =
        j - i >= 16 &&
        prev !== "-" &&
        next !== "." &&
        next !== "e" &&
        next !== "E";
      if (isBareLargeInt) {
        out += `"${rawText.slice(i, j)}"`;
      } else {
        out += rawText.slice(i, j);
      }
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }

  return JSON.parse(out);
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const str = String(value).trim();
  return str.length > 0 ? str : undefined;
}

function readOptionalNonNegInt(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  const str = String(value).trim();
  if (!str || !/^\d+$/.test(str)) return undefined;
  const num = Number(str);
  return Number.isSafeInteger(num) && num >= 0 ? num : undefined;
}

function extractPromptTipsError(promptTips: unknown): string {
  if (typeof promptTips !== "string" || !promptTips.trim()) return "";
  try {
    const parsed = JSON.parse(promptTips) as unknown;
    if (!isPlainObject(parsed)) return "";
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim();
    }
    if (isPlainObject(parsed.node_errors)) {
      const keys = Object.keys(parsed.node_errors);
      if (keys.length > 0) {
        return `node_errors: ${keys.join(", ")}`;
      }
    }
  } catch {
    // ignore malformed promptTips
  }
  return "";
}

function normalizeNodeInfoList(raw: unknown): RunningHubNodeInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: RunningHubNodeInfo[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const nodeId =
      item.nodeId === undefined || item.nodeId === null
        ? ""
        : String(item.nodeId).trim();
    const fieldName =
      typeof item.fieldName === "string" ? item.fieldName.trim() : "";
    if (!nodeId || !fieldName) continue;
    const fieldValue =
      item.fieldValue === undefined || item.fieldValue === null
        ? ""
        : String(item.fieldValue);
    out.push({
      nodeId,
      fieldName,
      fieldValue,
      ...(typeof item.nodeName === "string" ? { nodeName: item.nodeName } : {}),
      ...(typeof item.fieldData === "string"
        ? { fieldData: item.fieldData }
        : {}),
      ...(typeof item.fieldType === "string"
        ? { fieldType: item.fieldType }
        : {}),
      ...(typeof item.description === "string"
        ? { description: item.description }
        : {}),
      ...(typeof item.descriptionEn === "string"
        ? { descriptionEn: item.descriptionEn }
        : {}),
    });
  }
  return out;
}

export class RunningHubClient {
  private readonly fetchImpl: RunningHubFetch;
  private readonly defaultTimeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private multipartInitialized = false;

  constructor(options: RunningHubClientOptions = {}) {
    this.fetchImpl =
      options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    this.downloadTimeoutMs =
      options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  }

  private async fetchWithControl(
    url: string,
    init: RequestInit,
    options: {
      timeoutMs: number;
      isCancelled?: CancelCheck;
      /** When false, cancellation is checked before sending, then in-flight requests run until response or timeout. */
      abortOnCancel?: boolean;
      secretKey?: string | null;
      site?: RunningHubSite;
      uncertainOnTransportError?: boolean;
    },
  ): Promise<Response> {
    if (options.isCancelled?.()) {
      throw new RunningHubError("cancelled", "Cancelled", {
        site: options.site,
      });
    }

    const controller =
      typeof AbortController === "function" ? new AbortController() : undefined;
    const startedAt = Date.now();
    const watchCancelInFlight =
      Boolean(options.isCancelled) && options.abortOnCancel !== false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const createTimeoutError = () =>
      new RunningHubError(
        options.uncertainOnTransportError
          ? "submit_uncertain"
          : "network_error",
        options.uncertainOnTransportError
          ? t("rh_error_submit_uncertain")
          : "RunningHub request timed out",
        {
          site: options.site,
          rawMessage: options.uncertainOnTransportError
            ? "RunningHub submit request timed out"
            : "RunningHub request timed out",
        },
      );

    const interrupt = new Promise<never>((_resolve, reject) => {
      if (watchCancelInFlight) {
        timer = setInterval(() => {
          if (options.isCancelled?.()) {
            controller?.abort();
            reject(
              new RunningHubError("cancelled", "Cancelled", {
                site: options.site,
              }),
            );
          } else if (Date.now() - startedAt >= options.timeoutMs) {
            controller?.abort();
            reject(createTimeoutError());
          }
        }, CANCEL_CHECK_INTERVAL_MS);
      } else {
        timeoutTimer = setTimeout(() => {
          controller?.abort();
          reject(createTimeoutError());
        }, options.timeoutMs);
      }
    });

    const reqPromise = (async () => {
      try {
        return await this.fetchImpl(url, {
          ...init,
          ...(controller ? { signal: controller.signal } : {}),
        });
      } catch (error) {
        if (watchCancelInFlight && options.isCancelled?.()) {
          throw new RunningHubError("cancelled", "Cancelled", {
            site: options.site,
            cause: error,
          });
        }
        const safeMsg = sanitizeRunningHubText(
          error instanceof Error ? error.message : String(error),
          options.secretKey,
        );
        if (options.uncertainOnTransportError) {
          throw new RunningHubError(
            "submit_uncertain",
            t("rh_error_submit_uncertain"),
            {
              site: options.site,
              rawMessage: safeMsg,
              cause: error,
            },
          );
        }
        throw new RunningHubError(
          "network_error",
          safeMsg || "RunningHub network request failed",
          {
            site: options.site,
            rawMessage: safeMsg,
            cause: error,
          },
        );
      }
    })();

    reqPromise.catch(() => undefined);

    try {
      return await Promise.race([reqPromise, interrupt]);
    } finally {
      if (timer !== undefined) clearInterval(timer);
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    }
  }

  private async readJsonBody(
    response: Response,
    options: {
      site: RunningHubSite;
      secretKey: string;
      uncertainOnParseError?: boolean;
      taskId?: string;
    },
  ): Promise<Record<string, unknown>> {
    let rawText = "";
    try {
      rawText = await response.text();
    } catch (error) {
      const safe = sanitizeRunningHubText(
        error instanceof Error ? error.message : String(error),
        options.secretKey,
      );
      if (options.uncertainOnParseError) {
        throw new RunningHubError(
          "submit_uncertain",
          t("rh_error_submit_uncertain"),
          {
            site: options.site,
            httpStatus: response.status,
            taskId: options.taskId,
            rawMessage: safe,
            cause: error,
          },
        );
      }
      throw new RunningHubError(
        "network_error",
        safe || `RunningHub response read failed (HTTP ${response.status})`,
        {
          site: options.site,
          httpStatus: response.status,
          taskId: options.taskId,
          rawMessage: safe,
          cause: error,
        },
      );
    }

    let parsed: unknown;
    try {
      parsed = parseJsonPreservingLargeIds(rawText);
    } catch (error) {
      const safe = sanitizeRunningHubText(rawText, options.secretKey);
      if (options.uncertainOnParseError) {
        throw new RunningHubError(
          "submit_uncertain",
          t("rh_error_submit_uncertain"),
          {
            site: options.site,
            httpStatus: response.status,
            taskId: options.taskId,
            rawMessage: safe || `HTTP ${response.status}`,
            cause: error,
          },
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw mapRunningHubApiError({
          apiCode: 401,
          rawMessage: safe || `HTTP ${response.status}`,
          httpStatus: response.status,
          site: options.site,
          taskId: options.taskId,
          secretKey: options.secretKey,
        });
      }
      throw new RunningHubError(
        "api_error",
        `RunningHub returned invalid JSON (HTTP ${response.status})`,
        {
          site: options.site,
          httpStatus: response.status,
          taskId: options.taskId,
          rawMessage: safe,
          cause: error,
        },
      );
    }

    if (!isPlainObject(parsed)) {
      if (options.uncertainOnParseError) {
        throw new RunningHubError(
          "submit_uncertain",
          t("rh_error_submit_uncertain"),
          {
            site: options.site,
            httpStatus: response.status,
            taskId: options.taskId,
          },
        );
      }
      throw new RunningHubError(
        "api_error",
        `Unexpected RunningHub JSON payload (HTTP ${response.status})`,
        { site: options.site, httpStatus: response.status },
      );
    }

    return parsed;
  }

  private assertEnvelopeOk(
    body: Record<string, unknown>,
    options: {
      httpStatus: number;
      site: RunningHubSite;
      secretKey: string;
      messageField?: "msg" | "message";
      taskId?: string;
    },
  ): void {
    const rawCode = body.code;
    const msgField = options.messageField ?? "msg";
    const rawMsg =
      typeof body[msgField] === "string"
        ? (body[msgField] as string)
        : typeof body.msg === "string"
          ? body.msg
          : typeof body.message === "string"
            ? body.message
            : "";

    if (rawCode !== undefined && rawCode !== null) {
      const codeStr = String(rawCode).trim();
      if (codeStr !== "0") {
        throw mapRunningHubApiError({
          apiCode: codeStr,
          rawMessage: rawMsg,
          httpStatus: options.httpStatus,
          site: options.site,
          taskId: options.taskId,
          secretKey: options.secretKey,
        });
      }
      return;
    }

    if (options.httpStatus < 200 || options.httpStatus >= 300) {
      throw mapRunningHubApiError({
        apiCode: options.httpStatus,
        rawMessage: rawMsg || `HTTP ${options.httpStatus}`,
        httpStatus: options.httpStatus,
        site: options.site,
        taskId: options.taskId,
        secretKey: options.secretKey,
      });
    }
  }

  /** POST /uc/openapi/accountStatus */
  async getAccountStatus(
    site: RunningHubSite,
    apiKey: string,
    options: RunningHubRequestOptions = {},
  ): Promise<RunningHubBalanceResult> {
    const meta = getRunningHubSiteMeta(site);
    const resp = await this.fetchWithControl(
      `${meta.origin}/uc/openapi/accountStatus`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ apikey: apiKey }),
      },
      {
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
        isCancelled: options.isCancelled,
        secretKey: apiKey,
        site,
      },
    );

    const body = await this.readJsonBody(resp, { site, secretKey: apiKey });
    this.assertEnvelopeOk(body, {
      httpStatus: resp.status,
      site,
      secretKey: apiKey,
    });

    const data = isPlainObject(body.data) ? body.data : {};
    const points = readOptionalNonEmptyString(data.remainPoint);
    const coins = readOptionalNonEmptyString(data.remainCoins);
    const money = readOptionalNonEmptyString(data.remainMoney);
    const currency = readOptionalNonEmptyString(data.currency);
    const runningTasks = readOptionalNonNegInt(data.currentTaskCounts);

    return {
      site,
      ...(points !== undefined ? { points } : {}),
      ...(coins !== undefined ? { coins } : {}),
      ...(money !== undefined ? { money } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...(runningTasks !== undefined ? { runningTasks } : {}),
    };
  }

  /** GET /api/webapp/apiCallDemo?apiKey=...&webappId=... */
  async getWebAppDemo(
    site: RunningHubSite,
    apiKey: string,
    webappId: string,
    options: RunningHubRequestOptions = {},
  ): Promise<RunningHubWebAppDemoResult> {
    const meta = getRunningHubSiteMeta(site);
    const url = `${meta.origin}/api/webapp/apiCallDemo?apiKey=${encodeURIComponent(apiKey)}&webappId=${encodeURIComponent(webappId)}`;
    const resp = await this.fetchWithControl(
      url,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      },
      {
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
        isCancelled: options.isCancelled,
        secretKey: apiKey,
        site,
      },
    );

    const body = await this.readJsonBody(resp, { site, secretKey: apiKey });
    this.assertEnvelopeOk(body, {
      httpStatus: resp.status,
      site,
      secretKey: apiKey,
    });

    const data = isPlainObject(body.data) ? body.data : null;
    if (!data) {
      throw mapRunningHubApiError({
        apiCode: 901,
        rawMessage: "WEBAPP_NOT_EXISTS",
        httpStatus: resp.status,
        site,
        secretKey: apiKey,
      });
    }

    const webappName =
      typeof data.webappName === "string" && data.webappName.trim()
        ? data.webappName.trim()
        : `App ${webappId.slice(-6)}`;
    const nodeInfoList = normalizeNodeInfoList(data.nodeInfoList);

    return {
      webappName,
      nodeInfoList,
      accessEncrypted: Boolean(data.accessEncrypted),
    };
  }

  /** POST /api/openapi/getJsonApiFormat */
  async getWorkflowApiJson(
    site: RunningHubSite,
    apiKey: string,
    workflowId: string,
    options: RunningHubRequestOptions = {},
  ): Promise<RunningHubWorkflowJsonResult> {
    const meta = getRunningHubSiteMeta(site);
    const resp = await this.fetchWithControl(
      `${meta.origin}/api/openapi/getJsonApiFormat`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          apiKey,
          workflowId,
        }),
      },
      {
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
        isCancelled: options.isCancelled,
        secretKey: apiKey,
        site,
      },
    );

    const body = await this.readJsonBody(resp, { site, secretKey: apiKey });
    this.assertEnvelopeOk(body, {
      httpStatus: resp.status,
      site,
      secretKey: apiKey,
    });

    const data = isPlainObject(body.data) ? body.data : null;
    const rawPrompt = data?.prompt;
    let parsedPrompt: unknown;
    if (typeof rawPrompt === "string") {
      try {
        parsedPrompt = JSON.parse(rawPrompt);
      } catch (error) {
        throw new RunningHubError(
          "api_error",
          "RunningHub workflow JSON is invalid",
          { site, httpStatus: resp.status, cause: error },
        );
      }
    } else if (isPlainObject(rawPrompt)) {
      parsedPrompt = rawPrompt;
    }

    if (!isComfyApiPrompt(parsedPrompt)) {
      throw new RunningHubError(
        "api_error",
        "RunningHub workflow JSON is not a valid ComfyUI API format",
        { site, httpStatus: resp.status },
      );
    }

    const nameCandidate =
      (typeof data?.workflowName === "string" && data.workflowName.trim()) ||
      (typeof data?.name === "string" && data.name.trim()) ||
      undefined;

    return {
      prompt: parsedPrompt,
      ...(nameCandidate ? { name: nameCandidate } : {}),
    };
  }

  /** POST /openapi/v2/media/upload/binary (multipart, field `file`, uses `message` not `msg`) */
  async uploadBinaryImage(
    site: RunningHubSite,
    apiKey: string,
    source: string | { bytes: Uint8Array; mimeType?: string },
    options: RunningHubRequestOptions = {},
  ): Promise<RunningHubUploadResult> {
    let encodedBytes: Uint8Array;
    let mimeType: string;
    if (typeof source === "string") {
      const parsed = parseDataUrl(source);
      if (parsed) {
        encodedBytes = parsed.bytes;
        mimeType = parsed.mimeType || detectImageMimeType(encodedBytes);
      } else {
        encodedBytes = base64ToUint8Array(source);
        mimeType = detectImageMimeType(encodedBytes);
      }
    } else {
      encodedBytes = source.bytes;
      mimeType = source.mimeType || detectImageMimeType(encodedBytes);
    }

    const digest = sha256Hex(encodedBytes);
    const filename = `henji_${digest.slice(0, 16)}.${extensionForMime(mimeType)}`;

    if (!this.multipartInitialized && typeof FormData !== "undefined") {
      try {
        installUxpMultipartCompatibility();
      } catch (error) {
        console.warn(
          "[RunningHub] UXP multipart init skipped",
          sanitizeLogValue(error),
        );
      }
      this.multipartInitialized = true;
    }

    const form = new FormData();
    const blob = new Blob([toExactArrayBuffer(encodedBytes)], {
      type: mimeType,
    });
    form.append("file", blob, filename);

    const preparedInit =
      (await prepareUxpMultipart({
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        body: form,
      })) ?? {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        body: form,
      };

    const meta = getRunningHubSiteMeta(site);
    const resp = await this.fetchWithControl(
      `${meta.origin}/openapi/v2/media/upload/binary`,
      preparedInit,
      {
        timeoutMs: options.timeoutMs ?? this.uploadTimeoutMs,
        isCancelled: options.isCancelled,
        secretKey: apiKey,
        site,
      },
    );

    const body = await this.readJsonBody(resp, { site, secretKey: apiKey });
    this.assertEnvelopeOk(body, {
      httpStatus: resp.status,
      site,
      secretKey: apiKey,
      messageField: "message",
    });

    const data = isPlainObject(body.data) ? body.data : null;
    const fileName =
      typeof data?.fileName === "string" ? data.fileName.trim() : "";
    if (!fileName) {
      throw new RunningHubError(
        "api_error",
        "RunningHub upload succeeded without returning fileName",
        { site, httpStatus: resp.status },
      );
    }

    return {
      fileName,
      ...(typeof data?.type === "string" ? { type: data.type } : {}),
    };
  }

  /** POST /task/openapi/ai-app/run (never retries blindly; in-flight submit waits for response or timeout so cancel does not leak remote billed tasks) */
  async submitWebAppTask(
    site: RunningHubSite,
    apiKey: string,
    webappId: string,
    nodeInfoList: readonly RunningHubSubmitNodeInfo[],
    options: RunningHubSubmitOptions = {},
  ): Promise<RunningHubSubmitResult> {
    const meta = getRunningHubSiteMeta(site);
    const resp = await this.fetchWithControl(
      `${meta.origin}/task/openapi/ai-app/run`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          apiKey,
          webappId,
          nodeInfoList,
          ...(options.instanceType ? { instanceType: options.instanceType } : {}),
        }),
      },
      {
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
        isCancelled: options.isCancelled,
        abortOnCancel: false,
        secretKey: apiKey,
        site,
        uncertainOnTransportError: true,
      },
    );

    const body = await this.readJsonBody(resp, {
      site,
      secretKey: apiKey,
      uncertainOnParseError: true,
    });
    this.assertEnvelopeOk(body, {
      httpStatus: resp.status,
      site,
      secretKey: apiKey,
    });

    const data = isPlainObject(body.data) ? body.data : null;
    const taskId =
      data && data.taskId !== undefined && data.taskId !== null
        ? String(data.taskId).trim()
        : "";
    if (!taskId) {
      throw new RunningHubError(
        "submit_uncertain",
        t("rh_error_submit_uncertain"),
        { site, httpStatus: resp.status },
      );
    }

    return {
      taskId,
      ...(typeof data?.clientId === "string" ? { clientId: data.clientId } : {}),
      ...(typeof data?.taskStatus === "string"
        ? { taskStatus: data.taskStatus }
        : {}),
      ...(typeof data?.promptTips === "string"
        ? { promptTips: data.promptTips }
        : {}),
    };
  }

  /** POST /task/openapi/create (never retries blindly; in-flight submit waits for response or timeout so cancel does not leak remote billed tasks) */
  async submitWorkflowTask(
    site: RunningHubSite,
    apiKey: string,
    workflowId: string,
    nodeInfoList: readonly RunningHubSubmitNodeInfo[],
    options: RunningHubSubmitOptions = {},
  ): Promise<RunningHubSubmitResult> {
    const meta = getRunningHubSiteMeta(site);
    const resp = await this.fetchWithControl(
      `${meta.origin}/task/openapi/create`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          apiKey,
          workflowId,
          ...(nodeInfoList.length > 0 ? { nodeInfoList } : {}),
          ...(options.instanceType ? { instanceType: options.instanceType } : {}),
        }),
      },
      {
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
        isCancelled: options.isCancelled,
        abortOnCancel: false,
        secretKey: apiKey,
        site,
        uncertainOnTransportError: true,
      },
    );

    const body = await this.readJsonBody(resp, {
      site,
      secretKey: apiKey,
      uncertainOnParseError: true,
    });
    this.assertEnvelopeOk(body, {
      httpStatus: resp.status,
      site,
      secretKey: apiKey,
    });

    const data = isPlainObject(body.data) ? body.data : null;
    const taskId =
      data && data.taskId !== undefined && data.taskId !== null
        ? String(data.taskId).trim()
        : "";
    if (!taskId) {
      throw new RunningHubError(
        "submit_uncertain",
        t("rh_error_submit_uncertain"),
        { site, httpStatus: resp.status },
      );
    }

    return {
      taskId,
      ...(typeof data?.clientId === "string" ? { clientId: data.clientId } : {}),
      ...(typeof data?.taskStatus === "string"
        ? { taskStatus: data.taskStatus }
        : {}),
      ...(typeof data?.promptTips === "string"
        ? { promptTips: data.promptTips }
        : {}),
    };
  }

  /** POST /openapi/v2/query */
  async queryTaskV2(
    site: RunningHubSite,
    apiKey: string,
    taskId: string,
    options: RunningHubRequestOptions = {},
  ): Promise<RunningHubQueryResult> {
    const meta = getRunningHubSiteMeta(site);
    const resp = await this.fetchWithControl(
      `${meta.origin}/openapi/v2/query`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ taskId }),
      },
      {
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
        isCancelled: options.isCancelled,
        secretKey: apiKey,
        site,
      },
    );

    const body = await this.readJsonBody(resp, {
      site,
      secretKey: apiKey,
      taskId,
    });

    const status =
      typeof body.status === "string" ? body.status.trim().toUpperCase() : "";
    const errorCode =
      body.errorCode !== undefined && body.errorCode !== null
        ? String(body.errorCode).trim()
        : "";
    const errorMessage =
      typeof body.errorMessage === "string" ? body.errorMessage.trim() : "";
    const promptTips =
      typeof body.promptTips === "string" ? body.promptTips : undefined;
    const resolvedTaskId =
      body.taskId !== undefined && body.taskId !== null
        ? String(body.taskId).trim() || taskId
        : taskId;

    // Terminal FAILED status always fails immediately even when errorCode is 1000/500.
    if (status === "FAILED") {
      const tipsDetail = extractPromptTipsError(promptTips);
      const combined = [errorMessage, tipsDetail].filter(Boolean).join(" / ");
      const rawCode =
        body.code !== undefined && body.code !== null
          ? String(body.code).trim()
          : "";
      throw mapRunningHubApiError({
        apiCode: errorCode || (rawCode && rawCode !== "0" ? rawCode : "1015"),
        rawMessage: combined || "Generation failed",
        httpStatus: resp.status,
        site,
        taskId,
        secretKey: apiKey,
        transientPoll: false,
      });
    }

    // Some gateway responses return `{ code, msg }` even on HTTP 200.
    if (body.code !== undefined && body.code !== null) {
      const codeStr = String(body.code).trim();
      if (codeStr !== "0") {
        const rawMsg =
          typeof body.msg === "string"
            ? body.msg
            : typeof body.message === "string"
              ? body.message
              : "";
        if (codeStr === "804") {
          return {
            taskId: resolvedTaskId,
            status: "RUNNING",
            errorCode: "804",
            errorMessage: errorMessage || rawMsg,
            results: [],
            ...(promptTips ? { promptTips } : {}),
          };
        }
        if (codeStr === "813") {
          return {
            taskId: resolvedTaskId,
            status: "QUEUED",
            errorCode: "813",
            errorMessage: errorMessage || rawMsg,
            results: [],
            ...(promptTips ? { promptTips } : {}),
          };
        }
        throw mapRunningHubApiError({
          apiCode: codeStr,
          rawMessage: rawMsg,
          httpStatus: resp.status,
          site,
          taskId,
          secretKey: apiKey,
          transientPoll: TRANSIENT_POLL_API_CODES.has(codeStr),
        });
      }
    }

    // Even HTTP 200 on /openapi/v2/query can carry errorCode (e.g. 804/813/806/1003) with empty or non-FAILED status.
    if (errorCode && errorCode !== "0" && status !== "SUCCESS") {
      if (errorCode === "804") {
        return {
          taskId: resolvedTaskId,
          status: "RUNNING",
          errorCode: "804",
          errorMessage,
          results: [],
          ...(promptTips ? { promptTips } : {}),
        };
      }
      if (errorCode === "813") {
        return {
          taskId: resolvedTaskId,
          status: "QUEUED",
          errorCode: "813",
          errorMessage,
          results: [],
          ...(promptTips ? { promptTips } : {}),
        };
      }
      const tipsDetail = extractPromptTipsError(promptTips);
      const combined = [errorMessage, tipsDetail].filter(Boolean).join(" / ");
      throw mapRunningHubApiError({
        apiCode: errorCode,
        rawMessage: combined,
        httpStatus: resp.status,
        site,
        taskId,
        secretKey: apiKey,
        transientPoll: TRANSIENT_POLL_API_CODES.has(errorCode),
      });
    }

    const rawResults = Array.isArray(body.results) ? body.results : [];
    const results: RunningHubQueryOutputItem[] = [];
    for (const item of rawResults) {
      if (!isPlainObject(item)) continue;
      const url = typeof item.url === "string" ? item.url.trim() : "";
      if (!url) continue;
      const outputType =
        typeof item.outputType === "string" ? item.outputType.trim() : undefined;
      results.push({
        url,
        ...(outputType ? { outputType } : {}),
      });
    }

    return {
      taskId: resolvedTaskId,
      status: status || (results.length > 0 ? "SUCCESS" : "RUNNING"),
      errorCode,
      errorMessage,
      results,
      ...(promptTips ? { promptTips } : {}),
    };
  }

  /** POST /task/openapi/cancel */
  async cancelTask(
    site: RunningHubSite,
    apiKey: string,
    taskId: string,
    options: { timeoutMs?: number } = {},
  ): Promise<boolean> {
    const meta = getRunningHubSiteMeta(site);
    const resp = await this.fetchWithControl(
      `${meta.origin}/task/openapi/cancel`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          apiKey,
          taskId,
        }),
      },
      {
        timeoutMs: options.timeoutMs ?? 8_000,
        secretKey: apiKey,
        site,
      },
    );

    const body = await this.readJsonBody(resp, {
      site,
      secretKey: apiKey,
      taskId,
    });
    const codeStr =
      body.code !== undefined && body.code !== null
        ? String(body.code).trim()
        : "";
    // 0 = cancelled, 807 = task not found / already finished.
    return codeStr === "0" || codeStr === "807";
  }

  /** Downloads a generated result image WITHOUT sending any API key or Authorization header. */
  async downloadResultImage(
    url: string,
    options: RunningHubRequestOptions & { site?: RunningHubSite; taskId?: string } = {},
  ): Promise<string> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new RunningHubError(
        "download_failed",
        t("rh_error_download_failed"),
        { site: options.site, taskId: options.taskId },
      );
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new RunningHubError(
        "download_failed",
        t("rh_error_download_failed"),
        { site: options.site, taskId: options.taskId },
      );
    }

    const resp = await this.fetchWithControl(
      url,
      {
        method: "GET",
      },
      {
        timeoutMs: options.timeoutMs ?? this.downloadTimeoutMs,
        isCancelled: options.isCancelled,
        site: options.site,
      },
    );

    if (!resp.ok) {
      throw new RunningHubError(
        "download_failed",
        t("rh_error_download_failed"),
        {
          httpStatus: resp.status,
          site: options.site,
          taskId: options.taskId,
        },
      );
    }

    const rawBuf = await resp.arrayBuffer();
    if (options.isCancelled?.()) {
      throw new RunningHubError("cancelled", "Cancelled", {
        site: options.site,
        taskId: options.taskId,
      });
    }
    if (!rawBuf.byteLength || rawBuf.byteLength > MAX_DOWNLOAD_IMAGE_BYTES) {
      throw new RunningHubError(
        "download_failed",
        t("rh_error_download_failed"),
        { site: options.site, taskId: options.taskId },
      );
    }

    const bytes = new Uint8Array(rawBuf);
    const headerMime = resp.headers
      ?.get?.("content-type")
      ?.split(";")[0]
      ?.trim()
      ?.toLowerCase();

    if (headerMime === "image/svg+xml" || isSvgBytes(bytes)) {
      const sanitized = sanitizeSvgBytes(bytes);
      return uint8ArrayToDataUrl(sanitized.bytes, "image/svg+xml");
    }

    const inspected = inspectImageBytes(bytes, headerMime);
    const resolvedMime =
      inspected.format !== "unknown" && inspected.mimeType.startsWith("image/")
        ? inspected.mimeType
        : headerMime && headerMime.startsWith("image/")
          ? headerMime
          : detectImageMimeType(bytes);

    if (!resolvedMime.startsWith("image/")) {
      throw new RunningHubError(
        "non_image_output",
        t("rh_error_non_image_output"),
        { site: options.site, taskId: options.taskId },
      );
    }

    return uint8ArrayToDataUrl(bytes, resolvedMime);
  }
}
