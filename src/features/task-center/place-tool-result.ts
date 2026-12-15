import { importLayerStack } from "../../photoshop/commands/layer-stack";
import {
  placeUpscaleResult,
  type UpscaleDestination,
} from "../../photoshop/commands/upscale-result";
import { useTaskStore } from "../../store/task-store";
import { ensureTaskAssets } from "./task-assets";

export type ToolPlacementOutcome =
  | { kind: "upscale"; width: number; height: number }
  | { kind: "layer-decomposition"; count: number };

export interface PlaceToolResultOptions {
  destination?: UpscaleDestination;
  isCancelled?: () => boolean;
}

const toolPlacementQueues = new Map<string, Promise<unknown>>();
const activeToolPlacements = new Map<
  string,
  { key: string; promise: Promise<ToolPlacementOutcome | undefined> }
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
  const task = await ensureTaskAssets(taskId);
  if (isCancelled()) throw new Error("Cancelled");
  if (!task?.toolResult || task.status !== "completed") return undefined;
  const result = task.toolResult;
  const resolvedDestination =
    result.kind === "upscale"
      ? (options.destination ?? result.destination)
      : undefined;

  if (
    !task.isOpen &&
    !(result.kind === "upscale" && resolvedDestination === "new-document")
  ) {
    throw new Error("Please associate this task with an open document first");
  }
  if (
    !(result.kind === "upscale" && resolvedDestination === "new-document") &&
    task.documentWidth !== undefined &&
    task.documentHeight !== undefined &&
    (result.source.width !== task.documentWidth ||
      result.source.height !== task.documentHeight)
  ) {
    throw new Error("Target document dimensions no longer match task source");
  }

  if (result.kind === "upscale") {
    const size = await placeUpscaleResult(
      task.resultUrls[0],
      { ...result.source, documentId: task.documentId },
      resolvedDestination ?? result.destination,
      result.name,
      isCancelled,
    );
    if (isCancelled()) throw new Error("Cancelled");
    useTaskStore
      .getState()
      .updatePlacement(taskId, { clearPendingPlacement: true });
    return { kind: "upscale", width: size.width, height: size.height };
  }

  if (!result.stack) throw new Error("Missing layer stack result");
  await importLayerStack(
    {
      ...result.stack,
      outputs: result.stack.outputs.map((layer, index) => ({
        ...layer,
        url: task.resultUrls[index] || layer.url,
      })),
    },
    { ...result.source, documentId: task.documentId },
    isCancelled,
  );
  if (isCancelled()) throw new Error("Cancelled");
  useTaskStore
    .getState()
    .updatePlacement(taskId, { clearPendingPlacement: true });
  return { kind: "layer-decomposition", count: result.stack.outputs.length };
}

/**
 * Single mutex-protected import entry for Upscale and Layer Decomposition tasks,
 * shared by both tool panels and Task Center. Deduplicates identical concurrent
 * imports and serializes distinct destinations for the same task.
 */
export function placeToolTaskResult(
  taskId: string,
  destinationOrOptions?: UpscaleDestination | PlaceToolResultOptions,
): Promise<ToolPlacementOutcome | undefined> {
  const options = normalizeOptions(destinationOrOptions);
  const existingTask = useTaskStore.getState().tasks[taskId];
  const resolvedKey =
    options.destination ??
    (existingTask?.toolResult?.kind === "upscale"
      ? existingTask.toolResult.destination
      : "default");

  const active = activeToolPlacements.get(taskId);
  if (active && active.key === resolvedKey) {
    return active.promise;
  }

  const previous = toolPlacementQueues.get(taskId) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() => executeToolTaskPlacement(taskId, options));

  const tracked = run.finally(() => {
    if (activeToolPlacements.get(taskId)?.promise === tracked) {
      activeToolPlacements.delete(taskId);
    }
    if (toolPlacementQueues.get(taskId) === tracked) {
      toolPlacementQueues.delete(taskId);
    }
  });

  activeToolPlacements.set(taskId, { key: resolvedKey, promise: tracked });
  toolPlacementQueues.set(taskId, tracked);
  return tracked;
}
