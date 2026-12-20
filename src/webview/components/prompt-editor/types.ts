export interface ReferenceImageItem {
  id: string;
  url: string;
  name?: string;
  layerId?: number;
  artboardId?: number;
  artboardDocumentId?: number;
}

export interface PromptReferenceItem {
  resourceId: string;
  label: string;
  meta?: string;
  thumbnailSrc?: string;
  /** Original Photoshop layer ID when imported from a document layer. */
  sourceLayerId?: number;
  /** Original Photoshop artboard ID when imported from a cross-artboard reference. */
  sourceArtboardId?: number;
  kind: "canvas" | "image";
}

export interface PromptLayerSuggestionItem {
  layerId: number;
  name: string;
  depth: number;
  thumbnailSrc?: string;
  isArtboard?: boolean;
  isActiveArtboard?: boolean;
  artboardName?: string;
  artboardWidth?: number;
  artboardHeight?: number;
}

export interface PromptAttachCanvasAction {
  label: string;
  meta?: string;
  thumbnailSrc?: string;
}

export type PromptSuggestionEntry =
  | { kind: "attach-canvas"; action: PromptAttachCanvasAction }
  | { kind: "reference"; item: PromptReferenceItem }
  | { kind: "artboard"; layer: PromptLayerSuggestionItem }
  | { kind: "layer"; layer: PromptLayerSuggestionItem };
