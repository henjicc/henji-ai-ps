import { getApiKey } from "../../../../infrastructure/storage";
import { getDefaultSdkGenerationBridge } from "../../../../infrastructure/ai-sdk/generation-client";
import { captureDocumentComposite } from "../../../../photoshop/queries/document-composite";
import { importLayerStack } from "../../../../photoshop/commands/layer-stack";
import type {
  DocumentSnapshot,
  LayerStack,
} from "../../../../core/types/layer-stack";

export interface DecompositionResult {
  stack: LayerStack;
  source: Omit<DocumentSnapshot, "image">;
}

export async function runLayerDecomposition(options: {
  size: string;
  prompt: string;
  isCancelled: () => boolean;
  onStage: (stage: "capture" | "generate") => void;
}): Promise<DecompositionResult> {
  if (
    !["auto", "1K", "1.5K", "2K"].includes(options.size) ||
    options.prompt.length > 5000
  )
    throw new Error("图层分离参数无效");
  if (!(await getApiKey("kie")))
    throw new Error("请先在设置中填写 KIE API Key");
  const check = () => {
    if (options.isCancelled()) throw new Error("Cancelled");
  };
  check();
  options.onStage("capture");
  const snapshot = await captureDocumentComposite();
  check();
  options.onStage("generate");
  const result = await getDefaultSdkGenerationBridge().generateDetailed({
    legacyModelId: "kie-seedream-5-0-pro",
    requestId: `layer-decomposition-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    payload: {
      model: "seedream/5-pro-layer-decomposition",
      input: { size: options.size, prompt: options.prompt },
      _imagesToUpload: [snapshot.image],
    },
    isCancelled: options.isCancelled,
  });
  check();
  if (
    !result.structuredOutput ||
    result.structuredOutput.kind !== "layer-stack"
  )
    throw new Error("供应商未返回独立图层数据，无法导入");
  const { documentId, width, height, inputWidth, inputHeight } = snapshot;
  return {
    stack: result.structuredOutput,
    source: { documentId, width, height, inputWidth, inputHeight },
  };
}

export async function placeDecompositionResult(
  result: DecompositionResult,
  isCancelled: () => boolean,
) {
  return importLayerStack(result.stack, result.source, isCancelled);
}
