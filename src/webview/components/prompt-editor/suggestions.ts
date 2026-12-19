import type {
  PromptLayerSuggestionItem,
  PromptReferenceItem,
  PromptSuggestionEntry,
} from "./types";

const DEFAULT_MAX_LAYERS = 12;

/**
 * Build `@` mention suggestions combining active reference slots and unadded
 * Photoshop layers. Layers already imported into `references` (matched by
 * `sourceLayerId`) are excluded from the Photoshop layer section so each image
 * appears once and reuses its assigned `@图N` slot.
 */
export function buildMentionSuggestions({
  query,
  references,
  layers,
  canImportLayers,
  maxLayerEntries = DEFAULT_MAX_LAYERS,
}: {
  query: string;
  references: readonly PromptReferenceItem[];
  layers: readonly PromptLayerSuggestionItem[];
  canImportLayers: boolean;
  maxLayerEntries?: number;
}): PromptSuggestionEntry[] {
  const q = query.trim().toLowerCase();

  const refEntries: PromptSuggestionEntry[] = references
    .filter((item) => {
      if (!q) return true;
      return (
        item.label.toLowerCase().includes(q) ||
        (item.meta?.toLowerCase().includes(q) ?? false)
      );
    })
    .map((item) => ({ kind: "reference", item }));

  if (!canImportLayers) {
    return refEntries;
  }

  const importedLayerIds = new Set<number>();
  const importedArtboardIds = new Set<number>();
  for (const item of references) {
    if (typeof item.sourceLayerId === "number") {
      importedLayerIds.add(item.sourceLayerId);
    }
    if (typeof item.sourceArtboardId === "number") {
      importedArtboardIds.add(item.sourceArtboardId);
    }
  }

  // Always show all Artboards in their own pinned section (other artboards first,
  // active artboard last since @图1 is usually already the active artboard).
  const artboardEntries: PromptSuggestionEntry[] = layers
    .filter((layer) => {
      if (!layer.isArtboard) return false;
      if (importedArtboardIds.has(layer.layerId)) return false;
      return !q || layer.name.toLowerCase().includes(q);
    })
    .sort((a, b) => Number(Boolean(a.isActiveArtboard)) - Number(Boolean(b.isActiveArtboard)))
    .map((layer) => ({ kind: "artboard", layer }));

  const layerEntries: PromptSuggestionEntry[] = layers
    .filter((layer) => {
      if (layer.isArtboard) return false;
      if (importedLayerIds.has(layer.layerId)) return false;
      if (!q) return true;
      return (
        layer.name.toLowerCase().includes(q) ||
        (layer.artboardName?.toLowerCase().includes(q) ?? false)
      );
    })
    .slice(0, maxLayerEntries)
    .map((layer) => ({ kind: "layer", layer }));

  return [...refEntries, ...artboardEntries, ...layerEntries];
}
