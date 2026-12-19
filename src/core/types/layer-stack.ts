import type { GenerationClientResult } from "@henjicc/ai-sdk/generation/core";

export type LayerStack = Extract<
  NonNullable<GenerationClientResult["structuredOutput"]>,
  { kind: "layer-stack" }
>;
export type StackLayer = LayerStack["outputs"][number];

export interface DocumentSnapshot {
  documentId: number;
  width: number;
  height: number;
  inputWidth: number;
  inputHeight: number;
  image: string;
  scopeBounds?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  artboardId?: number;
}
