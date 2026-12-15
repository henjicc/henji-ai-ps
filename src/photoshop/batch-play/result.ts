/**
 * Shared Photoshop batchPlay descriptor result validation.
 * Photoshop frequently resolves `action.batchPlay(...)` with an array containing
 * `{ _obj: "error", message: "..." }` instead of rejecting the promise.
 */
export function getBatchPlayDescriptorError(
  descriptor: unknown,
  fallbackMessage = "Photoshop command failed",
): string | null {
  if (!descriptor || typeof descriptor !== "object") {
    return null;
  }
  const record = descriptor as { _obj?: unknown; message?: unknown };
  if (
    typeof record._obj === "string" &&
    record._obj.toLowerCase() === "error"
  ) {
    const message =
      typeof record.message === "string" ? record.message.trim() : "";
    return message || fallbackMessage;
  }
  return null;
}

export interface AssertBatchPlayOptions {
  expectedCount?: number;
  fallbackMessage?: string;
}

export function assertBatchPlaySucceeded<T extends readonly unknown[]>(
  results: T | null | undefined,
  options: AssertBatchPlayOptions = {},
): T {
  const { expectedCount, fallbackMessage = "Photoshop command failed" } =
    options;

  if (!Array.isArray(results) || results.length === 0) {
    throw new Error(`${fallbackMessage}: empty batchPlay result`);
  }

  if (expectedCount !== undefined && results.length < expectedCount) {
    throw new Error(
      `${fallbackMessage}: expected at least ${expectedCount} result(s), received ${results.length}`,
    );
  }

  for (const descriptor of results) {
    if (!descriptor || typeof descriptor !== "object") {
      throw new Error(`${fallbackMessage}: invalid batchPlay descriptor`);
    }
    const errorMessage = getBatchPlayDescriptorError(
      descriptor,
      fallbackMessage,
    );
    if (errorMessage) {
      throw new Error(errorMessage);
    }
  }

  return results;
}
