import type { DocumentSnapshot, LayerStack } from "./layer-stack";
import type { ComfyToolTaskResult } from "./comfyui";

export type ToolTaskResult =
  | {
      kind: "upscale";
      source: {
        documentId: number;
        name: string;
        width: number;
        height: number;
        bounds?: {
          left: number;
          top: number;
          right: number;
          bottom: number;
          width: number;
          height: number;
        };
        artboardName?: string;
      };
      name: string;
      destination: "new-document" | "fit-original" | "new-artboard";
    }
  | {
      kind: "layer-decomposition";
      source: Omit<DocumentSnapshot, "image">;
      stack?: LayerStack;
    }
  | ComfyToolTaskResult;
