import { getDefaultSdkGenerationBridge } from "../../../../infrastructure/ai-sdk/generation-client";
import {
  assertProviderEnabledForSubmission,
  assertProviderReadyForSubmission,
} from "../../../../infrastructure/ai-sdk/provider-policy";
import {
  encodedMediaFromDataUrl,
  executeComfyToolWorkflow,
  getComfyAllowedHttpOrigins,
  isComfyModelId,
} from "../../../../infrastructure/comfyui";
import { getComfyUiConfig } from "../../../../infrastructure/storage";
import { t } from "../../../../i18n";
import { captureDocumentComposite } from "../../../../photoshop/queries/document-composite";
import type { DocumentTargetSnapshot } from "../../../../photoshop/queries/document-identity";
import { importLayerStack } from "../../../../photoshop/commands/layer-stack";
import type {
  DocumentSnapshot,
  LayerStack,
} from "../../../../core/types/layer-stack";
import {
  findLayerDecompositionModelById,
  resolveLayerStackFromResult,
} from "../models";
import type { GenerationCheckpoint } from "../../../../core/types/generation-checkpoint";

export interface DecompositionResult {
  stack: LayerStack;
  source: Omit<DocumentSnapshot, "image">;
}

function resolveComfyLayerTargetSize(
  sizeLabel: string,
  inputWidth: number,
  inputHeight: number,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(inputWidth));
  const safeH = Math.max(1, Math.round(inputHeight));
  const norm = sizeLabel.trim().toUpperCase();
  const tierMaxEdge: Record<string, number> = {
    "0.5K": 512,
    "1K": 1024,
    "1.5K": 1536,
    "2K": 2048,
    "3K": 3072,
    "4K": 4096,
  };
  const maxEdge = tierMaxEdge[norm];
  if (!maxEdge) {
    return { width: safeW, height: safeH };
  }
  const longest = Math.max(safeW, safeH);
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

export async function runLayerDecomposition(options: {
  requestId?: string;
  targetDocument?: DocumentTargetSnapshot;
  onPending?: (checkpoint: GenerationCheckpoint) => Promise<void>;
  onCaptured?: (source: DecompositionResult["source"]) => void;
  modelId: string;
  size: string;
  prompt: string;
  isCancelled: () => boolean;
  onStage: (stage: "capture" | "generate") => void;
}): Promise<DecompositionResult> {
  const model = findLayerDecompositionModelById(options.modelId);
  if (!model) throw new Error("该模型不支持图层分离");
  if (!model.sizes.includes(options.size) || options.prompt.length > 5000)
    throw new Error("图层分离参数无效");
  const isComfy = isComfyModelId(model.id);
  if (isComfy) {
    const cfg = getComfyUiConfig();
    if (!cfg.enabled || !cfg.baseUrl.trim()) {
      throw new Error(t("comfy_error_disabled"));
    }
  } else {
    await assertProviderReadyForSubmission(model.providerId, {
      providerLabel: model.providerName,
      missingKeyMessage: `请先在设置中填写 ${model.providerName} API Key`,
    });
  }
  const check = () => {
    if (options.isCancelled()) throw new Error("Cancelled");
  };
  check();
  options.onStage("capture");
  const snapshot = await captureDocumentComposite(
    options.targetDocument,
    options.isCancelled,
  );
  options.onCaptured?.({
    documentId: snapshot.documentId,
    width: snapshot.width,
    height: snapshot.height,
    inputWidth: snapshot.inputWidth,
    inputHeight: snapshot.inputHeight,
    ...(snapshot.scopeBounds ? { scopeBounds: snapshot.scopeBounds } : {}),
    ...(snapshot.artboardId != null ? { artboardId: snapshot.artboardId } : {}),
  });
  check();

  let stack: LayerStack | null = null;
  if (isComfy) {
    const cfg = getComfyUiConfig();
    if (!cfg.enabled || !cfg.baseUrl.trim()) {
      throw new Error(t("comfy_error_disabled"));
    }
    options.onStage("generate");
    const targetDims = resolveComfyLayerTargetSize(
      options.size,
      snapshot.inputWidth,
      snapshot.inputHeight,
    );
    const executed = await executeComfyToolWorkflow({
      modelId: model.id,
      requestId:
        options.requestId ??
        `layer-decomposition-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      sourceMedia: encodedMediaFromDataUrl(snapshot.image),
      prompt: options.prompt,
      width: targetDims.width,
      height: targetDims.height,
      taskMode: "edit",
      isCancelled: options.isCancelled,
      onPending: options.onPending,
    });
    check();
    const rawItems =
      executed.outputs.length > 0
        ? executed.outputs
            .map((out) => ({
              url: (executed.resultUrls[out.resultIndex] ?? "").trim(),
              layerName: out.layerName,
              width: out.width,
              height: out.height,
            }))
            .filter((item) => item.url.length > 0)
        : executed.resultUrls
            .map((url) => ({
              url: url.trim(),
              layerName: undefined as string | undefined,
              width: undefined as number | undefined,
              height: undefined as number | undefined,
            }))
            .filter((item) => item.url.length > 0);
    if (rawItems.length > 0) {
      const outputs: LayerStack["outputs"] = rawItems.map((item, index) => ({
        version: 1,
        sourceOutputIndex: index,
        zIndex: index,
        role: index === 0 ? "base" : "content",
        name:
          item.layerName?.trim() || (index === 0 ? "底图" : `图层 ${index}`),
        url: item.url,
        width:
          typeof item.width === "number" && item.width > 0 ? item.width : 0,
        height:
          typeof item.height === "number" && item.height > 0 ? item.height : 0,
        format: "png",
        ...(index > 0
          ? { boundingBox: { normalized: [0, 0, 1000, 1000] as [number, number, number, number] } }
          : {}),
      }));
      stack = {
        version: 1,
        kind: "layer-stack",
        primary: outputs[0],
        outputs,
        metadata: {
          colorSpace: "srgb",
          alphaMode: "straight",
          compositeOperation: "source-over",
          order: "bottom-to-top",
        },
      };
    }
  } else {
    assertProviderEnabledForSubmission(model.providerId, {
      providerLabel: model.providerName,
    });
    options.onStage("generate");
    const result = await getDefaultSdkGenerationBridge().generateDetailed({
      legacyModelId: model.id,
      requestId:
        options.requestId ??
        `layer-decomposition-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      onPending: options.onPending,
      payload: {
        _layerDecomposition: true,
        size: options.size,
        prompt: options.prompt,
        _imagesToUpload: [snapshot.image],
      },
      isCancelled: options.isCancelled,
    });
    check();
    stack = resolveLayerStackFromResult(model.id, result);
  }
  if (!stack) {
    throw new Error("供应商未返回独立图层数据，无法导入");
  }
  const {
    documentId,
    width,
    height,
    inputWidth,
    inputHeight,
    scopeBounds,
    artboardId,
  } = snapshot;
  return {
    stack,
    source: {
      documentId,
      width,
      height,
      inputWidth,
      inputHeight,
      ...(scopeBounds ? { scopeBounds } : {}),
      ...(artboardId != null ? { artboardId } : {}),
    },
  };
}

export async function placeDecompositionResult(
  result: DecompositionResult,
  isCancelled: () => boolean,
  groupName?: string,
) {
  return importLayerStack(result.stack, result.source, isCancelled, {
    ...(groupName ? { groupName } : {}),
    allowedHttpOrigins: getComfyAllowedHttpOrigins(),
  });
}
