import { getDefaultSdkGenerationBridge } from "../../../../infrastructure/ai-sdk/generation-client";
import {
  assertProviderEnabledForSubmission,
  assertProviderReadyForSubmission,
} from "../../../../infrastructure/ai-sdk/provider-policy";
import { captureDocumentComposite } from "../../../../photoshop/queries/document-composite";
import type { DocumentTargetSnapshot } from "../../../../photoshop/queries/document-identity";
import { importLayerStack } from "../../../../photoshop/commands/layer-stack";
import type {
  DocumentSnapshot,
  LayerStack,
} from "../../../../core/types/layer-stack";
import {
  LAYER_DECOMPOSITION_MODELS,
  resolveLayerStackFromResult,
} from "../models";
import type { GenerationCheckpoint } from "../../../../core/types/generation-checkpoint";

export interface DecompositionResult {
  stack: LayerStack;
  source: Omit<DocumentSnapshot, "image">;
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
  const model = LAYER_DECOMPOSITION_MODELS.find(
    (item) => item.id === options.modelId,
  );
  if (!model) throw new Error("该模型不支持图层分离");
  if (!model.sizes.includes(options.size) || options.prompt.length > 5000)
    throw new Error("图层分离参数无效");
  await assertProviderReadyForSubmission(model.providerId, {
    providerLabel: model.providerName,
    missingKeyMessage: `请先在设置中填写 ${model.providerName} API Key`,
  });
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
  const stack = resolveLayerStackFromResult(model.id, result);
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
  return importLayerStack(
    result.stack,
    result.source,
    isCancelled,
    groupName ? { groupName } : undefined,
  );
}
