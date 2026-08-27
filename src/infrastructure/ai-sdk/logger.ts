import type { LogContext, Logger } from "@henjicc/ai-sdk/runtime";

export interface UxpLogSink {
  info(message: string, context?: unknown): void;
  warn(message: string, context?: unknown): void;
  error(message: string, context?: unknown): void;
}

const SENSITIVE_KEY =
  /(?:authorization|api[-_]?key|token|secret|password|credential|signature)/i;
const AUTH_VALUE = /\b(Bearer|Key)\s+[^\s,;]+/gi;
const DATA_URI = /(data:[^;,]+;base64,)([a-z0-9+/=]+)/gi;
const BASE64_VALUE = /^[a-z0-9+/=]+$/i;
const MAX_LOG_DEPTH = 6;

function sanitizeString(value: string): string {
  const withoutCredentials = value.replace(AUTH_VALUE, "$1 [REDACTED]");
  const withoutData = withoutCredentials.replace(
    DATA_URI,
    (_match, prefix: string, payload: string) =>
      `${prefix}[BASE64:${payload.length} chars]`,
  );

  if (withoutData.length >= 256 && BASE64_VALUE.test(withoutData)) {
    return `[BASE64:${withoutData.length} chars]`;
  }

  try {
    const url = new URL(withoutData);
    if (url.protocol === "http:" || url.protocol === "https:") {
      const suffix = url.search || url.hash ? "?[REDACTED]" : "";
      return `${url.origin}${url.pathname}${suffix}`;
    }
  } catch {
    // Most log strings are not URLs.
  }

  return withoutData;
}

function sanitizeValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === "string") return sanitizeString(value);
  if (typeof value !== "object" || value === null) return value;
  if (depth >= MAX_LOG_DEPTH) return "[TRUNCATED]";
  if (seen.has(value)) return "[CIRCULAR]";

  seen.add(value);

  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeString(value.message),
    };
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, seen, depth + 1));
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SENSITIVE_KEY.test(key)
        ? "[REDACTED]"
        : sanitizeValue(item, seen, depth + 1),
    ]),
  );
}

export function sanitizeLogValue(value: unknown): unknown {
  return sanitizeValue(value, new WeakSet<object>(), 0);
}

function sanitizeLogContext(context: LogContext | undefined): unknown {
  return context ? sanitizeLogValue(context) : undefined;
}

export function createRedactingLogger(sink: UxpLogSink): Logger {
  return {
    info(message, context) {
      sink.info(sanitizeString(message), sanitizeLogContext(context));
    },
    warn(message, context) {
      sink.warn(sanitizeString(message), sanitizeLogContext(context));
    },
    error(message, context) {
      sink.error(sanitizeString(message), sanitizeLogContext(context));
    },
  };
}
