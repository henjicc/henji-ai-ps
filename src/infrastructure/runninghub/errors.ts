import { t } from "../../i18n";
import type { RunningHubSite } from "./types";

export type RunningHubErrorCode =
  | "missing_key"
  | "invalid_key"
  | "free_user"
  | "insufficient_balance"
  | "concurrency_limit"
  | "instance_not_found"
  | "workflow_not_ready"
  | "app_not_found"
  | "workflow_not_found"
  | "params_mismatch"
  | "content_moderation"
  | "real_people_prohibited"
  | "submit_uncertain"
  | "poll_timeout"
  | "poll_interrupted"
  | "non_image_output"
  | "image_required"
  | "download_failed"
  | "entry_not_found"
  | "invalid_input"
  | "resume_key_mismatch"
  | "cancelled"
  | "network_error"
  | "api_error";

export interface RunningHubErrorDetails {
  apiCode?: string;
  httpStatus?: number;
  site?: RunningHubSite;
  taskId?: string;
  rawMessage?: string;
  retryableSubmit?: boolean;
  /** `true` = tolerate as transient during polling; `false` = fail polling immediately (e.g. FAILED status). */
  transientPoll?: boolean;
  cause?: unknown;
}

const QUERY_APIKEY_RE = /([?&](?:apiKey|apikey|token)=)[^&#\s"'<>]+/gi;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi;
const INLINE_KEY_RE =
  /\b(api[-_]?key|apikey|authorization|token|secret)\s*([:=])\s*[^\s,;'"&)\]}]+/gi;

/** Strips API keys, Bearer headers, and query credentials from any RunningHub text. */
export function sanitizeRunningHubText(
  raw: string,
  secretKey?: string | null,
): string {
  if (!raw) return "";
  let out = raw.replace(/[\r\n\t]+/g, " ").trim();
  if (secretKey && secretKey.trim().length >= 4) {
    const cleanSecret = secretKey.trim();
    out = out.split(cleanSecret).join("[REDACTED]");
    try {
      const encoded = encodeURIComponent(cleanSecret);
      if (encoded !== cleanSecret) {
        out = out.split(encoded).join("[REDACTED]");
      }
    } catch {
      // ignore
    }
  }
  out = out.replace(QUERY_APIKEY_RE, "$1[REDACTED]");
  out = out.replace(BEARER_RE, "$1[REDACTED]");
  out = out.replace(INLINE_KEY_RE, "$1$2[REDACTED]");
  return out.length > 320 ? `${out.slice(0, 317)}...` : out;
}

export class RunningHubError extends Error {
  readonly kind: RunningHubErrorCode;
  /** Exposed as `code` & `status` & `details` so `extractTaskErrorPatch` populates task diagnostics. */
  readonly code: string;
  readonly apiCode?: string;
  readonly status?: number;
  readonly site?: RunningHubSite;
  readonly taskId?: string;
  readonly rawMessage?: string;
  readonly retryableSubmit: boolean;
  readonly transientPoll?: boolean;
  readonly details: {
    site?: RunningHubSite;
    taskId?: string;
    apiCode?: string;
    status?: number;
  };
  readonly cause?: unknown;

  constructor(
    kind: RunningHubErrorCode,
    message: string,
    options: RunningHubErrorDetails = {},
  ) {
    super(message);
    this.name = "RunningHubError";
    this.kind = kind;
    this.apiCode = options.apiCode;
    this.code = options.apiCode ? `rh_${options.apiCode}` : `rh_${kind}`;
    this.status = options.httpStatus;
    this.site = options.site;
    this.taskId = options.taskId;
    this.rawMessage = options.rawMessage;
    this.retryableSubmit = Boolean(options.retryableSubmit);
    this.transientPoll = options.transientPoll;
    this.details = {
      ...(options.site ? { site: options.site } : {}),
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.apiCode ? { apiCode: options.apiCode } : {}),
      ...(options.httpStatus !== undefined ? { status: options.httpStatus } : {}),
    };
    this.cause = options.cause;
  }
}

export function isRunningHubCancelledError(error: unknown): boolean {
  if (error instanceof RunningHubError && error.kind === "cancelled") {
    return true;
  }
  if (error instanceof Error) {
    return error.message === "Cancelled" || error.message === "cancelled";
  }
  return false;
}

const INVALID_KEY_CODES = new Set(["802", "806", "811", "1002", "332", "401"]);
const INSUFFICIENT_BALANCE_CODES = new Set(["416", "812"]);
const CONCURRENCY_LIMIT_CODES = new Set(["421", "415", "1520"]);
const PARAMS_MISMATCH_CODES = new Set(["803", "433"]);

/**
 * Maps a RunningHub API error code and message into a concise localized error
 * while preserving the numeric code for diagnostics and stripping any secrets.
 */
export function mapRunningHubApiError(input: {
  apiCode: number | string;
  rawMessage?: string;
  httpStatus?: number;
  site?: RunningHubSite;
  taskId?: string;
  secretKey?: string | null;
  transientPoll?: boolean;
}): RunningHubError {
  const codeStr = String(input.apiCode).trim();
  const safeDetail = sanitizeRunningHubText(
    input.rawMessage ?? "",
    input.secretKey,
  );
  const baseDetails: RunningHubErrorDetails = {
    apiCode: codeStr,
    httpStatus: input.httpStatus,
    site: input.site,
    taskId: input.taskId,
    rawMessage: safeDetail || undefined,
    ...(input.transientPoll !== undefined
      ? { transientPoll: input.transientPoll }
      : {}),
  };

  const is301UserNotExist =
    codeStr === "301" && /user\s*not\s*exist/i.test(safeDetail);

  if (INVALID_KEY_CODES.has(codeStr) || is301UserNotExist) {
    return new RunningHubError("invalid_key", t("rh_error_invalid_key"), baseDetails);
  }
  if (codeStr === "801") {
    return new RunningHubError("free_user", t("rh_error_free_user"), baseDetails);
  }
  if (INSUFFICIENT_BALANCE_CODES.has(codeStr)) {
    return new RunningHubError(
      "insufficient_balance",
      t("rh_error_insufficient_balance"),
      baseDetails,
    );
  }
  if (CONCURRENCY_LIMIT_CODES.has(codeStr)) {
    return new RunningHubError(
      "concurrency_limit",
      t("rh_error_concurrency_limit"),
      {
        ...baseDetails,
        // Per RunningHub contract, only 421/415 explicitly indicate task was not created.
        retryableSubmit: codeStr === "421" || codeStr === "415",
      },
    );
  }
  if (codeStr === "435") {
    return new RunningHubError(
      "instance_not_found",
      t("rh_error_instance_not_found"),
      baseDetails,
    );
  }
  if (codeStr === "810") {
    return new RunningHubError(
      "workflow_not_ready",
      t("rh_error_workflow_not_ready"),
      baseDetails,
    );
  }
  if (codeStr === "901") {
    return new RunningHubError(
      "app_not_found",
      t("rh_error_app_not_found"),
      baseDetails,
    );
  }
  if (codeStr === "380") {
    return new RunningHubError(
      "workflow_not_found",
      t("rh_error_workflow_not_found"),
      baseDetails,
    );
  }
  if (PARAMS_MISMATCH_CODES.has(codeStr)) {
    return new RunningHubError(
      "params_mismatch",
      t("rh_error_params_mismatch"),
      baseDetails,
    );
  }
  if (codeStr === "1501") {
    return new RunningHubError(
      "content_moderation",
      t("rh_error_content_moderation"),
      baseDetails,
    );
  }
  if (codeStr === "1505") {
    return new RunningHubError(
      "real_people_prohibited",
      t("rh_error_real_people_prohibited"),
      baseDetails,
    );
  }

  return new RunningHubError(
    "api_error",
    t("rh_error_unknown_code", {
      code: codeStr || "unknown",
      detail: safeDetail || "unknown error",
    }),
    baseDetails,
  );
}
