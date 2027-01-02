import type { CancelCheck, GenPayload } from "../../core/types";
import type { TaskLiveState } from "../../core/types/comfyui";
import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import {
  emitTaskDiagnosticPatch,
  emitTaskTraceEvent,
  extractTaskErrorPatch,
} from "../../core/types/task-diagnostic";
import { t } from "../../i18n";
import { sha256StringHex } from "../comfyui/hash";
import { recordDiagnostic } from "../diagnostics/ring-buffer";
import {
  RunningHubClient,
  type RunningHubQueryOutputItem,
  type RunningHubQueryResult,
} from "./client";
import {
  isRunningHubCancelledError,
  RunningHubError,
  sanitizeRunningHubText,
} from "./errors";
import { buildRunningHubSubmitPlan } from "./mapper";
import {
  normalizeRunningHubSite,
  RUNNINGHUB_PROVIDER_ID,
  toRunningHubModelId,
  type RunningHubSite,
  type RunningHubStoredEntry,
} from "./types";

export interface RunningHubExecuteRequest {
  entry: RunningHubStoredEntry;
  payload: GenPayload;
  site: RunningHubSite;
  apiKey: string;
  requestId: string;
  isCancelled?: CancelCheck;
  onPending?: (checkpoint: GenerationCheckpoint) => Promise<void>;
  onLiveUpdate?: (patch: Partial<TaskLiveState>) => void;
}

export interface RunningHubResumeRequest {
  checkpoint: GenerationCheckpoint;
  readApiKeyForSite: (site: RunningHubSite) => Promise<string>;
  requestId?: string;
  isCancelled?: CancelCheck;
  onLiveUpdate?: (patch: Partial<TaskLiveState>) => void;
}

export interface RunningHubBridgeOptions {
  client?: RunningHubClient;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  pollTransientBackoffMs?: readonly number[];
  pollTransientMaxDurationMs?: number;
  submitQueueRetryDelaysMs?: readonly number[];
  submitQueueMaxWaitMs?: number;
  downloadRetryDelaysMs?: readonly number[];
  now?: () => number;
  sleep?: (ms: number, isCancelled?: CancelCheck) => Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_POLL_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_POLL_TRANSIENT_BACKOFF_MS = [
  2_000, 4_000, 8_000, 15_000, 20_000,
] as const;
const DEFAULT_POLL_TRANSIENT_MAX_DURATION_MS = 2 * 60 * 1_000;
const DEFAULT_SUBMIT_QUEUE_RETRY_DELAYS_MS = [
  3_000, 5_000, 8_000, 12_000, 15_000, 20_000,
] as const;
const DEFAULT_SUBMIT_QUEUE_MAX_WAIT_MS = 10 * 60 * 1_000;
const DEFAULT_DOWNLOAD_RETRY_DELAYS_MS = [1_000, 2_500] as const;
const SLEEP_TICK_MS = 100;

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "tif",
  "tiff",
  "svg",
  "avif",
]);

const NON_IMAGE_EXTENSIONS = new Set([
  "mp4",
  "mov",
  "webm",
  "avi",
  "mkv",
  "m4v",
  "mp3",
  "wav",
  "flac",
  "ogg",
  "m4a",
  "aac",
  "glb",
  "gltf",
  "obj",
  "ply",
  "zip",
  "txt",
  "json",
]);

export function computeRunningHubCredentialFingerprint(
  site: RunningHubSite,
  apiKey: string,
): string {
  return `sha256:${sha256StringHex(`ps-ai-runninghub-v1:${site}:${apiKey.trim()}`).slice(0, 32)}`;
}

async function defaultCancellableSleep(
  ms: number,
  isCancelled?: CancelCheck,
): Promise<void> {
  if (ms <= 0) return;
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (isCancelled?.()) {
      throw new RunningHubError("cancelled", "Cancelled");
    }
    const wait = Math.min(SLEEP_TICK_MS, deadline - Date.now());
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  if (isCancelled?.()) {
    throw new RunningHubError("cancelled", "Cancelled");
  }
}

function inferOutputExtension(item: RunningHubQueryOutputItem): string {
  if (item.outputType) {
    const clean = item.outputType.trim().toLowerCase().replace(/^\./, "");
    if (clean.startsWith("image/")) return clean.slice("image/".length);
    if (clean.startsWith("video/")) return "mp4";
    if (clean.startsWith("audio/")) return "mp3";
    if (clean) return clean;
  }
  try {
    const pathname = new URL(item.url).pathname;
    const dot = pathname.lastIndexOf(".");
    if (dot >= 0 && dot < pathname.length - 1) {
      return pathname.slice(dot + 1).toLowerCase();
    }
  } catch {
    // ignore invalid URL
  }
  return "";
}

function filterImageOutputs(
  results: readonly RunningHubQueryOutputItem[],
  site: RunningHubSite,
  taskId: string,
): RunningHubQueryOutputItem[] {
  if (results.length === 0) {
    throw new RunningHubError("api_error", t("error_no_images"), {
      site,
      taskId,
    });
  }
  const imageItems: RunningHubQueryOutputItem[] = [];
  let nonImageCount = 0;
  for (const item of results) {
    const ext = inferOutputExtension(item);
    if (NON_IMAGE_EXTENSIONS.has(ext)) {
      nonImageCount += 1;
      continue;
    }
    if (!ext || IMAGE_EXTENSIONS.has(ext)) {
      imageItems.push(item);
    } else {
      nonImageCount += 1;
    }
  }
  if (imageItems.length === 0 && nonImageCount > 0) {
    throw new RunningHubError(
      "non_image_output",
      t("rh_error_non_image_output"),
      { site, taskId },
    );
  }
  if (imageItems.length === 0) {
    throw new RunningHubError("api_error", t("error_no_images"), {
      site,
      taskId,
    });
  }
  return imageItems;
}

export class RunningHubGenerationBridge {
  private readonly client: RunningHubClient;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly pollTransientBackoffMs: readonly number[];
  private readonly pollTransientMaxDurationMs: number;
  private readonly submitQueueRetryDelaysMs: readonly number[];
  private readonly submitQueueMaxWaitMs: number;
  private readonly downloadRetryDelaysMs: readonly number[];
  private readonly now: () => number;
  private readonly sleep: (ms: number, isCancelled?: CancelCheck) => Promise<void>;

  constructor(options: RunningHubBridgeOptions = {}) {
    this.client = options.client ?? new RunningHubClient();
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
    this.pollTransientBackoffMs =
      options.pollTransientBackoffMs ?? DEFAULT_POLL_TRANSIENT_BACKOFF_MS;
    this.pollTransientMaxDurationMs =
      options.pollTransientMaxDurationMs ??
      DEFAULT_POLL_TRANSIENT_MAX_DURATION_MS;
    this.submitQueueRetryDelaysMs =
      options.submitQueueRetryDelaysMs ?? DEFAULT_SUBMIT_QUEUE_RETRY_DELAYS_MS;
    this.submitQueueMaxWaitMs =
      options.submitQueueMaxWaitMs ?? DEFAULT_SUBMIT_QUEUE_MAX_WAIT_MS;
    this.downloadRetryDelaysMs =
      options.downloadRetryDelaysMs ?? DEFAULT_DOWNLOAD_RETRY_DELAYS_MS;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultCancellableSleep;
  }

  private assertNotCancelled(isCancelled?: CancelCheck, site?: RunningHubSite): void {
    if (isCancelled?.()) {
      throw new RunningHubError("cancelled", "Cancelled", { site });
    }
  }

  private async cancelRemoteSafely(
    site: RunningHubSite,
    apiKey: string,
    taskId: string,
    requestId?: string,
  ): Promise<void> {
    try {
      await this.client.cancelTask(site, apiKey, taskId);
      if (requestId) {
        emitTaskTraceEvent(requestId, "cancel", {
          detail: "runninghub_cancelled",
          meta: { site },
        });
      }
    } catch (error) {
      recordDiagnostic("host", "runninghub_cancel_failed", {
        site,
        taskId,
        error: sanitizeRunningHubText(
          error instanceof Error ? error.message : String(error),
          apiKey,
        ),
      });
    }
  }

  async execute(request: RunningHubExecuteRequest): Promise<{
    taskId: string;
    resultUrls: string[];
  }> {
    const { entry, payload, site, requestId, isCancelled, onLiveUpdate } = request;
    const apiKey = request.apiKey.trim();
    this.assertNotCancelled(isCancelled, site);

    if (!apiKey) {
      throw new RunningHubError("missing_key", t("rh_error_missing_key"), {
        site,
      });
    }

    emitTaskDiagnosticPatch(requestId, {
      providerId: RUNNINGHUB_PROVIDER_ID,
      providerSite: site,
    });

    // Validate image requirements before any network I/O.
    const plan = buildRunningHubSubmitPlan(entry, payload);

    // 1. Upload required input images via /openapi/v2/media/upload/binary.
    const uploadedBySlot = new Map<number, string>();
    if (plan.imagesToUpload.length > 0) {
      onLiveUpdate?.({ phase: "uploading" });
      emitTaskTraceEvent(requestId, "upload", {
        detail: `images=${plan.imagesToUpload.length}`,
        meta: { site },
        dedupeSameStage: true,
      });
      for (const item of plan.imagesToUpload) {
        this.assertNotCancelled(isCancelled, site);
        const uploaded = await this.client.uploadBinaryImage(
          site,
          apiKey,
          item.dataUrl,
          { isCancelled },
        );
        uploadedBySlot.set(item.slotIndex, uploaded.fileName);
      }
    }

    this.assertNotCancelled(isCancelled, site);
    const nodeInfoList = plan.buildNodeInfoList(uploadedBySlot);

    // 2. Submit task. NEVER blindly retry; only retry explicitly uncreated 421/415 with duration-bounded backoff.
    emitTaskTraceEvent(requestId, "submit", {
      detail: `${entry.kind}:${entry.id}`,
      meta: { site },
      dedupeSameStage: true,
    });

    let submittedTaskId = "";
    let queueWaitStartedAt: number | null = null;
    let waitedQueueMs = 0;
    for (let attempt = 0; ; attempt += 1) {
      this.assertNotCancelled(isCancelled, site);
      try {
        const submitOpts = {
          isCancelled,
          ...(plan.instanceType ? { instanceType: plan.instanceType } : {}),
        };
        const res =
          entry.kind === "app"
            ? await this.client.submitWebAppTask(
                site,
                apiKey,
                entry.id,
                nodeInfoList,
                submitOpts,
              )
            : await this.client.submitWorkflowTask(
                site,
                apiKey,
                entry.id,
                nodeInfoList,
                submitOpts,
              );
        submittedTaskId = res.taskId;
        break;
      } catch (error) {
        if (isRunningHubCancelledError(error) || isCancelled?.()) {
          if (
            error instanceof RunningHubError &&
            error.kind === "submit_uncertain"
          ) {
            recordDiagnostic("host", "runninghub_submit_cancelled_uncertain", {
              site,
              kind: entry.kind,
              entryId: entry.id,
              code: error.apiCode ?? error.code,
              detail: error.rawMessage ?? "timeout_or_transport_error",
            });
            emitTaskTraceEvent(requestId, "cancel", {
              detail: "runninghub_submit_uncertain",
              meta: { site },
            });
          }
          throw new RunningHubError("cancelled", "Cancelled", {
            site,
            cause: error,
          });
        }

        if (
          error instanceof RunningHubError &&
          error.retryableSubmit &&
          this.submitQueueRetryDelaysMs.length > 0
        ) {
          const nowMs = this.now();
          if (queueWaitStartedAt === null) {
            queueWaitStartedAt = nowMs;
          }
          const elapsedQueueMs = Math.max(
            nowMs - queueWaitStartedAt,
            waitedQueueMs,
          );
          const remainingQueueMs = this.submitQueueMaxWaitMs - elapsedQueueMs;
          const baseDelay =
            this.submitQueueRetryDelaysMs[
              Math.min(attempt, this.submitQueueRetryDelaysMs.length - 1)
            ];
          const canContinueZeroDelay =
            baseDelay > 0 || attempt < this.submitQueueRetryDelaysMs.length;

          if (remainingQueueMs > 0 && canContinueZeroDelay) {
            onLiveUpdate?.({ phase: "queued" });
            emitTaskTraceEvent(requestId, "queued", {
              detail: error.apiCode ?? error.code,
              meta: { site },
              dedupeSameStage: true,
            });
            const delayMs = Math.min(baseDelay, remainingQueueMs);
            if (attempt === 0 || (attempt + 1) % 5 === 0) {
              recordDiagnostic("host", "runninghub_submit_queue_wait", {
                site,
                code: error.apiCode ?? error.code,
                attempt: attempt + 1,
                delayMs,
                elapsedMs: elapsedQueueMs,
              });
            }
            await this.sleep(delayMs, isCancelled);
            waitedQueueMs += delayMs;
            continue;
          }
        }

        const errPatch = extractTaskErrorPatch(error);
        emitTaskDiagnosticPatch(requestId, {
          ...errPatch,
          providerId: RUNNINGHUB_PROVIDER_ID,
          providerSite: site,
        });
        recordDiagnostic("host", "runninghub_submit_failed", {
          site,
          code: error instanceof RunningHubError ? (error.apiCode ?? error.code) : "error",
        });
        throw error;
      }
    }

    emitTaskDiagnosticPatch(requestId, {
      providerId: RUNNINGHUB_PROVIDER_ID,
      providerSite: site,
      providerTaskId: submittedTaskId,
    });
    recordDiagnostic("host", "runninghub_submitted", {
      site,
      taskId: submittedTaskId,
      kind: entry.kind,
    });

    if (isCancelled?.()) {
      await this.cancelRemoteSafely(site, apiKey, submittedTaskId, requestId);
      throw new RunningHubError("cancelled", "Cancelled", {
        site,
        taskId: submittedTaskId,
      });
    }

    // 3. Persist minimal checkpoint immediately after remote acceptance (zero secrets).
    const checkpoint: GenerationCheckpoint = {
      engine: "runninghub",
      sdkModelId: toRunningHubModelId(entry.kind, entry.id),
      taskId: submittedTaskId,
      providerId: RUNNINGHUB_PROVIDER_ID,
      credentialFingerprint: computeRunningHubCredentialFingerprint(site, apiKey),
      params: {
        site,
        kind: entry.kind,
        entryId: entry.id,
      },
    };
    await request.onPending?.(checkpoint);

    if (isCancelled?.()) {
      await this.cancelRemoteSafely(site, apiKey, submittedTaskId, requestId);
      throw new RunningHubError("cancelled", "Cancelled", {
        site,
        taskId: submittedTaskId,
      });
    }

    // 4. Poll /openapi/v2/query and download image results without API key.
    const resultUrls = await this.pollAndDownload({
      site,
      apiKey,
      taskId: submittedTaskId,
      requestId,
      isCancelled,
      onLiveUpdate,
    });

    return { taskId: submittedTaskId, resultUrls };
  }

  /**
   * Resumes a persisted RunningHub checkpoint strictly using the site and key
   * recorded at submission time (independent of the currently selected site).
   * Never resubmits a task.
   */
  async resume(request: RunningHubResumeRequest): Promise<{
    taskId: string;
    resultUrls: string[];
  }> {
    const { checkpoint, readApiKeyForSite, requestId, isCancelled, onLiveUpdate } =
      request;
    this.assertNotCancelled(isCancelled);

    if (checkpoint.engine !== "runninghub") {
      throw new RunningHubError(
        "api_error",
        `Cannot resume non-RunningHub checkpoint (engine=${String(checkpoint.engine)})`,
      );
    }

    const taskId = checkpoint.taskId?.trim();
    if (!taskId) {
      throw new RunningHubError("api_error", "RunningHub checkpoint missing taskId");
    }

    const rawSite = checkpoint.params?.site;
    const submitSite: RunningHubSite =
      rawSite === "intl" || rawSite === "cn"
        ? normalizeRunningHubSite(rawSite)
        : "cn";

    if (requestId) {
      emitTaskDiagnosticPatch(requestId, {
        providerId: RUNNINGHUB_PROVIDER_ID,
        providerSite: submitSite,
        providerTaskId: taskId,
      });
    }

    const apiKey = (await readApiKeyForSite(submitSite)).trim();
    if (!apiKey) {
      const siteLabel =
        submitSite === "intl" ? t("rh_site_intl") : t("rh_site_cn");
      throw new RunningHubError(
        "missing_key",
        t("rh_error_resume_missing_key", { site: siteLabel }),
        { site: submitSite, taskId },
      );
    }

    if (checkpoint.credentialFingerprint) {
      const actualFp = computeRunningHubCredentialFingerprint(submitSite, apiKey);
      if (actualFp !== checkpoint.credentialFingerprint) {
        throw new RunningHubError(
          "resume_key_mismatch",
          t("rh_error_resume_key_mismatch"),
          { site: submitSite, taskId },
        );
      }
    }

    recordDiagnostic("host", "runninghub_resume", {
      site: submitSite,
      taskId,
    });

    const resultUrls = await this.pollAndDownload({
      site: submitSite,
      apiKey,
      taskId,
      requestId,
      isCancelled,
      onLiveUpdate,
    });

    return { taskId, resultUrls };
  }

  private async pollAndDownload(input: {
    site: RunningHubSite;
    apiKey: string;
    taskId: string;
    requestId?: string;
    isCancelled?: CancelCheck;
    onLiveUpdate?: (patch: Partial<TaskLiveState>) => void;
  }): Promise<string[]> {
    const { site, apiKey, taskId, requestId, isCancelled, onLiveUpdate } = input;
    const deadline = this.now() + this.pollTimeoutMs;
    let consecutiveTransientErrors = 0;
    let transientFailureStartedAt: number | null = null;
    let waitedTransientMs = 0;
    let lastPhase: "queued" | "executing" | null = null;
    let queryRes: RunningHubQueryResult | null = null;

    while (true) {
      if (isCancelled?.()) {
        await this.cancelRemoteSafely(site, apiKey, taskId, requestId);
        throw new RunningHubError("cancelled", "Cancelled", { site, taskId });
      }
      if (this.now() >= deadline) {
        recordDiagnostic("host", "runninghub_poll_timeout", { site, taskId });
        throw new RunningHubError("poll_timeout", t("rh_error_poll_timeout"), {
          site,
          taskId,
        });
      }

      try {
        const res = await this.client.queryTaskV2(site, apiKey, taskId, {
          isCancelled,
        });

        if (consecutiveTransientErrors > 0) {
          recordDiagnostic("host", "runninghub_poll_recovered", {
            site,
            taskId,
            afterErrors: consecutiveTransientErrors,
          });
          consecutiveTransientErrors = 0;
          transientFailureStartedAt = null;
          waitedTransientMs = 0;
        }

        if (res.status === "SUCCESS") {
          queryRes = res;
          break;
        }

        const phase: "queued" | "executing" =
          res.status === "QUEUED" || res.status === "CREATE"
            ? "queued"
            : "executing";
        if (phase !== lastPhase) {
          lastPhase = phase;
          onLiveUpdate?.({ phase });
          if (requestId) {
            emitTaskTraceEvent(requestId, phase, {
              detail: res.status.toLowerCase(),
              meta: { site },
              dedupeSameStage: true,
            });
          }
        }
      } catch (error) {
        if (isRunningHubCancelledError(error) || isCancelled?.()) {
          await this.cancelRemoteSafely(site, apiKey, taskId, requestId);
          throw new RunningHubError("cancelled", "Cancelled", {
            site,
            taskId,
            cause: error,
          });
        }

        const isTransient =
          error instanceof RunningHubError &&
          error.transientPoll !== false &&
          (error.transientPoll === true ||
            error.kind === "network_error" ||
            (typeof error.status === "number" &&
              (error.status === 429 || error.status >= 500)));

        if (!isTransient) {
          const errPatch = extractTaskErrorPatch(error);
          if (requestId) {
            emitTaskDiagnosticPatch(requestId, {
              ...errPatch,
              providerId: RUNNINGHUB_PROVIDER_ID,
              providerSite: site,
              providerTaskId: taskId,
            });
          }
          recordDiagnostic("host", "runninghub_poll_failed", {
            site,
            taskId,
            code:
              error instanceof RunningHubError
                ? (error.apiCode ?? error.code)
                : "error",
          });
          throw error;
        }

        const nowMs = this.now();
        if (transientFailureStartedAt === null) {
          transientFailureStartedAt = nowMs;
        }
        consecutiveTransientErrors += 1;
        if (consecutiveTransientErrors === 1) {
          recordDiagnostic("host", "runninghub_poll_transient_error", {
            site,
            taskId,
            code: error.apiCode ?? error.code,
          });
        }

        const elapsedTransientMs = Math.max(
          nowMs - transientFailureStartedAt,
          waitedTransientMs,
        );
        const remainingTransientMs =
          this.pollTransientMaxDurationMs - elapsedTransientMs;
        const remainingPollMs = deadline - nowMs;
        const baseBackoff =
          this.pollTransientBackoffMs.length > 0
            ? this.pollTransientBackoffMs[
                Math.min(
                  consecutiveTransientErrors - 1,
                  this.pollTransientBackoffMs.length - 1,
                )
              ]
            : 0;
        const canContinueZeroDelay =
          baseBackoff > 0 ||
          consecutiveTransientErrors <= this.pollTransientBackoffMs.length;

        if (
          remainingTransientMs <= 0 ||
          remainingPollMs <= 0 ||
          !canContinueZeroDelay
        ) {
          recordDiagnostic("host", "runninghub_poll_abandoned", {
            site,
            taskId,
            errors: consecutiveTransientErrors,
            elapsedMs: elapsedTransientMs,
            code: error.apiCode ?? error.code,
          });
          const abandonedError = new RunningHubError(
            "poll_interrupted",
            t("rh_error_poll_interrupted"),
            {
              site,
              taskId,
              apiCode: error.apiCode,
              httpStatus: error.status,
              rawMessage: error.rawMessage,
              cause: error,
            },
          );
          if (requestId) {
            emitTaskDiagnosticPatch(requestId, {
              ...extractTaskErrorPatch(abandonedError),
              providerId: RUNNINGHUB_PROVIDER_ID,
              providerSite: site,
              providerTaskId: taskId,
            });
          }
          throw abandonedError;
        }

        const waitMs = Math.min(
          baseBackoff,
          remainingTransientMs,
          remainingPollMs,
        );
        await this.sleep(waitMs, isCancelled);
        waitedTransientMs += waitMs;
        continue;
      }

      const remaining = deadline - this.now();
      if (remaining <= 0) {
        throw new RunningHubError("poll_timeout", t("rh_error_poll_timeout"), {
          site,
          taskId,
        });
      }
      await this.sleep(Math.min(this.pollIntervalMs, remaining), isCancelled);
    }

    const imageOutputs = filterImageOutputs(queryRes.results, site, taskId);

    // Download each image WITHOUT API key; retry download only (never resubmit).
    onLiveUpdate?.({ phase: "downloading" });
    if (requestId) {
      emitTaskTraceEvent(requestId, "download", {
        detail: `count=${imageOutputs.length}`,
        meta: { site },
        dedupeSameStage: true,
      });
    }

    const downloaded: string[] = [];
    for (const item of imageOutputs) {
      this.assertNotCancelled(isCancelled, site);
      const dataUrl = await this.downloadWithRetry(item.url, {
        site,
        taskId,
        isCancelled,
      });
      downloaded.push(dataUrl);
    }

    return downloaded;
  }

  private async downloadWithRetry(
    url: string,
    options: {
      site: RunningHubSite;
      taskId: string;
      isCancelled?: CancelCheck;
    },
  ): Promise<string> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.downloadRetryDelaysMs.length; attempt += 1) {
      this.assertNotCancelled(options.isCancelled, options.site);
      try {
        return await this.client.downloadResultImage(url, {
          isCancelled: options.isCancelled,
          site: options.site,
          taskId: options.taskId,
        });
      } catch (error) {
        if (isRunningHubCancelledError(error) || options.isCancelled?.()) {
          throw new RunningHubError("cancelled", "Cancelled", {
            site: options.site,
            taskId: options.taskId,
            cause: error,
          });
        }
        if (error instanceof RunningHubError && error.kind === "non_image_output") {
          throw error;
        }
        lastError = error;
        if (attempt < this.downloadRetryDelaysMs.length) {
          await this.sleep(this.downloadRetryDelaysMs[attempt], options.isCancelled);
          continue;
        }
      }
    }

    recordDiagnostic("host", "runninghub_download_failed", {
      site: options.site,
      taskId: options.taskId,
    });
    throw new RunningHubError("download_failed", t("rh_error_download_failed"), {
      site: options.site,
      taskId: options.taskId,
      cause: lastError,
    });
  }
}
