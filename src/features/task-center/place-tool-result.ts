import { buildPlacementFailureTraceOptions } from "../../core/types/task-diagnostic";
import { importLayerStack } from "../../photoshop/commands/layer-stack";
import {
  placeUpscaleResult,
  type UpscaleDestination,
} from "../../photoshop/commands/upscale-result";
import { photoshop } from "../../globals";
import { getComfyAllowedHttpOrigins } from "../../infrastructure/comfyui";
import { getPersistedResultMeta } from "../../store/task-persistence";
import {
  beginTaskPlacement,
  endTaskPlacement,
  recordTaskTrace,
  useTaskStore,
} from "../../store/task-store";
import { findLayerDecompositionModelById } from "../tools/layer-decomposition/models";
import {
  globalPlacementChain,
  placeComfyTaskResult,
  placesIntoNewDocument,
} from "./place-result";
import { ensureTaskAssets } from "./task-assets";

export type ToolPlacementOutcome =
  | { kind: "upscale"; width: number; height: number }
  | { kind: "layer-decomposition"; count: number }
  | { kind: "comfyui-outputs"; count: number };

export interface PlaceToolResultOptions {
  destination?: UpscaleDestination;
  /** Optional 0-based index into `task.resultUrls` for ComfyUI batch in-place replacement. */
  urlIndex?: number;
  isCancelled?: () => boolean;
  trigger?: "auto" | "manual";
}

const runInGlobalPlacementChain = <T>(fn: () => Promise<T>): Promise<T> =>
  globalPlacementChain ? globalPlacementChain.runExclusive(fn) : fn();

const toolPlacementQueues = new Map<string, Promise<unknown>>();
const activeToolPlacements = new Map<
  string,
  {
    key: string;
    hasCustomCancel: boolean;
    isCancelled?: () => boolean;
    promise: Promise<ToolPlacementOutcome | undefined>;
  }
>();

function normalizeOptions(
  destinationOrOptions?: UpscaleDestination | PlaceToolResultOptions,
): PlaceToolResultOptions {
  if (typeof destinationOrOptions === "string") {
    return { destination: destinationOrOptions };
  }
  return destinationOrOptions ?? {};
}

async function executeToolTaskPlacement(
  taskId: string,
  options: PlaceToolResultOptions,
): Promise<ToolPlacementOutcome | undefined> {
  const isCancelled = options.isCancelled ?? (() => false);
  const preTask = useTaskStore.getState().tasks[taskId];
  const hasDesktopAtomicLayerStack =
    typeof (photoshop as unknown as { __henjiPlaceLayerStack?: unknown })
      ?.__henjiPlaceLayerStack === "function";
  const skipHydrateForLayerStack = Boolean(
    hasDesktopAtomicLayerStack &&
      preTask?.toolResult?.kind === "layer-decomposition" &&
      preTask.toolResult.stack?.outputs?.length,
  );
  const task = skipHydrateForLayerStack ? preTask : await ensureTaskAssets(taskId);
  if (isCancelled()) throw new Error("Cancelled");
  if (!task?.toolResult) return undefined;
  const allowRunningComfy =
    task.toolResult.kind === "comfyui-outputs" &&
    task.status === "running" &&
    task.resultUrls.length > 0;
  if (task.status !== "completed" && !allowRunningComfy) return undefined;
  const result = task.toolResult;
  const resolvedDestination =
    result.kind === "upscale"
      ? (options.destination ?? result.destination)
      : undefined;

  const intoNewDocument =
    task.outputDestination === "new-document" && placesIntoNewDocument(task);
  if (
    !task.isOpen &&
    !intoNewDocument &&
    !(result.kind === "upscale" && resolvedDestination === "new-document")
  ) {
    throw new Error("Please associate this task with an open document first");
  }
  if (
    !intoNewDocument &&
    !(
      result.kind === "upscale" &&
      (resolvedDestination === "new-document" ||
        resolvedDestination === "new-artboard")
    ) &&
    task.documentWidth !== undefined &&
    task.documentHeight !== undefined &&
    result.source.width !== undefined &&
    result.source.height !== undefined &&
    (result.source.width !== task.documentWidth ||
      result.source.height !== task.documentHeight)
  ) {
    throw new Error("Target document dimensions no longer match task source");
  }

  if (result.kind === "upscale") {
    const size = await runInGlobalPlacementChain(() =>
      placeUpscaleResult(
        task.resultUrls[0],
        { ...result.source, documentId: task.documentId },
        resolvedDestination ?? result.destination,
        result.name,
        isCancelled,
      ),
    );
    if (isCancelled()) throw new Error("Cancelled");
    useTaskStore
      .getState()
      .updatePlacement(taskId, { clearPendingPlacement: true });
    return { kind: "upscale", width: size.width, height: size.height };
  }

  if (result.kind === "layer-decomposition") {
    if (!result.stack) throw new Error("Missing layer stack result");
    const decompModel = findLayerDecompositionModelById(task.modelId);
    const groupName = decompModel
      ? `${decompModel.modelName} - 图层分离`
      : undefined;
    const localAssetFiles = result.stack.outputs.map(
      (_, index) => getPersistedResultMeta(taskId, index)?.fileName,
    );
    const fallbackUrls = result.stack.outputs.map(
      (layer, index) =>
        getPersistedResultMeta(taskId, index)?.originalUrl || layer.url,
    );
    await runInGlobalPlacementChain(() =>
      importLayerStack(
        {
          ...result.stack!,
          outputs: result.stack!.outputs.map((layer, index) => ({
            ...layer,
            url: task.resultUrls[index] || layer.url,
          })),
        },
        { ...result.source, documentId: task.documentId },
        isCancelled,
        {
          ...(groupName ? { groupName } : {}),
          allowedHttpOrigins: getComfyAllowedHttpOrigins(),
          ...(localAssetFiles.some(Boolean) ? { localAssetFiles } : {}),
          fallbackUrls,
        },
      ),
    );
    if (isCancelled()) throw new Error("Cancelled");
    useTaskStore
      .getState()
      .updatePlacement(taskId, { clearPendingPlacement: true });
    return { kind: "layer-decomposition", count: result.stack.outputs.length };
  }

  if (result.kind === "comfyui-outputs") {
    const urlIndex =
      typeof options.urlIndex === "number" &&
      Number.isInteger(options.urlIndex) &&
      options.urlIndex >= 0
        ? options.urlIndex
        : undefined;
    const selectedUrl =
      urlIndex !== undefined ? task.resultUrls[urlIndex] : undefined;
    // `placeComfyTaskResult` already acquires `globalPlacementChain` internally;
    // avoid wrapping it again here to prevent re-entrant mutex deadlock.
    const placed = await placeComfyTaskResult(
      task,
      useTaskStore.getState().updatePlacement,
      {
        ...(selectedUrl ? { selectedUrl } : {}),
        ...(urlIndex !== undefined ? { urlIndex } : {}),
        isCancelled,
        skipTrace: true,
      },
    );
    if (isCancelled()) throw new Error("Cancelled");
    return { kind: "comfyui-outputs", count: placed.placed.length };
  }

  const exhaustive: never = result;
  throw new Error(`Unsupported tool result kind: ${String(exhaustive)}`);
}

/**
 * Single mutex-protected import entry for Upscale, Layer Decomposition, and
 * ComfyUI multi-semantic tasks, shared by panels and Task Center.
 */
export function placeToolTaskResult(
  taskId: string,
  destinationOrOptions?: UpscaleDestination | PlaceToolResultOptions,
): Promise<ToolPlacementOutcome | undefined> {
  const options = normalizeOptions(destinationOrOptions);
  const existingTask = useTaskStore.getState().tasks[taskId];
  const baseKey =
    options.destination ??
    (existingTask?.toolResult?.kind === "upscale"
      ? existingTask.toolResult.destination
      : "default");
  const resolvedKey =
    options.urlIndex !== undefined ? `${baseKey}#idx:${options.urlIndex}` : baseKey;

  const hasCustomCancel = typeof options.isCancelled === "function";
  const active = activeToolPlacements.get(taskId);
  if (
    active &&
    active.key === resolvedKey &&
    !hasCustomCancel &&
    !active.hasCustomCancel &&
    !active.isCancelled?.()
  ) {
    return active.promise;
  }

  const previous = toolPlacementQueues.get(taskId) ?? Promise.resolve();
  beginTaskPlacement(taskId);
  const run = previous
    .catch(() => undefined)
    .then(async () => {
      const trigger = options.trigger ?? "manual";
      const current = useTaskStore.getState().tasks[taskId];
      const toolKind = current?.toolResult?.kind ?? "tool";
      const action = trigger === "auto" ? `auto_${toolKind}` : toolKind;
      const hasPriorPlacement = Boolean(
        current &&
          (current.diagnostics?.lastPlacementStatus !== undefined ||
            current.lastPlacedLayerId != null ||
            current.lastPlacedArtboardId != null ||
            current.placedDocumentId != null),
      );
      if (current && trigger !== "auto" && hasPriorPlacement) {
        recordTaskTrace(taskId, "retry", { detail: "place_tool" });
      }
      const placeStart = Date.now();
      if (current) {
        recordTaskTrace(taskId, "place", {
          detail: `${action}:start`,
          ...(options.destination
            ? { meta: { destination: options.destination } }
            : {}),
        });
      }
      try {
        const out = await executeToolTaskPlacement(taskId, options);
        if (out) {
          recordTaskTrace(taskId, "place", {
            detail: `${action}:ok`,
            durationMs: Math.max(0, Date.now() - placeStart),
            meta:
              out.kind === "upscale"
                ? { width: out.width, height: out.height }
                : { count: out.count },
            patch: {
              lastPlacementStatus: "succeeded",
              lastPlacementAction: action,
              lastPlacementAt: Date.now(),
            },
          });
        }
        return out;
      } catch (error) {
        if (
          options.isCancelled?.() ||
          (error instanceof Error && error.message === "Cancelled")
        ) {
          recordTaskTrace(taskId, "place", {
            detail: `${action}:cancelled`,
            durationMs: Math.max(0, Date.now() - placeStart),
          });
        } else {
          recordTaskTrace(
            taskId,
            "place",
            buildPlacementFailureTraceOptions(
              action,
              error,
              Date.now() - placeStart,
            ),
          );
        }
        throw error;
      }
    });

  const tracked = run.finally(() => {
    endTaskPlacement(taskId);
    if (activeToolPlacements.get(taskId)?.promise === tracked) {
      activeToolPlacements.delete(taskId);
    }
    if (toolPlacementQueues.get(taskId) === tracked) {
      toolPlacementQueues.delete(taskId);
    }
  });

  activeToolPlacements.set(taskId, {
    key: resolvedKey,
    hasCustomCancel,
    isCancelled: options.isCancelled,
    promise: tracked,
  });
  toolPlacementQueues.set(taskId, tracked);
  return tracked;
}
