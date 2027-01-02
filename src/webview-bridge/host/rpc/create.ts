/* eslint-disable @typescript-eslint/no-explicit-any */

import { NO_DOCUMENT_ID } from "../../../core/types/artboard";
import { isSvgBytes, isSvgUrlHint } from "../../../core/media/svg-sanitize";
import {
  getEffectiveModelSettings,
  validateReferenceImageCount,
} from "../../../core/models/model-channel";
import { ModelManager } from "../../../core/models/model-manager";
import {
  clampBatchCount,
  psCaptureMutex,
} from "../../../core/use-cases/run-generation";
import {
  type CreateControls,
  resolveEffectiveEditMode,
  runCreateGeneration,
} from "../../../features/create/use-cases/run-create-generation";
import { runGenerationTask } from "../../../features/task-center/run-generation-task";
import { t } from "../../../i18n";
import { sanitizeLogValue } from "../../../infrastructure/ai-sdk/logger";
import {
  assertExtensionModelEnabled,
  isExtensionModelId,
} from "../../../infrastructure/extensions/runtime";
import { getMaskMode } from "../../../infrastructure/storage";
import type { MaskMode } from "../../../photoshop/commands/layer";
import { app, formats, fs } from "../../../photoshop/host";
import { queryArtboardContext } from "../../../photoshop/queries/artboards";
import { quickExportLayersToPngBase64 } from "../../../photoshop/queries/layer_export";
import { captureArtboardAsDataUrl } from "../../../photoshop/queries/thumbnails";
import { arrayBufferToBase64 } from "../../../shared/utils";
import { optimizeReferenceBytesToDataUrl } from "../../../shared/utils/reference-image-resize";
import {
  type StoredTaskReferenceImage,
  TAB_CREATE,
  getCurrentDocumentContext,
  useTaskStore,
} from "../../../store/task-store";
import type {
  CreateRunRpcArgs,
  CreateRunRpcResult,
  CrossArtboardRefSlot,
  TaskReferenceImageMeta,
} from "../../protocol";
import { emitToast } from "../connection";
import { notifyCanvasStateChanged } from "../snapshot";
import { resolveModelSupportsBatchCount } from "./models";
import type { RpcHandlers } from "./types";

const MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  bmp: "image/bmp",
  tiff: "image/tiff",
  tif: "image/tiff",
  gif: "image/gif",
};

function buildStoredTaskReferenceImages(
  urls: readonly string[],
  metaList?: readonly TaskReferenceImageMeta[],
  artboardRefs?: readonly CrossArtboardRefSlot[],
): StoredTaskReferenceImage[] {
  return urls.map((url, idx) => {
    const meta = metaList?.[idx];
    const artboardSlot = artboardRefs?.find((slot) => slot.index === idx);
    const artboardId = meta?.artboardId ?? artboardSlot?.artboardId;
    const artboardDocumentId =
      meta?.artboardDocumentId ?? artboardSlot?.artboardDocumentId;
    return {
      url,
      ...(meta?.name ? { name: meta.name } : {}),
      ...(meta?.layerId != null ? { layerId: meta.layerId } : {}),
      ...(artboardId != null ? { artboardId } : {}),
      ...(artboardDocumentId != null ? { artboardDocumentId } : {}),
    };
  });
}

export const createRpcHandlers: RpcHandlers = {
  "create.run": async (args) => {
    const input = args as unknown as CreateRunRpcArgs;
    const model = ModelManager.getModel(input.modelId);
    if (!model) {
      if (isExtensionModelId(input.modelId)) {
        assertExtensionModelEnabled(input.modelId, { kind: "image" });
        throw new Error(`扩展模型「${input.modelId}」不可用或不支持当前工具`);
      }
      return null;
    }
    const effectiveIsEditMode = resolveEffectiveEditMode(
      model,
      Boolean(input.attachCanvas),
    );
    const rawRefImages = Array.isArray(input.referenceImages)
      ? input.referenceImages
      : [];
    const hasImageInputs = effectiveIsEditMode || rawRefImages.length > 0;
    const settings = getEffectiveModelSettings(
      model,
      input.controls.channel,
      effectiveIsEditMode,
      hasImageInputs,
    );
    if (settings.refImagesEnabled) {
      if (rawRefImages.some((url) => isSvgUrlHint(url))) {
        emitToast(t("toast_svg_ref_not_supported"), "error", "ai-gen-panel");
        return null;
      }
      const refCheck = validateReferenceImageCount(
        model,
        rawRefImages.length,
        effectiveIsEditMode,
        input.controls.channel,
      );
      if (!refCheck.valid) {
        emitToast(
          t("error_too_many_ref_images", {
            count: refCheck.count,
            max: refCheck.maxAllowed,
          }),
          "error",
          "ai-gen-panel",
        );
        return null;
      }
    }
    const effectiveOutputDestination = effectiveIsEditMode
      ? "current"
      : input.outputDestination;
    const pinnedDoc =
      getCurrentDocumentContext() ??
      (effectiveOutputDestination === "new-document" && !effectiveIsEditMode
        ? {
            documentId: NO_DOCUMENT_ID,
            documentName: t("dest_new_document"),
          }
        : null);
    const refreshedRefs = [...rawRefImages];
    const artboardCtx = await psCaptureMutex.runExclusive(async () => {
      if (
        settings.refImagesEnabled &&
        Array.isArray(input.artboardRefs) &&
        input.artboardRefs.length > 0
      ) {
        const docId = pinnedDoc?.documentId ?? app.activeDocument?.id;
        for (const slot of input.artboardRefs) {
          if (
            typeof slot?.index === "number" &&
            slot.index >= 0 &&
            slot.index < refreshedRefs.length &&
            Number.isFinite(slot.artboardId) &&
            (slot.artboardDocumentId == null ||
              slot.artboardDocumentId === docId)
          ) {
            const fresh = await captureArtboardAsDataUrl(
              slot.artboardId,
              2048,
              docId,
            ).catch(() => null);
            if (fresh?.url) {
              refreshedRefs[slot.index] = fresh.url;
            }
          }
        }
      }
      return queryArtboardContext(pinnedDoc?.documentId).catch(() => null);
    });
    const storedRefs = settings.refImagesEnabled
      ? buildStoredTaskReferenceImages(
          refreshedRefs,
          input.referenceImageMeta,
          input.artboardRefs,
        )
      : [];
    const resolvedMaskMode: MaskMode = !effectiveIsEditMode
      ? "none"
      : input.maskMode &&
          (["auto", "selection", "hidden", "none"] as const).includes(
            input.maskMode,
          )
        ? input.maskMode
        : getMaskMode();
    const resolvedFeather =
      effectiveIsEditMode && Number.isFinite(input.feather)
        ? Math.max(0, Number(input.feather))
        : 0;
    const resolvedControls: CreateControls = {
      ...input.controls,
      ...(settings.channel ? { channel: settings.channel.id } : {}),
    };
    const targetCount = resolveModelSupportsBatchCount(model)
      ? clampBatchCount(input.count)
      : 1;

    let createdTaskId: string | null = null;
    let readySettled = false;
    let resolveReady!: (value: CreateRunRpcResult | null) => void;
    const readyPromise = new Promise<CreateRunRpcResult | null>((resolve) => {
      resolveReady = (value) => {
        if (readySettled) return;
        readySettled = true;
        resolve(value);
      };
    });

    const effectiveOutputAspectRatio =
      settings.capabilities.aspect_ratio === false
        ? undefined
        : input.outputAspectRatio;

    const detachedTask = runGenerationTask({
      tabType: TAB_CREATE,
      attachCanvas: effectiveIsEditMode,
      modelId: model.id,
      prompt: input.prompt,
      generationOptions: { ...resolvedControls },
      feather: resolvedFeather,
      maskMode: resolvedMaskMode,
      targetCount,
      outputDestination: effectiveOutputDestination,
      outputAspectRatio: effectiveOutputAspectRatio,
      sourceArtboardId: artboardCtx?.activeArtboard?.id ?? null,
      includeFullCanvasRef: effectiveIsEditMode
        ? Boolean(input.includeFullCanvasRef)
        : false,
      followSelection: effectiveIsEditMode
        ? false
        : Boolean(input.followSelection),
      referenceImages: storedRefs,
      documentContext: pinnedDoc ?? undefined,
      registrationQuality: effectiveIsEditMode ? "precise" : undefined,
      onTaskCreated: (taskId) => {
        createdTaskId = taskId;
      },
      onCaptureComplete: () => {
        if (createdTaskId) {
          resolveReady({ taskId: createdTaskId });
        }
      },
      execute: (context) => {
        const onPrepared = Object.assign(
          (
            bounds: Parameters<typeof context.onPrepared>[0],
            reference: Parameters<typeof context.onPrepared>[1],
            eraseMask?: Parameters<typeof context.onPrepared>[2],
          ) => {
            context.onPrepared(bounds, reference, eraseMask);
            notifyCanvasStateChanged();
          },
          { onSelectionSnapshot: context.onSelectionSnapshot },
        );
        return runCreateGeneration({
          model,
          prompt: input.prompt,
          attachCanvas: effectiveIsEditMode,
          referenceImages: settings.refImagesEnabled ? refreshedRefs : [],
          controls: resolvedControls,
          count: targetCount,
          captureMutex: psCaptureMutex,
          feather: resolvedFeather,
          includeFullCanvasRef: effectiveIsEditMode
            ? Boolean(input.includeFullCanvasRef)
            : false,
          followSelection: effectiveIsEditMode
            ? false
            : Boolean(input.followSelection),
          outputDestination: input.outputDestination,
          outputAspectRatio: effectiveOutputAspectRatio,
          requestId: context.taskId,
          onPrepared,
          onSelectionSnapshot: context.onSelectionSnapshot,
          onPending: context.onPending,
          onToolResult: context.onToolResult,
          onCaptureComplete: context.onCaptureComplete,
          onSubtaskResult: context.onSubtaskResult,
          onSubtaskError: context.onSubtaskError,
          targetDocumentId: context.targetDocument.documentId,
          targetDocumentSize:
            context.targetDocument.width !== undefined &&
            context.targetDocument.height !== undefined
              ? {
                  width: context.targetDocument.width,
                  height: context.targetDocument.height,
                }
              : undefined,
          registrationQuality: effectiveIsEditMode ? "precise" : undefined,
          isCancelled: context.isCancelled,
        });
      },
      onNoDocument: async () => {
        emitToast(t("error_no_doc"), "error", "ai-gen-panel");
      },
      onGenerationError: async (msg) => {
        emitToast(`${t("error_generate_failed")}: ${msg}`, "error");
      },
      onPlacementError: async (msg) => {
        emitToast(`${t("error_place_failed")}: ${msg}`, "error");
      },
    });

    void detachedTask
      .then((outcome) => {
        resolveReady(outcome.taskId ? { taskId: outcome.taskId } : null);
      })
      .catch((error) => {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(
          "[Create]",
          sanitizeLogValue({ modelId: model.id, taskId: createdTaskId, error }),
        );
        if (createdTaskId) {
          useTaskStore.getState().failTask(createdTaskId, msg);
        }
        emitToast(`${t("error_generate_failed")}: ${msg}`, "error");
        resolveReady(createdTaskId ? { taskId: createdTaskId } : null);
      })
      .finally(() => {
        notifyCanvasStateChanged();
      });

    return await readyPromise;
  },
  "refImages.pickFiles": async (args) => {
    const remaining = Math.max(0, Number(args?.remaining ?? 0));
    if (remaining <= 0) return [];
    const picked = await fs.getFileForOpening({ allowMultiple: true });
    if (!picked) return [];
    const arr = Array.isArray(picked) ? picked : [picked];
    const results: string[] = [];
    let rejectedSvg = false;
    for (const file of arr) {
      if (results.length >= remaining) break;
      try {
        const ext = (file as any).name.split(".").pop()?.toLowerCase() || "png";
        if (ext === "svg") {
          rejectedSvg = true;
          continue;
        }
        const data: any = await (file as any).read({
          format: formats.binary,
        });
        const raw = data.binary_data || data;
        const bytes =
          raw instanceof Uint8Array
            ? raw
            : raw instanceof ArrayBuffer
              ? new Uint8Array(raw)
              : null;
        if (bytes && isSvgBytes(bytes)) {
          rejectedSvg = true;
          continue;
        }
        const mime = MIME_TYPES[ext] || "image/png";
        const optimized = bytes
          ? await optimizeReferenceBytesToDataUrl(bytes, mime)
          : null;
        if (optimized) {
          results.push(optimized);
        } else {
          const base64 = arrayBufferToBase64(raw);
          results.push(`data:${mime};base64,${base64}`);
        }
      } catch (e) {
        console.error(`[RefImage] read failed: ${(file as any).name}`, e);
      }
    }
    if (rejectedSvg) {
      emitToast(t("toast_svg_ref_not_supported"), "error", "ai-gen-panel");
    }
    return results;
  },
  "refImages.exportArtboardById": async (args) => {
    const artboardId = Number(args?.artboardId);
    const sourceDoc = app.activeDocument;
    if (!sourceDoc || !Number.isFinite(artboardId)) {
      emitToast(t("error_no_doc"), "error", "ai-gen-panel");
      return null;
    }
    try {
      const captured = await captureArtboardAsDataUrl(
        artboardId,
        2048,
        sourceDoc.id,
      );
      if (!captured?.url) {
        emitToast(t("error_export_layer_failed"), "error", "ai-gen-panel");
        return null;
      }
      return captured;
    } catch (e) {
      console.error("[RefImage] exportArtboardById failed:", e);
      emitToast(t("error_export_layer_failed"), "error", "ai-gen-panel");
      return null;
    }
  },
  "refImages.exportLayerById": async (args) => {
    const layerId = Number(args?.layerId);
    const sourceDoc = app.activeDocument;
    if (!sourceDoc || !Number.isFinite(layerId)) {
      emitToast(t("error_no_doc"), "error", "ai-gen-panel");
      return null;
    }
    const targetDoc = {
      documentId: sourceDoc.id,
      width: sourceDoc.width,
      height: sourceDoc.height,
    };
    try {
      const exported = await quickExportLayersToPngBase64([layerId], targetDoc, {
        maxEdge: 2048,
      });
      const first = exported.find((b64): b64 is string => Boolean(b64));
      if (!first) {
        emitToast(t("error_export_layer_failed"), "error", "ai-gen-panel");
        return null;
      }
      return { url: first, layerId };
    } catch (e) {
      console.error("[RefImage] exportLayerById failed:", e);
      emitToast(t("error_export_layer_failed"), "error", "ai-gen-panel");
      return null;
    }
  },
};
