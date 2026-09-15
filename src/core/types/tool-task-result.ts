import type { DocumentSnapshot, LayerStack } from "./layer-stack";

export type ToolTaskResult =
  | {
      kind: "upscale";
      source: {
        documentId: number;
        name: string;
        width: number;
        height: number;
      };
      name: string;
      destination: "new-document" | "fit-original";
    }
  | {
      kind: "layer-decomposition";
      source: Omit<DocumentSnapshot, "image">;
      stack?: LayerStack;
    };
