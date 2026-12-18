export interface ReferenceImageItem {
  id: string;
  url: string;
  name?: string;
  layerId?: number;
}

export interface PromptReferenceItem {
  resourceId: string;
  label: string;
  meta?: string;
  thumbnailSrc?: string;
  /** Original Photoshop layer ID when imported from a document layer. */
  sourceLayerId?: number;
  kind: "canvas" | "image";
}

export interface PromptLayerSuggestionItem {
  layerId: number;
  name: string;
  depth: number;
  thumbnailSrc?: string;
}

export type PromptSuggestionEntry =
  | { kind: "reference"; item: PromptReferenceItem }
  | { kind: "layer"; layer: PromptLayerSuggestionItem };
