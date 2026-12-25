import type {
  PromptAttachCanvasAction,
  PromptLayerSuggestionItem,
  PromptReferenceItem,
} from "./types";

type Listener = () => void;

export class PromptReferenceRegistry {
  private references: readonly PromptReferenceItem[] = [];
  private byId = new Map<string, PromptReferenceItem>();
  private version = 0;
  private listeners = new Set<Listener>();

  mentionsEnabled = true;
  attachCanvasAction?: PromptAttachCanvasAction | null;
  onAttachCanvas?: () => PromptReferenceItem | null;
  canImportLayers = false;
  loadLayersFast?: () => Promise<PromptLayerSuggestionItem[]>;
  loadLayers?: () => Promise<PromptLayerSuggestionItem[]>;
  importLayer?: (
    layer: PromptLayerSuggestionItem,
  ) => Promise<PromptReferenceItem | null>;
  previewReference?: (resourceId: string) => void;

  setReferences(next: readonly PromptReferenceItem[]): void {
    if (
      next.length === this.references.length &&
      next.every((item, i) => {
        const prev = this.references[i];
        return (
          prev.resourceId === item.resourceId &&
          prev.label === item.label &&
          prev.meta === item.meta &&
          prev.thumbnailSrc === item.thumbnailSrc &&
          prev.sourceLayerId === item.sourceLayerId &&
          prev.sourceArtboardId === item.sourceArtboardId &&
          prev.kind === item.kind
        );
      })
    ) {
      return;
    }
    this.references = next;
    this.byId = new Map(next.map((item) => [item.resourceId, item]));
    this.version += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }

  getReferences(): readonly PromptReferenceItem[] {
    return this.references;
  }

  resolve(resourceId: string): PromptReferenceItem | undefined {
    return this.byId.get(resourceId);
  }

  upsertReference(item: PromptReferenceItem): void {
    const existingIdx = this.references.findIndex(
      (r) => r.resourceId === item.resourceId,
    );
    const next =
      existingIdx >= 0
        ? this.references.map((r, i) => (i === existingIdx ? item : r))
        : [...this.references, item];
    this.setReferences(next);
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): number => this.version;
}
