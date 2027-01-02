import type {
  GenerationClient,
  GenerationClientResult,
} from "@henjicc/ai-sdk/generation/core";
import { AiRuntimeError, cancelledError } from "@henjicc/ai-sdk/runtime";

import type { CancelCheck, GenPayload } from "../../core/types";
import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import {
  emitTaskDiagnosticPatch,
  emitTaskTraceEvent,
  extractTaskErrorPatch,
} from "../../core/types/task-diagnostic";
import { getApiKey, isProviderEnabled } from "../storage";
import { createPhotoshopGenerationClient } from "./application-profile";
import {
  assertProviderCanResume,
  assertProviderEnabledForSubmission,
  assertProviderReadyForSubmission,
  computeCredentialFingerprint,
  resolveProviderIdForSdkModel,
} from "./provider-policy";
import {
  createScopedCredentialReader,
  createUxpRuntimeContext,
  type GenerationCredentialReader,
  type ScopedCredentialReader,
  type UxpFetch,
  type UxpRuntimeDependencies,
} from "./runtime";
import { getSdkGenerationBinding } from "./generation-registry";
import { buildMinimalCheckpointParams } from "./checkpoint-params";

const DEFAULT_OPERATION_TIMEOUT_MS = 15 * 60 * 1_000;
const DEFAULT_CANCEL_CHECK_INTERVAL_MS = 50;

export interface SdkGenerationRequest {
  legacyModelId: string;
  payload: GenPayload;
  requestId: string;
  isCancelled?: CancelCheck;
  onPending?: (checkpoint: GenerationCheckpoint) => Promise<void>;
  resume?: GenerationCheckpoint;
  /** Manual user-triggered resume is allowed on disabled providers (Record 004). */
  resumeTrigger?: "manual" | "auto";
}

export interface SdkGenerationBridgeOptions {
  /** Shared client (kept for low-level tests that inject a prebuilt client). */
  client?: GenerationClient;
  /** Per-task runtime dependencies; each task gets an isolated credential scope and client. */
  runtimeDependencies?: UxpRuntimeDependencies;
  /** Provider availability checker; defaults to enabled for custom prebuilt-client tests. */
  isProviderEnabled?: (providerId: string) => boolean;
  operationTimeoutMs?: number;
  cancelCheckIntervalMs?: number;
  onIdle?: () => void;
}

type InvalidationReason = "cancelled" | "timeout" | "disposed";

interface ActiveTaskHandle {
  client: GenerationClient;
  taskId: string;
  credentials?: ScopedCredentialReader;
  ownedClient: boolean;
  invalidate: (reason: InvalidationReason) => void;
}

function resultUrls(result: GenerationClientResult): string[] {
  if (result.status === "failed") {
    throw new AiRuntimeError(
      "provider_task_failed",
      "SDK generation returned a failed task",
    );
  }
  const urls = result.urls.map((url) => url.trim()).filter(Boolean);
  if (result.status === "completed" && urls.length === 0) {
    throw new AiRuntimeError(
      "empty_result",
      "SDK generation completed without a result URL",
    );
  }
  return urls;
}

export class SdkGenerationBridge {
  private readonly sharedClient?: GenerationClient;
  private readonly runtimeDependencies?: UxpRuntimeDependencies;
  private readonly checkProviderEnabled?: (providerId: string) => boolean;
  private readonly operationTimeoutMs: number;
  private readonly cancelCheckIntervalMs: number;
  private readonly onIdle?: () => void;
  private readonly activeRuns = new Map<string, Promise<string[]>>();
  private readonly detailedRuns = new Map<
    string,
    Promise<GenerationClientResult>
  >();
  private readonly activeTaskHandles = new Map<string, ActiveTaskHandle>();
  private disposed = false;

  constructor(options: SdkGenerationBridgeOptions) {
    if (!options.client && !options.runtimeDependencies) {
      throw new Error(
        "SdkGenerationBridge requires either client or runtimeDependencies",
      );
    }
    this.sharedClient = options.client;
    this.runtimeDependencies = options.runtimeDependencies;
    this.checkProviderEnabled = options.isProviderEnabled;
    this.operationTimeoutMs =
      options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
    this.cancelCheckIntervalMs =
      options.cancelCheckIntervalMs ?? DEFAULT_CANCEL_CHECK_INTERVAL_MS;
    this.onIdle = options.onIdle;
  }

  supports(legacyModelId: string): boolean {
    return getSdkGenerationBinding(legacyModelId) !== undefined;
  }

  /**
   * Pre-capture submission precheck using this bridge's own provider & credential policy.
   */
  async assertCanSubmit(legacyModelId: string): Promise<void> {
    if (this.disposed) {
      throw new AiRuntimeError(
        "client_disposed",
        "SDK generation bridge has been disposed",
      );
    }
    const binding = getSdkGenerationBinding(legacyModelId);
    if (!binding) {
      throw new AiRuntimeError(
        "sdk_binding_missing",
        `Registered Photoshop model has no SDK binding: ${legacyModelId}`,
      );
    }
    const providerId = resolveProviderIdForSdkModel(binding.sdkModelId);
    if (!providerId) return;
    if (this.checkProviderEnabled) {
      assertProviderEnabledForSubmission(providerId, {
        isEnabled: this.checkProviderEnabled,
      });
    }
    if (this.runtimeDependencies) {
      await assertProviderReadyForSubmission(providerId, {
        isEnabled: this.checkProviderEnabled ?? (() => true),
        readCredential: this.runtimeDependencies.readGenerationCredential,
      });
    }
  }

  generate(request: SdkGenerationRequest): Promise<string[]> {
    if (this.disposed) {
      throw new AiRuntimeError(
        "client_disposed",
        "SDK generation bridge has been disposed",
      );
    }

    const active = this.activeRuns.get(request.requestId);
    if (active) return active;

    const run = this.generateDetailed(request)
      .then(resultUrls)
      .finally(() => {
        if (this.activeRuns.get(request.requestId) === run) {
          this.activeRuns.delete(request.requestId);
        }
      });
    this.activeRuns.set(request.requestId, run);
    return run;
  }

  generateDetailed(
    request: SdkGenerationRequest,
  ): Promise<GenerationClientResult> {
    if (this.disposed)
      throw new AiRuntimeError(
        "client_disposed",
        "SDK generation bridge has been disposed",
      );
    const active = this.detailedRuns.get(request.requestId);
    if (active) return active;
    const run = this.execute(request).finally(() => {
      if (this.detailedRuns.get(request.requestId) === run) {
        this.detailedRuns.delete(request.requestId);
        if (this.detailedRuns.size === 0) this.onIdle?.();
      }
    });
    this.detailedRuns.set(request.requestId, run);
    return run;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const handles = [...this.activeTaskHandles.values()];
    this.activeRuns.clear();
    this.detailedRuns.clear();
    this.activeTaskHandles.clear();
    for (const handle of handles) {
      handle.invalidate("disposed");
      handle.credentials?.clear();
      if (handle.ownedClient) {
        handle.client.dispose();
      }
    }
    this.sharedClient?.dispose();
    this.onIdle?.();
  }

  private createTaskExecution(
    requestId: string,
    onHttpStatus: (status: number) => void,
  ): {
    client: GenerationClient;
    credentials?: ScopedCredentialReader;
    ownedClient: boolean;
  } {
    if (this.runtimeDependencies) {
      const credentials = createScopedCredentialReader(
        this.runtimeDependencies.readGenerationCredential,
      );
      const baseFetcher = this.runtimeDependencies.fetcher;
      const instrumentedFetcher: UxpFetch = async (url, init) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const isUpload =
          (method === "POST" || method === "PUT") &&
          ((typeof FormData !== "undefined" &&
            init?.body instanceof FormData) ||
            init?.body instanceof ArrayBuffer ||
            ArrayBuffer.isView(init?.body) ||
            /\/upload/i.test(url));
        if (isUpload) {
          emitTaskTraceEvent(requestId, "upload", {
            detail: "media_upload",
            dedupeSameStage: true,
          });
        }
        const resp = await baseFetcher(url, init);
        if (typeof resp?.status === "number" && resp.status >= 100) {
          onHttpStatus(resp.status);
        }
        return resp;
      };
      const runtime = createUxpRuntimeContext({
        ...this.runtimeDependencies,
        fetcher: instrumentedFetcher,
        readGenerationCredential: credentials.read,
      });
      return {
        client: createPhotoshopGenerationClient(runtime),
        credentials,
        ownedClient: true,
      };
    }
    return {
      client: this.sharedClient!,
      ownedClient: false,
    };
  }

  private async execute(
    request: SdkGenerationRequest,
  ): Promise<GenerationClientResult> {
    const binding = getSdkGenerationBinding(request.legacyModelId);
    if (!binding) {
      throw new AiRuntimeError(
        "provider_not_found",
        `No SDK generation binding for model: ${request.legacyModelId}`,
      );
    }

    if (request.resume && request.resume.sdkModelId !== binding.sdkModelId) {
      throw new Error("Saved task model no longer matches the SDK binding");
    }

    const providerId = resolveProviderIdForSdkModel(binding.sdkModelId);
    let lastHttpStatus: number | undefined;
    let lastErrorHttpStatus: number | undefined;
    const { client, credentials, ownedClient } = this.createTaskExecution(
      request.requestId,
      (status) => {
        lastHttpStatus = status;
        if (status >= 400) {
          lastErrorHttpStatus = status;
        }
      },
    );
    const taskCredentialReader: GenerationCredentialReader | undefined =
      credentials?.read;

    let activeSdkTaskId = request.resume?.taskId ?? request.requestId;
    let cancelTimer: ReturnType<typeof setInterval> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let invalidatedReason: InvalidationReason | null = null;
    let rejectInvalidated: ((error: Error) => void) | undefined;

    const clearTimers = () => {
      if (cancelTimer) {
        clearInterval(cancelTimer);
        cancelTimer = undefined;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };

    const invalidationError = (reason: InvalidationReason): Error =>
      reason === "timeout"
        ? new AiRuntimeError(
            "sdk_generation_timeout",
            `SDK generation timed out after ${this.operationTimeoutMs}ms`,
          )
        : cancelledError(request.requestId);

    const cancelActive = () => {
      client.cancel({
        namespace: "generation",
        taskId: activeSdkTaskId,
      });
    };

    const invalidate = (reason: InvalidationReason) => {
      if (invalidatedReason) return;
      invalidatedReason = reason;
      clearTimers();
      cancelActive();
      rejectInvalidated?.(invalidationError(reason));
    };

    const assertExecutionActive = () => {
      if (invalidatedReason) {
        throw invalidationError(invalidatedReason);
      }
      if (this.disposed) {
        invalidate("disposed");
        throw invalidationError("disposed");
      }
      if (request.isCancelled?.()) {
        invalidate("cancelled");
        throw invalidationError("cancelled");
      }
    };

    const handle: ActiveTaskHandle = {
      client,
      taskId: activeSdkTaskId,
      credentials,
      ownedClient,
      invalidate,
    };

    try {
      assertExecutionActive();

      if (providerId) {
        if (request.resume) {
          await assertProviderCanResume({
            providerId,
            checkpoint: request.resume,
            manual: request.resumeTrigger === "manual",
            isEnabled: this.checkProviderEnabled ?? (() => true),
            readCredential: taskCredentialReader,
            requireFingerprint: Boolean(taskCredentialReader),
          });
        } else {
          if (this.checkProviderEnabled) {
            assertProviderEnabledForSubmission(providerId, {
              isEnabled: this.checkProviderEnabled,
            });
          }
          if (taskCredentialReader) {
            await assertProviderReadyForSubmission(providerId, {
              isEnabled: this.checkProviderEnabled ?? (() => true),
              readCredential: taskCredentialReader,
            });
          }
        }
      }

      const params =
        request.resume?.params ?? (await binding.toSdkParams(request.payload));

      assertExecutionActive();

      this.activeTaskHandles.set(request.requestId, handle);
      if (request.isCancelled) {
        cancelTimer = setInterval(() => {
          if (request.isCancelled?.()) invalidate("cancelled");
        }, this.cancelCheckIntervalMs);
      }

      const invalidationPromise = new Promise<never>((_resolve, reject) => {
        rejectInvalidated = reject;
        timeoutTimer = setTimeout(() => {
          invalidate("timeout");
        }, this.operationTimeoutMs);
      });

      const operation = async (): Promise<GenerationClientResult> => {
        if (request.resume) {
          activeSdkTaskId = request.resume.taskId;
          handle.taskId = activeSdkTaskId;
          assertExecutionActive();
          emitTaskTraceEvent(request.requestId, "polling", {
            detail: "resume",
            dedupeSameStage: true,
            patch: {
              ...(providerId ? { providerId } : {}),
              providerTaskId: request.resume.taskId,
            },
          });
          const completed = await client.continuePolling({
            modelId: binding.sdkModelId,
            taskId: request.resume.taskId,
            params,
            requestId: request.requestId,
          });
          assertExecutionActive();
          resultUrls(completed);
          if (completed.status !== "completed")
            throw new AiRuntimeError(
              "provider_task_failed",
              "SDK polling did not complete",
            );
          return completed;
        }

        assertExecutionActive();
        if (
          Array.isArray(request.payload._imagesToUpload) &&
          request.payload._imagesToUpload.length > 0
        ) {
          emitTaskTraceEvent(request.requestId, "upload", {
            detail: "inputs",
            dedupeSameStage: true,
            meta: { count: request.payload._imagesToUpload.length },
          });
        }
        emitTaskTraceEvent(request.requestId, "submit", {
          detail: binding.sdkModelId,
          dedupeSameStage: true,
          patch: {
            ...(providerId ? { providerId } : {}),
          },
        });
        const created = await client.generate({
          modelId: binding.sdkModelId,
          params,
          requestId: request.requestId,
        });
        if (created.taskId?.trim()) {
          emitTaskDiagnosticPatch(request.requestId, {
            providerTaskId: created.taskId.trim(),
            ...(lastHttpStatus !== undefined
              ? { httpStatus: lastHttpStatus }
              : {}),
          });
        }
        if (created.status === "completed" || created.status === "failed") {
          assertExecutionActive();
          resultUrls(created);
          return created;
        }
        if (!created.taskId?.trim()) {
          throw new AiRuntimeError(
            "provider_task_failed",
            "SDK generation returned pending without a task ID",
          );
        }

        activeSdkTaskId = created.taskId;
        handle.taskId = activeSdkTaskId;

        let credentialFingerprint: string | undefined;
        if (providerId && taskCredentialReader) {
          const usedKey = (await taskCredentialReader(providerId))?.trim();
          if (usedKey) {
            credentialFingerprint = computeCredentialFingerprint(
              providerId,
              usedKey,
            );
          }
        }

        const checkpointParams = buildMinimalCheckpointParams(params, {
          providerId,
          taskId: created.taskId,
        });

        await request.onPending?.({
          sdkModelId: binding.sdkModelId,
          taskId: created.taskId,
          params: checkpointParams,
          ...(providerId ? { providerId } : {}),
          ...(credentialFingerprint ? { credentialFingerprint } : {}),
        });
        assertExecutionActive();

        // If the user disabled the provider while the task was being accepted,
        // stop automatic polling while preserving the saved checkpoint for manual resume.
        if (providerId && this.checkProviderEnabled) {
          assertProviderEnabledForSubmission(providerId, {
            isEnabled: this.checkProviderEnabled,
          });
        }

        assertExecutionActive();
        emitTaskTraceEvent(request.requestId, "polling", {
          detail: "async",
          dedupeSameStage: true,
        });
        const completed = await client.continuePolling({
          modelId: binding.sdkModelId,
          taskId: created.taskId,
          params,
          requestId: request.requestId,
        });
        assertExecutionActive();
        resultUrls(completed);
        if (completed.status !== "completed")
          throw new AiRuntimeError(
            "provider_task_failed",
            "SDK polling did not complete",
          );
        return completed;
      };

      const operationPromise = operation();
      // Prevent unhandled rejection if timeout/cancel/dispose settles the race first.
      void operationPromise.catch(() => undefined);
      return await Promise.race([operationPromise, invalidationPromise]);
    } catch (error) {
      if (invalidatedReason === "timeout") {
        emitTaskDiagnosticPatch(request.requestId, {
          ...extractTaskErrorPatch(error),
          ...(lastErrorHttpStatus !== undefined
            ? { httpStatus: lastErrorHttpStatus }
            : lastHttpStatus !== undefined
              ? { httpStatus: lastHttpStatus }
              : {}),
        });
        throw error;
      }
      if (
        invalidatedReason === "cancelled" ||
        invalidatedReason === "disposed" ||
        request.isCancelled?.() ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        throw cancelledError(request.requestId);
      }
      const errPatch = extractTaskErrorPatch(error);
      if (errPatch.httpStatus === undefined) {
        if (lastErrorHttpStatus !== undefined) {
          errPatch.httpStatus = lastErrorHttpStatus;
        } else if (lastHttpStatus !== undefined) {
          errPatch.httpStatus = lastHttpStatus;
        }
      }
      emitTaskDiagnosticPatch(request.requestId, errPatch);
      throw error;
    } finally {
      clearTimers();
      this.activeTaskHandles.delete(request.requestId);
      credentials?.clear();
      if (ownedClient) {
        client.dispose();
      }
    }
  }
}

function createDefaultBridge(): SdkGenerationBridge {
  const fetcher: UxpFetch = (url, init) => globalThis.fetch(url, init);
  return new SdkGenerationBridge({
    runtimeDependencies: {
      fetcher,
      readGenerationCredential: getApiKey,
      readEncodedMedia: async () => {
        throw new Error(
          "SDK media upload is not enabled for this generation path",
        );
      },
    },
    isProviderEnabled,
  });
}

let defaultBridge: SdkGenerationBridge | undefined;

export function getDefaultSdkGenerationBridge(): SdkGenerationBridge {
  defaultBridge ??= createDefaultBridge();
  return defaultBridge;
}

export function disposeDefaultSdkGenerationBridge(): void {
  defaultBridge?.dispose();
  defaultBridge = undefined;
}
