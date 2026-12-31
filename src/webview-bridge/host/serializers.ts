import { buildCompanionHistoryAssetUrl } from "../../companion/net-proxy";
import { isDataUrl, parseDataUrlHeader } from "../../core/media/data-url";
import {
  parseAnyDataUrl,
  prepareMediaBytesForPlacement,
} from "../../core/media/image-inspection";
import { isSvgUrlHint } from "../../core/media/svg-sanitize";
import { ModelManager } from "../../core/models/model-manager";
import type { Model } from "../../core/types";
import {
  isArtboardCompatibleComfyTask,
  placesIntoNewDocument,
} from "../../features/task-center/place-result";
import { uxp } from "../../globals";
import type { ComfyWorkflowRecord } from "../../infrastructure/comfyui";
import { uint8ArrayToBase64 } from "../../infrastructure/comfyui/png-encoder";
import { useTaskLiveStore } from "../../store/task-live-store";
import {
  getExpectedTaskResultSize,
  getPersistedResultMeta,
  getPersistedSelectedResultIndex,
  getTaskResultPersistState,
} from "../../store/task-persistence";
import {
  addBlobUrlRevokeListener,
  addTaskRemoveListener,
  TAB_OUTPAINT,
  TASK_STATUS_RUNNING,
  type Task,
} from "../../store/task-store";
import type {
  SerializedComfyWorkflowRecord,
  SerializedModelSummary,
  SerializedTask,
} from "../protocol";

const VECTOR_ONLY_MODEL_IDS = new Set([
  "fal-unlimited-svg",
  "fal-recraft-vectorize-pro",
  "fal-recraft-v4-1-vector",
  "fal-ideogram-vector",
]);

function isTaskResultSvg(
  task: Task,
  index: number,
  previewUrl: string,
): boolean {
  if (isSvgUrlHint(previewUrl) || isSvgUrlHint(task.resultUrls[index] ?? "")) {
    return true;
  }
  if (task.toolResult?.kind === "comfyui-outputs") {
    const matched = task.toolResult.outputs.some(
      (output) =>
        output.resultIndex === index &&
        (output.role === "svg_vector" || output.format === "svg"),
    );
    if (matched) return true;
  }
  // Trust inspected raster bytes over model option hints once resolved to a concrete non-SVG data URL.
  // Inspect only the leading header (falling back to the raw task URL while previewUrl is pending disk persist).
  const dataHeader = parseDataUrlHeader(
    previewUrl || task.resultUrls[index] || "",
  );
  if (
    dataHeader &&
    dataHeader.mimeType.startsWith("image/") &&
    dataHeader.mimeType !== "image/svg+xml"
  ) {
    return false;
  }
  if (VECTOR_ONLY_MODEL_IDS.has(task.modelId)) {
    return true;
  }
  const modelParams = (
    task.generationOptions as
      | { modelParams?: Record<string, unknown> }
      | undefined
  )?.modelParams;
  if (!modelParams) return false;
  const isEdit = Boolean(task.attachCanvas);
  switch (task.modelId) {
    case "apimart-gpt-image-2-6":
      return (
        !isEdit &&
        modelParams.gptChannel === "official" &&
        modelParams.gptOutput === "svg"
      );
    case "fal-gpt-image-2-6":
      return !isEdit && modelParams.gptOutput === "svg";
    case "kie-gpt-image-2-6":
      return (
        modelParams.gptVariant !== "economy" && modelParams.gptOutput === "svg"
      );
    case "grsai-gpt-image-2-6":
      return (
        (modelParams.gptChannel === undefined ||
          modelParams.gptChannel === "standard") &&
        modelParams.gptOutput === "svg"
      );
    case "apimart-nano-banana-3":
      return modelParams.nbChannel !== "ext" && modelParams.nbOutput === "svg";
    case "fal-nano-banana-3":
      return modelParams.nbOutput === "svg-layering";
    default:
      return false;
  }
}

const blobUrlDataCache = new Map<string, string>();
const inFlightBlobData = new Map<string, Promise<string>>();
const companionBlobThumbCache = new Map<string, string>();
const inFlightCompanionThumbs = new Map<string, Promise<string>>();
const companionFallbackBlobs = new Map<
  string,
  { taskId: string; sourceUrl: string; blobUrl: string }
>();
const COMPANION_THUMB_MAX_EDGE = 256;
// Inline data URLs larger than 512 KiB (~384 KiB binary) are withheld from companion
// snapshots until persisted to history (or converted to a zero-base64 `blob:` fallback if
// persistence is disabled/failed), preventing multi-MB JSON serialization OOM in QuickJS.
export const COMPANION_INLINE_DATA_URL_MAX_CHARS = 512 * 1024;

function releaseCompanionFallbackBlob(slotKey: string): void {
  const existing = companionFallbackBlobs.get(slotKey);
  if (!existing) return;
  companionFallbackBlobs.delete(slotKey);
  if (existing.blobUrl.startsWith("blob:")) {
    URL.revokeObjectURL(existing.blobUrl);
  }
}

export function evictCompanionTaskPreviewCache(taskId: string): void {
  if (!taskId) return;
  const prefix = `${taskId}:`;
  for (const key of [...companionFallbackBlobs.keys()]) {
    if (key.startsWith(prefix)) {
      releaseCompanionFallbackBlob(key);
    }
  }
}

function getOrCreateCompanionFallbackBlobUrl(
  taskId: string,
  index: number,
  sourceUrl: string,
): string {
  const slotKey = `${taskId}:${index}`;
  const existing = companionFallbackBlobs.get(slotKey);
  if (existing && existing.sourceUrl === sourceUrl) {
    return existing.blobUrl;
  }
  if (existing) {
    releaseCompanionFallbackBlob(slotKey);
  }
  if (
    typeof URL?.createObjectURL !== "function" ||
    typeof Blob !== "function"
  ) {
    return "";
  }
  const parsed = parseAnyDataUrl(sourceUrl);
  if (!parsed) return "";
  const buf = (
    parsed.bytes.byteOffset === 0 &&
    parsed.bytes.byteLength === parsed.bytes.buffer.byteLength
      ? parsed.bytes.buffer
      : parsed.bytes.buffer.slice(
          parsed.bytes.byteOffset,
          parsed.bytes.byteOffset + parsed.bytes.byteLength,
        )
  ) as ArrayBuffer;
  const blobUrl = URL.createObjectURL(
    new Blob([buf], { type: parsed.mimeType || "image/png" }),
  );
  companionFallbackBlobs.set(slotKey, { taskId, sourceUrl, blobUrl });
  return blobUrl;
}

export function evictPreviewUrlCache(url: string): void {
  if (!url) return;
  blobUrlDataCache.delete(url);
  const thumb = companionBlobThumbCache.get(url);
  if (thumb !== undefined) {
    companionBlobThumbCache.delete(url);
    if (thumb && thumb !== url && thumb.startsWith("blob:")) {
      URL.revokeObjectURL(thumb);
    }
  }
}

addBlobUrlRevokeListener(evictPreviewUrlCache);
addTaskRemoveListener(evictCompanionTaskPreviewCache);

function isDesktopCompanionRuntime(): boolean {
  return uxp?.versions?.uxp === "desktop-companion";
}

async function createCompanionBlobThumbnail(url: string): Promise<string> {
  if (!url.startsWith("blob:")) return url;
  const cached = companionBlobThumbCache.get(url);
  if (cached) return cached;
  const existing = inFlightCompanionThumbs.get(url);
  if (existing) return existing;
  if (
    typeof createImageBitmap !== "function" ||
    typeof document === "undefined"
  ) {
    return url;
  }
  const job = (async () => {
    try {
      const resp = await fetch(url);
      const blob = await resp.blob();
      if (!blob.size || blob.type === "image/svg+xml") {
        return url;
      }
      const bitmap = await createImageBitmap(blob);
      try {
        const sw = bitmap.width;
        const sh = bitmap.height;
        if (sw <= COMPANION_THUMB_MAX_EDGE && sh <= COMPANION_THUMB_MAX_EDGE) {
          companionBlobThumbCache.set(url, url);
          return url;
        }
        const scale = COMPANION_THUMB_MAX_EDGE / Math.max(sw, sh);
        const dw = Math.max(1, Math.round(sw * scale));
        const dh = Math.max(1, Math.round(sh * scale));
        const canvas = document.createElement("canvas");
        canvas.width = dw;
        canvas.height = dh;
        const ctx = canvas.getContext("2d");
        if (!ctx) return url;
        ctx.drawImage(bitmap, 0, 0, dw, dh);
        const thumbBlob = await new Promise<Blob | null>((resolve) => {
          canvas.toBlob(resolve, "image/webp", 0.82);
        });
        const resolvedBlob =
          thumbBlob ??
          (await new Promise<Blob | null>((resolve) => {
            canvas.toBlob(resolve, "image/png");
          }));
        if (!resolvedBlob) return url;
        const thumbUrl = URL.createObjectURL(resolvedBlob);
        const prev = companionBlobThumbCache.get(url);
        if (prev && prev !== url && prev !== thumbUrl && prev.startsWith("blob:")) {
          URL.revokeObjectURL(prev);
        }
        if (companionBlobThumbCache.size >= 160) {
          const firstKey = companionBlobThumbCache.keys().next().value;
          if (firstKey) {
            const old = companionBlobThumbCache.get(firstKey);
            companionBlobThumbCache.delete(firstKey);
            if (old && old !== firstKey && old.startsWith("blob:")) {
              URL.revokeObjectURL(old);
            }
          }
        }
        companionBlobThumbCache.set(url, thumbUrl);
        return thumbUrl;
      } finally {
        bitmap.close();
      }
    } catch {
      return url;
    }
  })().finally(() => {
    inFlightCompanionThumbs.delete(url);
  });
  inFlightCompanionThumbs.set(url, job);
  return job;
}

export async function resolvePreviewUrl(url: string): Promise<string> {
  if (!url || !url.startsWith("blob:")) return url;
  // On Desktop Companion, host and panel iframe share the same origin (`http://mygo.localhost`),
  // so `blob:` URLs load directly without cloning multi-MB base64 strings across postMessage.
  if (isDesktopCompanionRuntime()) {
    return url;
  }
  const cached = blobUrlDataCache.get(url);
  if (cached) return cached;
  const existing = inFlightBlobData.get(url);
  if (existing) return existing;
  const job = (async () => {
    try {
      const response = await fetch(url);
      const buffer = await response.arrayBuffer();
      const headerMime = response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim();
      const { bytes: safeBytes, media } = prepareMediaBytesForPlacement(
        new Uint8Array(buffer),
        headerMime,
      );
      const mime =
        media.format !== "unknown" && media.mimeType.startsWith("image/")
          ? media.mimeType
          : headerMime && headerMime.startsWith("image/")
            ? headerMime
            : "image/png";
      const dataUrl = `data:${mime};base64,${uint8ArrayToBase64(safeBytes)}`;
      if (blobUrlDataCache.size >= 60) {
        const firstKey = blobUrlDataCache.keys().next().value;
        if (firstKey) blobUrlDataCache.delete(firstKey);
      }
      blobUrlDataCache.set(url, dataUrl);
      return dataUrl;
    } catch {
      return "";
    }
  })().finally(() => {
    inFlightBlobData.delete(url);
  });
  inFlightBlobData.set(url, job);
  return job;
}

const serializedTaskCache = new WeakMap<
  Task,
  {
    companion: boolean;
    rawLive: unknown;
    persistedKey: string;
    result: SerializedTask;
  }
>();

export async function serializeTask(task: Task): Promise<SerializedTask> {
  const companion = isDesktopCompanionRuntime();
  const rawLive =
    task.status === TASK_STATUS_RUNNING
      ? useTaskLiveStore.getState().byTaskId[task.taskId]
      : undefined;
  const persistedKey = companion
    ? task.resultUrls
        .map((_, index) => {
          const fileName = getPersistedResultMeta(task.taskId, index)?.fileName;
          if (fileName) return `f:${fileName}`;
          return `s:${getTaskResultPersistState(task.taskId, index)}`;
        })
        .join("|")
    : "";
  const cached = serializedTaskCache.get(task);
  if (
    cached &&
    cached.companion === companion &&
    cached.rawLive === rawLive &&
    cached.persistedKey === persistedKey
  ) {
    return cached.result;
  }

  let previewUrls: string[];
  let fullResultUrls: string[] | undefined;
  let thumbnailsReady = false;

  if (companion) {
    const fullList: string[] = [];
    let usedLocalAsset = false;
    let allResolved = task.resultUrls.length > 0;
    previewUrls = await Promise.all(
      task.resultUrls.map(async (url, index) => {
        const expectedSize = getExpectedTaskResultSize(task, index);
        const persisted = getPersistedResultMeta(task.taskId, index);
        if (persisted?.fileName) {
          releaseCompanionFallbackBlob(`${task.taskId}:${index}`);
          const thumb = buildCompanionHistoryAssetUrl(persisted.fileName, {
            maxEdge: COMPANION_THUMB_MAX_EDGE,
            expectedWidth: expectedSize?.width,
            expectedHeight: expectedSize?.height,
          });
          const full = buildCompanionHistoryAssetUrl(persisted.fileName, {
            expectedWidth: expectedSize?.width,
            expectedHeight: expectedSize?.height,
          });
          if (thumb && full) {
            usedLocalAsset = true;
            fullList[index] = full;
            return thumb;
          }
        }
        if (url.startsWith("blob:")) {
          fullList[index] = url;
          return createCompanionBlobThumbnail(url);
        }
        if (isDataUrl(url) && url.length > COMPANION_INLINE_DATA_URL_MAX_CHARS) {
          const persistState = getTaskResultPersistState(task.taskId, index);
          if (persistState === "pending") {
            allResolved = false;
            fullList[index] = "";
            return "";
          }
          // Persistence is disabled or failed: expose a zero-base64 `blob:` handle so
          // Go UI can still render thumbnails/lightbox without serializing multi-MB JSON.
          const fallbackUrl = getOrCreateCompanionFallbackBlobUrl(
            task.taskId,
            index,
            url,
          );
          if (!fallbackUrl) allResolved = false;
          fullList[index] = fallbackUrl;
          return fallbackUrl;
        }
        if (!url) allResolved = false;
        fullList[index] = url;
        return url;
      }),
    );
    fullResultUrls = fullList;
    thumbnailsReady =
      Boolean(task.deferredHistory) &&
      allResolved &&
      (usedLocalAsset ||
        previewUrls.every((u) => /^https?:\/\//i.test(u) || isDataUrl(u)));
  } else {
    previewUrls = await Promise.all(
      task.resultUrls.map((url) => resolvePreviewUrl(url)),
    );
  }
  const resultIsSvg = previewUrls.map((previewUrl, index) =>
    isTaskResultSvg(task, index, previewUrl),
  );
  let selectedIndex = task.currentSelectedUrl
    ? task.resultUrls.indexOf(task.currentSelectedUrl)
    : -1;
  if (selectedIndex === -1 && task.deferredHistory) {
    const persistedSelected = getPersistedSelectedResultIndex(task.taskId);
    if (
      typeof persistedSelected === "number" &&
      persistedSelected >= 0 &&
      persistedSelected < task.resultUrls.length
    ) {
      selectedIndex = persistedSelected;
    }
  }
  const liveState = rawLive
    ? {
        ...(rawLive.phase ? { phase: rawLive.phase } : {}),
        ...(rawLive.stage ? { stage: rawLive.stage } : {}),
        ...(typeof rawLive.progress === "number"
          ? { progress: rawLive.progress }
          : {}),
        ...(typeof rawLive.queuePosition === "number"
          ? { queuePosition: rawLive.queuePosition }
          : {}),
        ...(rawLive.currentNodeTitle
          ? { currentNodeTitle: rawLive.currentNodeTitle }
          : {}),
        ...(typeof rawLive.step === "number" ? { step: rawLive.step } : {}),
        ...(typeof rawLive.maxSteps === "number"
          ? { maxSteps: rawLive.maxSteps }
          : {}),
        ...(rawLive.providerId ? { providerId: rawLive.providerId } : {}),
        ...(typeof rawLive.activeSlots === "number"
          ? { activeSlots: rawLive.activeSlots }
          : {}),
        ...(typeof rawLive.queuedSlots === "number"
          ? { queuedSlots: rawLive.queuedSlots }
          : {}),
        ...(typeof rawLive.completedCount === "number"
          ? { completedCount: rawLive.completedCount }
          : {}),
        ...(typeof rawLive.failedCount === "number"
          ? { failedCount: rawLive.failedCount }
          : {}),
        ...(typeof rawLive.targetCount === "number"
          ? { targetCount: rawLive.targetCount }
          : {}),
      }
    : undefined;
  const serialized: SerializedTask = {
    taskId: task.taskId,
    documentId: task.documentId,
    documentName: task.documentName,
    tabType: task.tabType,
    ...(typeof task.attachCanvas === "boolean"
      ? { attachCanvas: task.attachCanvas }
      : {}),
    modelId: task.modelId,
    prompt: task.prompt,
    status: task.status,
    stage: task.stage,
    progress: task.progress,
    ...(liveState ? { liveState } : {}),
    estimatedSeconds: task.estimatedSeconds,
    createdAt: task.createdAt,
    completedAt: task.completedAt,
    errorMessage: task.errorMessage,
    resultUrls: previewUrls,
    ...(fullResultUrls ? { fullResultUrls } : {}),
    ...(thumbnailsReady ? { thumbnailsReady: true } : {}),
    resultIsSvg,
    currentSelectedIndex: selectedIndex,
    hasPlacedLayer: task.lastPlacedLayerId != null,
    hasPendingPlacement: task.hasPendingPlacement,
    isOpen: task.isOpen,
    canPlace: task.isOpen || placesIntoNewDocument(task),
    deferredHistory: Boolean(task.deferredHistory),
    interrupted: Boolean(task.interrupted),
    hasCheckpoint: Boolean(task.checkpoint),
    toolResultKind: task.toolResult?.kind ?? null,
    canPlaceToArtboard:
      task.tabType !== "erase" &&
      task.tabType !== TAB_OUTPAINT &&
      (task.toolResult?.kind == null || isArtboardCompatibleComfyTask(task)),
    targetCount: task.targetCount ?? 1,
    failedSubtasks: task.failedSubtasks ?? 0,
  };
  serializedTaskCache.set(task, {
    companion,
    rawLive,
    persistedKey,
    result: serialized,
  });
  return serialized;
}

export function serializeComfyRecords(
  records: ComfyWorkflowRecord[],
): SerializedComfyWorkflowRecord[] {
  return records.map((r) => ({
    id: r.pkg.id,
    name: r.pkg.name,
    category: r.pkg.category,
    ...(r.pkg.supportedModes?.length
      ? { supportedModes: [...r.pkg.supportedModes] }
      : {}),
    source: r.source,
    enabled: r.enabled,
  }));
}

export function serializeModelSummary(
  m: Model,
  providerLabelById: Map<string, string>,
  normalizeProviderId = false,
  hiddenModelIds?: ReadonlySet<string>,
): SerializedModelSummary {
  const rawProviderId = m.providerId || m.provider;
  const providerId = normalizeProviderId
    ? rawProviderId.toLowerCase()
    : rawProviderId;
  const caps = m.capabilities;
  const refImagesEnabled = Boolean(caps.ref_images);
  const refImagesGenerateEnabled = Boolean(
    caps.ref_images_generate !== undefined
      ? caps.ref_images_generate
      : caps.ref_images,
  );
  const rawMaxRef = caps.maxRefImages;
  const rawMaxRefGen = caps.maxRefImagesGenerate ?? caps.maxRefImages;
  return {
    id: m.id,
    name: m.name,
    provider: providerLabelById.get(providerId) || m.provider,
    providerId,
    hidden: hiddenModelIds
      ? hiddenModelIds.has(m.id)
      : ModelManager.isModelHidden(m.id),
    defaultHidden: ModelManager.isModelDefaultHidden(m.id),
    editEnabled: caps.edit !== false,
    generateEnabled: caps.generate !== false,
    refImagesEnabled,
    refImagesGenerateEnabled,
    maxRefImages: refImagesEnabled
      ? Math.max(0, typeof rawMaxRef === "number" ? rawMaxRef : 8)
      : 0,
    maxRefImagesGenerate: refImagesGenerateEnabled
      ? Math.max(0, typeof rawMaxRefGen === "number" ? rawMaxRefGen : 8)
      : 0,
    promptOptional: Boolean(caps.promptOptional),
    hasChannels: Boolean(m.channels && m.channels.length > 1),
  };
}
