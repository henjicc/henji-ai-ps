import type { GenerationClientResult } from "@henjicc/ai-sdk/generation/core";

export type LayerStack = NonNullable<
  GenerationClientResult["structuredOutput"]
>;
export type StackLayer = LayerStack["outputs"][number];

export interface DocumentSnapshot {
  documentId: number;
  width: number;
  height: number;
  inputWidth: number;
  inputHeight: number;
  image: string;
}
