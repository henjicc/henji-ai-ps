import type {
  GenerationClient,
  GenerationClientResult,
} from "@henjicc/ai-sdk/generation/core";
import { AiRuntimeError, cancelledError } from "@henjicc/ai-sdk/runtime";

import type { CancelCheck, GenPayload } from "../../core/types";
import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import { getApiKey } from "../storage";
import { createPhotoshopGenerationClient } from "./application-profile";
import {
  createScopedCredentialReader,
  createUxpRuntimeContext,
  type UxpFetch,
} from "./runtime";
import { getSdkGenerationBinding } from "./generation-registry";

const DEFAULT_OPERATION_TIMEOUT_MS = 15 * 60 * 1_000;
const DEFAULT_CANCEL_CHECK_INTERVAL_MS = 50;

export interface SdkGenerationRequest {
  legacyModelId: string;
  payload: GenPayload;
  requestId: string;
  isCancelled?: CancelCheck;
  onPending?: (checkpoint: GenerationCheckpoint) => Promise<void>;
  resume?: GenerationCheckpoint;
}

export interface SdkGenerationBridgeOptions {
  client: GenerationClient;
  operationTimeoutMs?: number;
  cancelCheckIntervalMs?: number;
  onIdle?: () => void;
}

function resultUrls(result: GenerationClientResult): string[] {
  if (result.status === "failed") {
    throw new AiRuntimeError(
      "provider_task_failed",
      "SDK generation returned a failed task",
    );
  }
  const urls = result.url
    .split("|||")
    .map((url) => url.trim())
    .filter(Boolean);
  if (result.status === "completed" && urls.length === 0) {
    throw new AiRuntimeError(
      "empty_result",
      "SDK generation completed without a result URL",
    );
  }
  return urls;
}

export class SdkGenerationBridge {
  private readonly client: GenerationClient;
  private readonly operationTimeoutMs: number;
  private readonly cancelCheckIntervalMs: number;
  private readonly onIdle?: () => void;
  private readonly activeRuns = new Map<string, Promise<string[]>>();
  private readonly detailedRuns = new Map<
    string,
    Promise<GenerationClientResult>
  >();
  private readonly activeTaskIds = new Map<string, string>();
  private disposed = false;

  constructor(options: SdkGenerationBridgeOptions) {
    this.client = options.client;
    this.operationTimeoutMs =
      options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
    this.cancelCheckIntervalMs =
      options.cancelCheckIntervalMs ?? DEFAULT_CANCEL_CHECK_INTERVAL_MS;
    this.onIdle = options.onIdle;
  }

  supports(legacyModelId: string): boolean {
    return getSdkGenerationBinding(legacyModelId) !== undefined;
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
    for (const taskId of this.activeTaskIds.values()) {
      this.client.cancel({ namespace: "generation", taskId });
    }
    this.activeRuns.clear();
    this.detailedRuns.clear();
    this.activeTaskIds.clear();
    this.client.dispose();
    this.onIdle?.();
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
    const params =
      request.resume?.params ?? (await binding.toSdkParams(request.payload));
    let activeSdkTaskId = request.resume?.taskId ?? request.requestId;
    let cancelTimer: ReturnType<typeof setInterval> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const cancelActive = () => {
      this.client.cancel({
        namespace: "generation",
        taskId: activeSdkTaskId,
      });
    };
    if (request.isCancelled?.()) {
      throw cancelledError(request.requestId);
    }
    this.activeTaskIds.set(request.requestId, activeSdkTaskId);
    if (request.isCancelled) {
      cancelTimer = setInterval(() => {
        if (request.isCancelled?.()) cancelActive();
      }, this.cancelCheckIntervalMs);
    }

    const operation = async (): Promise<GenerationClientResult> => {
      const created: GenerationClientResult = request.resume
        ? {
            status: "pending",
            url: "",
            taskId: request.resume.taskId,
            metadata: null,
          }
        : await this.client.generate({
            modelId: binding.sdkModelId,
            params,
            requestId: request.requestId,
          });
      if (created.status === "completed" || created.status === "failed") {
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
      this.activeTaskIds.set(request.requestId, activeSdkTaskId);
      await request.onPending?.({
        sdkModelId: binding.sdkModelId,
        taskId: created.taskId,
        params,
      });
      if (request.isCancelled?.()) throw cancelledError(request.requestId);
      const completed = await this.client.continuePolling({
        modelId: binding.sdkModelId,
        taskId: created.taskId,
        params,
        requestId: request.requestId,
      });
      resultUrls(completed);
      if (completed.status !== "completed")
        throw new AiRuntimeError(
          "provider_task_failed",
          "SDK polling did not complete",
        );
      return completed;
    };

    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutTimer = setTimeout(() => {
        cancelActive();
        reject(
          new AiRuntimeError(
            "sdk_generation_timeout",
            `SDK generation timed out after ${this.operationTimeoutMs}ms`,
          ),
        );
      }, this.operationTimeoutMs);
    });

    try {
      return await Promise.race([operation(), timeout]);
    } catch (error) {
      if (
        request.isCancelled?.() ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        throw cancelledError(request.requestId);
      }
      throw error;
    } finally {
      if (cancelTimer) clearInterval(cancelTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      this.activeTaskIds.delete(request.requestId);
    }
  }
}

function createDefaultBridge(): SdkGenerationBridge {
  const fetcher: UxpFetch = (url, init) => globalThis.fetch(url, init);
  const credentials = createScopedCredentialReader(getApiKey);
  const runtime = createUxpRuntimeContext({
    fetcher,
    readGenerationCredential: credentials.read,
    readEncodedMedia: async () => {
      throw new Error(
        "SDK media upload is not enabled for this generation path",
      );
    },
  });
  return new SdkGenerationBridge({
    client: createPhotoshopGenerationClient(runtime),
    onIdle: credentials.clear,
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
