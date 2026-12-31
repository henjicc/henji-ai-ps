/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  type CropExpansionErrorReason,
  type OutpaintAnchor,
  type OutpaintExpansion,
  type OutpaintMode,
  type OutpaintPresetId,
  computeExpansionFromCropDescriptor,
  computeExpansionFromPreset,
  makeOutpaintRect,
  planOutpaintExecution,
} from "../../../core/outpaint";
import type { AsyncMutex } from "../../../core/scheduler/provider-concurrency";
import { psCaptureMutex } from "../../../core/use-cases/run-generation";
import {
  computeFalNativeOutpaintSizing,
  resolveOutpaintModelSpec,
  runOutpaintGeneration,
} from "../../../features/outpaint/use-cases/run-outpaint";
import { type LangCode, t } from "../../../i18n";
import { sanitizeLogValue } from "../../../infrastructure/ai-sdk/logger";
import { estimateOutpaintPrice } from "../../../infrastructure/ai-sdk/price-estimate";
import {
  findExtensionModelById,
  getEnabledExtensionProviders,
  isExtensionModelId,
  onExtensionsChanged,
} from "../../../infrastructure/extensions/runtime";
import {
  getComfyUiConfig,
  getProviders,
  getShowPriceEstimate,
  getToolParams,
  getUnifiedProviderApiKey,
  isProviderEnabled,
  saveToolParams,
} from "../../../infrastructure/storage";
import {
  getOutpaintSelectableModels,
  isNativeOutpaintModelId,
} from "../../../models/outpaint";
import {
  type OutpaintCropCommittedEvent,
  cancelOutpaintCropSession,
  queryOutpaintCanvasContext,
  startOutpaintCropSession,
} from "../../../photoshop/commands/outpaint-crop";
import { app } from "../../../photoshop/host";
import { useAppStore } from "../../../store/app-store";
import { useOutpaintStore } from "../../../store/outpaint-store";
import { useTaskStore } from "../../../store/task-store";
import type {
  OutpaintCancelCropResult,
  OutpaintPlanPreview,
  OutpaintPlanRpcArgs,
  OutpaintRunRpcArgs,
  OutpaintRunRpcResult,
  OutpaintStartCropResult,
  OutpaintStateResult,
  SerializedOutpaintModelSummary,
  SerializedOutpaintStoreState,
} from "../../protocol";
import { broadcast, connectedWebViews, emitToast } from "../connection";
import {
  notifyCanvasStateChanged,
  scheduleSnapshotBroadcast,
} from "../snapshot";
import { isCancellationError } from "./cancellation";
import type { RpcHandlers } from "./types";

function serializeOutpaintStoreState(): SerializedOutpaintStoreState {
  const s = useOutpaintStore.getState();
  return {
    sizingMode: s.sizingMode,
    executionMode: s.executionMode,
    presetId: s.presetId,
    anchor: s.anchor,
    manualExpansion: { ...s.manualExpansion },
    modelId: s.modelId,
    prompt: s.prompt,
    isCropSessionActive: s.isCropSessionActive,
    cropSessionDocId: s.cropSessionDocId,
    cropBaseline: s.cropBaseline ? { ...s.cropBaseline } : null,
    cropCommitted: s.cropCommitted,
    cropError: s.cropError,
    detectedExpansion: s.detectedExpansion ? { ...s.detectedExpansion } : null,
    busy: s.busy,
  };
}

async function listSerializedOutpaintModels(): Promise<
  SerializedOutpaintModelSummary[]
> {
  const rawProviders = getProviders();
  const keyFlags = await Promise.all(
    rawProviders.map(async (p) => {
      const key = await getUnifiedProviderApiKey(p.id);
      return [p.id, Boolean(key.trim())] as const;
    }),
  );
  const enabledProviderIds = new Set<string>();
  const providerLabelById = new Map<string, string>();
  for (let i = 0; i < rawProviders.length; i += 1) {
    const p = rawProviders[i];
    const hasKey = keyFlags[i][1];
    providerLabelById.set(p.id, t(p.labelKey));
    if (hasKey && isProviderEnabled(p.id)) {
      enabledProviderIds.add(p.id);
    }
  }
  if (getComfyUiConfig().enabled) {
    enabledProviderIds.add("comfyui");
    providerLabelById.set("comfyui", "ComfyUI");
  }
  for (const extProv of getEnabledExtensionProviders()) {
    enabledProviderIds.add(extProv.id);
    providerLabelById.set(extProv.id, extProv.name);
  }

  return getOutpaintSelectableModels({ enabledProviderIds }).map((item) => {
    const spec = resolveOutpaintModelSpec(item);
    return {
      id: item.id,
      name: item.name,
      provider: providerLabelById.get(item.providerId) || item.provider,
      providerId: item.providerId,
      kind: item.kind,
      isNativeOutpaint: item.isNativeOutpaint,
      isComfyUi: item.isComfyUi,
      promptOptional: item.promptOptional,
      maxEdge: spec.maxEdge,
      minRatio: spec.minRatio,
      maxRatio: spec.maxRatio,
      ...(spec.maxSideExpand !== undefined
        ? { maxSideExpand: spec.maxSideExpand }
        : {}),
      supportsFullCanvasRef: spec.supportsFullCanvasRef,
      hasChannels: spec.hasChannels,
    };
  });
}

async function buildOutpaintStateResult(
  documentId?: number,
): Promise<OutpaintStateResult> {
  const [canvas, models] = await Promise.all([
    queryOutpaintCanvasContext(documentId).catch(() => null),
    listSerializedOutpaintModels(),
  ]);
  const savedModelId = getToolParams("outpaint").modelId;
  const storeModelId = useOutpaintStore.getState().modelId;
  const defaultModelId =
    typeof savedModelId === "string" &&
    models.some((m) => m.id === savedModelId)
      ? savedModelId
      : storeModelId && models.some((m) => m.id === storeModelId)
        ? storeModelId
        : (models[0]?.id ?? null);

  return {
    canvas,
    models,
    defaultModelId,
    state: serializeOutpaintStoreState(),
  };
}

let outpaintNotifySeq = 0;
let lastOutpaintBroadcastSeq = 0;

/** Push latest outpaint model list & reconciled selection to live UI clients. */
export async function notifyOutpaintStateChanged(): Promise<void> {
  if (connectedWebViews.size === 0) return;
  const seq = ++outpaintNotifySeq;
  const payload = await buildOutpaintStateResult().catch(() => null);
  if (
    payload &&
    seq > lastOutpaintBroadcastSeq &&
    connectedWebViews.size > 0
  ) {
    lastOutpaintBroadcastSeq = seq;
    broadcast({ kind: "outpaint-state-changed", payload });
  }
}

onExtensionsChanged(() => {
  void notifyOutpaintStateChanged();
});

function formatOutpaintCropError(
  reason: CropExpansionErrorReason,
  language: LangCode,
): string {
  const isEn = language === "en";
  switch (reason) {
    case "rotated_crop_unsupported":
      return isEn
        ? "Rotated crop expansion is not supported. Undo and drag outward at 0°."
        : "暂不支持带旋转角度的裁剪扩图，请撤销后保持 0° 水平拉出画布";
    case "no_expansion":
      return isEn
        ? "No outward expansion detected. Drag the crop box outside the canvas border and confirm."
        : "未检测到向外扩展区域，请将裁剪框拖出原画布边界后再确认";
    case "unsupported_unit":
    case "invalid_input":
    default:
      return isEn
        ? "Could not read crop expansion bounds. Retry or switch to preset/manual expansion."
        : "无法解析裁剪扩展范围，请重试或改用预设/手动数值扩图";
  }
}

function inferOriginalOffsetFromLayers(
  documentId: number,
  prevWidth: number,
  prevHeight: number,
  dw: number,
  dh: number,
): { left: number; top: number } | null {
  try {
    const doc =
      app.documents.find((candidate: any) => candidate?.id === documentId) ??
      app.activeDocument;
    if (!doc) return null;

    const readLayerRect = (layer: any) => {
      const b = layer?.bounds;
      if (!b || typeof b !== "object") return null;
      const left = Number(b.left ?? b._left);
      const top = Number(b.top ?? b._top);
      const right =
        b.right !== undefined || b._right !== undefined
          ? Number(b.right ?? b._right)
          : left + Number(b.width);
      const bottom =
        b.bottom !== undefined || b._bottom !== undefined
          ? Number(b.bottom ?? b._bottom)
          : top + Number(b.height);
      if (
        !Number.isFinite(left) ||
        !Number.isFinite(top) ||
        !Number.isFinite(right) ||
        !Number.isFinite(bottom)
      ) {
        return null;
      }
      return { left, top, width: right - left, height: bottom - top };
    };

    const candidates: any[] = [];
    const activeLayers = (doc as any).activeLayers;
    if (activeLayers && typeof activeLayers.length === "number") {
      for (let i = 0; i < activeLayers.length; i += 1) {
        if (activeLayers[i]) candidates.push(activeLayers[i]);
      }
    }
    const allLayers = (doc as any).layers;
    if (allLayers && typeof allLayers.length === "number") {
      for (let i = 0; i < allLayers.length; i += 1) {
        const layer = allLayers[i];
        if (layer && !candidates.includes(layer)) {
          candidates.push(layer);
        }
      }
    }

    for (const layer of candidates) {
      const rect = readLayerRect(layer);
      if (!rect) continue;
      if (
        Math.abs(rect.width - prevWidth) <= 2 &&
        Math.abs(rect.height - prevHeight) <= 2 &&
        rect.left >= -2 &&
        rect.top >= -2 &&
        rect.left <= dw + 2 &&
        rect.top <= dh + 2
      ) {
        return {
          left: Math.max(0, Math.min(dw, Math.round(rect.left))),
          top: Math.max(0, Math.min(dh, Math.round(rect.top))),
        };
      }
    }
  } catch {
    // Fall back to centered offset if host layer bounds cannot be read.
  }
  return null;
}

async function handleOutpaintCropCommitted(
  event: OutpaintCropCommittedEvent,
): Promise<void> {
  const lang = useAppStore.getState().language;
  const store = useOutpaintStore.getState();

  if (event.to) {
    const parsed = computeExpansionFromCropDescriptor(
      event.prevWidth,
      event.prevHeight,
      event.resolution,
      event.to,
      event.angleDeg,
    );
    if (parsed.ok) {
      store.recordCropCommitted({
        ...parsed.expansion,
        source: "crop",
        originalRect: parsed.originalRectInTarget,
        keptSourceRect: parsed.keptSourceRect,
        hasCrop: parsed.hasCrop,
      });
    } else {
      store.setCropError(formatOutpaintCropError(parsed.reason, lang));
    }
  } else if (
    typeof event.angleDeg === "number" &&
    Math.abs(event.angleDeg) > 0.01
  ) {
    store.setCropError(
      formatOutpaintCropError("rotated_crop_unsupported", lang),
    );
  } else {
    const dw = Math.max(0, Math.round(event.nextWidth - event.prevWidth));
    const dh = Math.max(0, Math.round(event.nextHeight - event.prevHeight));
    if (dw <= 0 && dh <= 0) {
      store.setCropError(formatOutpaintCropError("no_expansion", lang));
    } else {
      // Prefer inferring true original-canvas offset from matching layer bounds
      // before falling back to symmetric 50/50 centering when descriptor.to is omitted.
      const inferredOffset = inferOriginalOffsetFromLayers(
        event.documentId,
        event.prevWidth,
        event.prevHeight,
        dw,
        dh,
      );
      const left = inferredOffset ? inferredOffset.left : Math.floor(dw / 2);
      const right = Math.max(0, dw - left);
      const top = inferredOffset ? inferredOffset.top : Math.floor(dh / 2);
      const bottom = Math.max(0, dh - top);
      store.recordCropCommitted({
        top,
        right,
        bottom,
        left,
        source: "crop",
        originalRect: makeOutpaintRect(
          left,
          top,
          left + event.prevWidth,
          top + event.prevHeight,
        ),
        keptSourceRect: makeOutpaintRect(
          0,
          0,
          event.prevWidth,
          event.prevHeight,
        ),
        hasCrop: false,
      });
    }
  }

  notifyCanvasStateChanged();
  scheduleSnapshotBroadcast();
  const payload = await buildOutpaintStateResult(event.documentId).catch(
    () => null,
  );
  if (payload) {
    broadcast({ kind: "outpaint-state-changed", payload });
  }
}

export const outpaintRpcHandlers: RpcHandlers = {
  "outpaint.getState": async (args) => {
    const docId =
      typeof args?.documentId === "number" ? args.documentId : undefined;
    return buildOutpaintStateResult(docId);
  },
  "outpaint.plan": async (args) => {
    const input = args as unknown as OutpaintPlanRpcArgs;
    const canvas = await queryOutpaintCanvasContext(
      typeof input.documentId === "number" ? input.documentId : undefined,
    ).catch(() => null);
    const store = useOutpaintStore.getState();

    let origW =
      typeof input.origWidth === "number" &&
      Number.isFinite(input.origWidth) &&
      input.origWidth > 0
        ? Math.round(input.origWidth)
        : 0;
    let origH =
      typeof input.origHeight === "number" &&
      Number.isFinite(input.origHeight) &&
      input.origHeight > 0
        ? Math.round(input.origHeight)
        : 0;

    if (
      (origW <= 0 || origH <= 0) &&
      !input.presetId &&
      store.cropCommitted &&
      store.detectedExpansion?.source === "crop" &&
      store.detectedExpansion.originalRect &&
      (!canvas || store.cropSessionDocId === canvas.documentId)
    ) {
      origW = store.detectedExpansion.originalRect.width;
      origH = store.detectedExpansion.originalRect.height;
    } else if ((origW <= 0 || origH <= 0) && canvas) {
      origW = canvas.workingWidth;
      origH = canvas.workingHeight;
    }

    if (origW <= 0 || origH <= 0) {
      return null;
    }

    let expansion: OutpaintExpansion;
    if (input.presetId) {
      expansion = computeExpansionFromPreset(
        origW,
        origH,
        input.presetId as OutpaintPresetId,
        (input.anchor ?? "center") as OutpaintAnchor,
      );
    } else if (input.expansion) {
      const clean = (v: unknown) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
      };
      expansion = {
        top: clean(input.expansion.top),
        right: clean(input.expansion.right),
        bottom: clean(input.expansion.bottom),
        left: clean(input.expansion.left),
      };
    } else if (store.detectedExpansion) {
      expansion = {
        top: store.detectedExpansion.top,
        right: store.detectedExpansion.right,
        bottom: store.detectedExpansion.bottom,
        left: store.detectedExpansion.left,
      };
    } else {
      expansion = { top: 0, right: 0, bottom: 0, left: 0 };
    }

    const modelId = String(input.modelId ?? "");
    const selectable = getOutpaintSelectableModels({
      includeHidden: true,
    }).find((m) => m.id === modelId);
    const spec = selectable
      ? resolveOutpaintModelSpec(selectable, input.controls)
      : undefined;
    const requestedMode: OutpaintMode = selectable?.isNativeOutpaint
      ? "whole"
      : (input.mode ?? "auto");

    const plan = planOutpaintExecution({
      origW,
      origH,
      expansion,
      mode: requestedMode,
      modelMaxEdge: spec?.maxEdge,
      modelMinRatio: spec?.minRatio,
      modelMaxRatio: spec?.maxRatio,
    });

    const language = useAppStore.getState().language;
    const nativeSizing =
      selectable?.isNativeOutpaint || isNativeOutpaintModelId(modelId)
        ? computeFalNativeOutpaintSizing(origW, origH, expansion)
        : null;
    const priceTargetWidth = nativeSizing
      ? nativeSizing.sentWidth +
        nativeSizing.expandLeft +
        nativeSizing.expandRight
      : plan.targetWidth;
    const priceTargetHeight = nativeSizing
      ? nativeSizing.sentHeight +
        nativeSizing.expandTop +
        nativeSizing.expandBottom
      : plan.targetHeight;

    const priceEstimate =
      getShowPriceEstimate() && modelId && plan.totalCalls > 0
        ? await estimateOutpaintPrice({
            modelId,
            targetWidth: priceTargetWidth,
            targetHeight: priceTargetHeight,
            totalCalls: plan.totalCalls,
            controls: input.controls,
            model: selectable?.editModel,
            language,
          })
        : null;

    const willScaleForNativeLimit = nativeSizing
      ? nativeSizing.scaledForLimit
      : undefined;

    const preview: OutpaintPlanPreview = {
      origWidth: origW,
      origHeight: origH,
      targetWidth: plan.targetWidth,
      targetHeight: plan.targetHeight,
      effectiveMode: plan.effectiveMode,
      totalCalls: plan.totalCalls,
      stageCount: plan.stages.length,
      estimatedUpscaleFactor: Number(plan.estimatedUpscaleFactor.toFixed(2)),
      priceEstimate,
      priceEstimateText: priceEstimate?.text ?? null,
      expansion,
      originalRectInTarget: plan.originalRectInTarget,
      reason: plan.reason,
      ...(willScaleForNativeLimit !== undefined
        ? { willScaleForNativeLimit }
        : {}),
    };
    return preview;
  },
  "outpaint.startCrop": async (args) => {
    const docId =
      typeof args?.documentId === "number" ? args.documentId : undefined;
    const handle = await startOutpaintCropSession(handleOutpaintCropCommitted, {
      documentId: docId,
    });
    useOutpaintStore.getState().startCropSession({
      documentId: handle.documentId,
      baseline: {
        width: handle.prevWidth,
        height: handle.prevHeight,
        resolution: handle.resolution,
        isArtboard: handle.isArtboard,
        artboardId: handle.activeArtboardId ?? undefined,
        artboardRect: handle.activeArtboardRect,
        historyCount: handle.historyCount,
        prevToolId: handle.prevToolId,
      },
    });
    scheduleSnapshotBroadcast();
    const latest = await buildOutpaintStateResult(handle.documentId).catch(
      () => null,
    );
    if (latest) {
      broadcast({ kind: "outpaint-state-changed", payload: latest });
    }
    const result: OutpaintStartCropResult = {
      documentId: handle.documentId,
      prevWidth: handle.prevWidth,
      prevHeight: handle.prevHeight,
      resolution: handle.resolution,
      isArtboard: handle.isArtboard,
      activeArtboardId: handle.activeArtboardId,
      activeArtboardRect: handle.activeArtboardRect,
    };
    return result;
  },
  "outpaint.cancelCrop": async (args) => {
    const store = useOutpaintStore.getState();
    const prevToolId = store.cropBaseline?.prevToolId ?? null;
    store.setBusy(true);
    try {
      const { revertedHistory } = await cancelOutpaintCropSession({
        revertCropHistory: Boolean(args?.revertCropHistory),
        prevToolId,
      });
      useOutpaintStore.getState().cancelCropSession();
      notifyCanvasStateChanged();
      scheduleSnapshotBroadcast();
      const latest = await buildOutpaintStateResult().catch(() => null);
      if (latest) {
        broadcast({ kind: "outpaint-state-changed", payload: latest });
      }
      const result: OutpaintCancelCropResult = { revertedHistory };
      return result;
    } finally {
      useOutpaintStore.getState().setBusy(false);
    }
  },
  "outpaint.run": async (args) => {
    const input = args as unknown as OutpaintRunRpcArgs;
    if (
      input?.modelId &&
      (!isExtensionModelId(input.modelId) ||
        Boolean(findExtensionModelById(input.modelId)))
    ) {
      saveToolParams("outpaint", {
        ...getToolParams("outpaint"),
        modelId: input.modelId,
      });
      useOutpaintStore.getState().setModelId(input.modelId);
    }

    type OutpaintCreatedInfo =
      | string
      | {
          taskId: string;
          effectiveMode: "whole" | "strip";
          totalCalls: number;
        };
    type OutpaintRunCompatInput = Omit<
      Parameters<typeof runOutpaintGeneration>[0],
      "onTaskCreated"
    > & {
      captureMutex?: AsyncMutex;
      onTaskCreated?: (info: OutpaintCreatedInfo) => void;
    };

    useOutpaintStore.getState().setBusy(true);
    let createdTaskId: string | null = null;
    let readySettled = false;
    let resolveReady!: (value: OutpaintRunRpcResult) => void;
    const readyPromise = new Promise<OutpaintRunRpcResult>((resolve) => {
      resolveReady = (value) => {
        if (readySettled) return;
        readySettled = true;
        resolve(value);
      };
    });

    const outpaintInput: OutpaintRunCompatInput = {
      modelId: String(input?.modelId ?? ""),
      mode: input?.mode,
      expansion: input?.expansion ?? { top: 0, right: 0, bottom: 0, left: 0 },
      originalRect: input?.originalRect,
      alreadyExpandedByCrop: Boolean(input?.alreadyExpandedByCrop),
      prompt: input?.prompt,
      controls: input?.controls,
      documentId: input?.documentId,
      featherWidth: input?.featherWidth,
      language: useAppStore.getState().language === "en" ? "en" : "zh",
      captureMutex: psCaptureMutex,
      onTaskCreated: (info: OutpaintCreatedInfo) => {
        const normalized =
          typeof info === "string"
            ? {
                taskId: info,
                effectiveMode: "whole" as const,
                totalCalls: 1,
              }
            : info;
        createdTaskId = normalized.taskId;
        useOutpaintStore.getState().setBusy(false);
        scheduleSnapshotBroadcast();
        resolveReady({
          taskId: normalized.taskId,
          status: "running",
          placedLayerIds: [],
          effectiveMode: normalized.effectiveMode,
          totalCalls: normalized.totalCalls,
        });
      },
    };

    const detachedOutpaint = runOutpaintGeneration(
      outpaintInput as Parameters<typeof runOutpaintGeneration>[0],
    );

    void detachedOutpaint
      .then((runRes) => {
        useOutpaintStore.getState().setBusy(false);
        resolveReady({
          taskId: runRes.taskId,
          status: runRes.status,
          placedLayerIds: runRes.placedLayerIds,
          effectiveMode: runRes.plan.effectiveMode,
          totalCalls: runRes.plan.totalCalls,
          ...(runRes.errorMessage ? { errorMessage: runRes.errorMessage } : {}),
        });
      })
      .catch((error) => {
        useOutpaintStore.getState().setBusy(false);
        if (isCancellationError(error, { taskId: createdTaskId })) {
          resolveReady({
            taskId: createdTaskId,
            status: "cancelled",
            placedLayerIds: [],
            effectiveMode: "whole",
            totalCalls: 0,
          });
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        console.error(
          "[Outpaint]",
          sanitizeLogValue({
            modelId: input?.modelId,
            taskId: createdTaskId,
            error,
          }),
        );
        if (createdTaskId) {
          useTaskStore.getState().failTask(createdTaskId, msg);
        }
        emitToast(`${t("error_generate_failed")}: ${msg}`, "error");
        resolveReady({
          taskId: createdTaskId,
          status: "failed",
          placedLayerIds: [],
          effectiveMode: "whole",
          totalCalls: 0,
          errorMessage: msg,
        });
      })
      .finally(() => {
        useOutpaintStore.getState().setBusy(false);
        notifyCanvasStateChanged();
        scheduleSnapshotBroadcast();
      });

    return await readyPromise;
  },
};
