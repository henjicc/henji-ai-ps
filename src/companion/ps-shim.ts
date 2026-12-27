import {
  base64ToUint8Array,
  uint8ArrayToBase64,
} from "../infrastructure/comfyui/png-encoder";
import type {
  DesktopCapturePixelsResponse,
  DesktopDocumentState,
  DesktopExportArtboardDataUrlRequest,
  DesktopExportDataUrlResponse,
  DesktopExportLayerDataUrlRequest,
  DesktopLayerState,
  DesktopLayerThumbnailsRequest,
  DesktopLayerThumbnailsResponse,
  DesktopPSFullState,
  DesktopPlaceCompoundRequest,
  DesktopPlaceLayerStackRequest,
  DesktopPlaceLayerStackResult,
  MyGoBridge,
} from "./types";

interface DesktopImageData {
  width: number;
  height: number;
  components: number;
  colorSpace: string;
  data: Uint8Array;
  getData: () => Promise<Uint8Array>;
  dispose: () => Promise<void>;
}

interface BatchPlayReply {
  results: Record<string, unknown>[];
  state?: DesktopPSFullState | null;
}

interface DomOpReply {
  documentId?: number;
  layerId?: number;
  historyIndex?: number;
  historyId?: number;
  state?: DesktopPSFullState | null;
}

export interface DesktopPlaceCompoundResult {
  layerId: number;
  layerName: string;
  nativeWidth: number;
  nativeHeight: number;
  rect: [number, number, number, number];
  state?: DesktopPSFullState | null;
}

function normalizeDocMode(raw: string): string {
  const upper = (raw || "RGB").toUpperCase();
  if (upper.includes("CMYK")) return "CMYKColor";
  if (upper.includes("GRAY")) return "grayscale";
  if (upper.includes("LAB")) return "labColor";
  if (upper.includes("BITMAP")) return "bitmap";
  if (upper.includes("INDEXED")) return "indexedColor";
  return "RGBColor";
}

function selectsInteractiveCanvasTool(descriptors: unknown[]): boolean {
  return descriptors.some((d) => {
    if (typeof d !== "object" || d === null) return false;
    const obj = d as { _obj?: string; _target?: unknown };
    if (obj._obj !== "select") return false;
    const targets = Array.isArray(obj._target) ? obj._target : [obj._target];
    return targets.some((t) => {
      if (typeof t !== "object" || t === null) return false;
      const ref = (t as { _ref?: string })._ref;
      return ref === "paintbrushTool" || ref === "cropTool";
    });
  });
}

function hasMutatingDescriptor(descriptors: unknown[]): boolean {
  return descriptors.some(
    (d) => typeof d === "object" && d !== null && (d as { _obj?: string })._obj !== "get",
  );
}

export interface DesktopPhotoshopController {
  photoshop: Record<string, unknown>;
  applyFullState: (state: DesktopPSFullState | null | undefined) => void;
  dispatchPsEvent: (
    eventName: string,
    state?: DesktopPSFullState | null,
    descriptor?: Record<string, unknown>,
  ) => void;
  refreshState: () => Promise<void>;
}

class DesktopSolidColor {
  rgb: { red: number; green: number; blue: number };
  constructor(red = 0, green = 0, blue = 0) {
    this.rgb = { red, green, blue };
  }
}

export function createDesktopPhotoshop(
  bridge: MyGoBridge,
  initialState?: DesktopPSFullState | null,
): DesktopPhotoshopController {
  let state: DesktopPSFullState = initialState ?? {
    version: "22.0.0",
    theme: "dark",
    activeDocumentId: null,
    documents: [],
  };
  let cachedDocuments: DesktopDocumentProxy[] & {
    add: (options?: {
      width?: number;
      height?: number;
      resolution?: number;
      name?: string;
      mode?: string;
      fill?: string;
      profile?: string;
    }) => Promise<DesktopDocumentProxy | null>;
  } = [] as unknown as DesktopDocumentProxy[] & {
    add: (options?: {
      width?: number;
      height?: number;
      resolution?: number;
      name?: string;
      mode?: string;
      fill?: string;
      profile?: string;
    }) => Promise<DesktopDocumentProxy | null>;
  };
  let cachedActiveDoc: DesktopDocumentProxy | null = null;
  let modalQueue: Promise<unknown> = Promise.resolve();
  let modalDepth = 0;
  let bridgeOpQueue: Promise<unknown> = Promise.resolve();
  let nextSuspensionId = 1;
  const historyMarks = new Map<
    number,
    { documentId: number; historyIndex: number; historyId?: number }
  >();
  const eventListeners = new Set<{
    events: Set<string>;
    callback: (event: string, descriptor?: unknown) => void;
  }>();

  function enqueueBridgeOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = bridgeOpQueue.then(fn, fn);
    bridgeOpQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function findLayerProxyById(
    layers: DesktopLayerProxy[] | undefined,
    layerId: number,
  ): DesktopLayerProxy | null {
    if (!layers) return null;
    for (const layer of layers) {
      if (layer.id === layerId) return layer;
      if (layer.layers) {
        const nested = findLayerProxyById(layer.layers, layerId);
        if (nested) return nested;
      }
    }
    return null;
  }

  const documentProxyCache = new Map<number, DesktopDocumentProxy>();

  class DesktopLayerProxy {
    readonly id: number;
    itemIndex?: number;
    private _name: string;
    kind: string;
    private _visible: boolean;
    private _opacity: number;
    private _blendMode: string;
    hasUserMask: boolean;
    hasVectorMask: boolean;
    isBackgroundLayer: boolean;
    isArtboard: boolean;
    bounds: DesktopLayerState["bounds"];
    artboardBounds?: DesktopLayerState["artboardBounds"];
    layers?: DesktopLayerProxy[];
    private readonly docId: number;

    constructor(
      docId: number,
      raw: DesktopLayerState,
      cache: Map<number, DesktopLayerProxy>,
    ) {
      this.docId = docId;
      this.id = raw.id;
      this._name = raw.name;
      this.kind = raw.kind;
      this._visible = raw.visible;
      this._opacity = raw.opacity;
      this._blendMode = raw.blendMode || "normal";
      this.hasUserMask = Boolean(raw.hasUserMask);
      this.hasVectorMask = Boolean(raw.hasVectorMask);
      this.isBackgroundLayer = Boolean(raw.isBackgroundLayer);
      this.isArtboard = Boolean(raw.isArtboard);
      this.bounds = raw.bounds;
      this.artboardBounds = raw.artboardBounds;
      cache.set(this.id, this);
      this.syncFromState(raw, cache);
    }

    syncFromState(
      raw: DesktopLayerState,
      cache: Map<number, DesktopLayerProxy>,
    ): void {
      this.itemIndex = raw.itemIndex;
      this._name = raw.name;
      this.kind = raw.kind;
      this._visible = raw.visible;
      this._opacity = raw.opacity;
      this._blendMode = raw.blendMode || "normal";
      this.hasUserMask = Boolean(raw.hasUserMask);
      this.hasVectorMask = Boolean(raw.hasVectorMask);
      this.isBackgroundLayer = Boolean(raw.isBackgroundLayer);
      this.isArtboard = Boolean(raw.isArtboard);
      this.bounds = raw.bounds;
      this.artboardBounds = raw.artboardBounds;
      if (Array.isArray(raw.layers)) {
        this.layers = raw.layers.map((child) => {
          const existing = cache.get(child.id);
          if (existing) {
            existing.syncFromState(child, cache);
            return existing;
          }
          return new DesktopLayerProxy(this.docId, child, cache);
        });
      } else {
        this.layers = undefined;
      }
    }

    get name(): string {
      return this._name;
    }
    set name(value: string) {
      this._name = value;
      void runDomOp({
        op: "layerSetProps",
        documentId: this.docId,
        layerId: this.id,
        name: value,
      }).catch(() => {});
    }

    get visible(): boolean {
      return this._visible;
    }
    set visible(value: boolean) {
      this._visible = Boolean(value);
      void runDomOp({
        op: "layerSetProps",
        documentId: this.docId,
        layerId: this.id,
        visible: this._visible,
      }).catch(() => {});
    }

    get opacity(): number {
      return this._opacity;
    }
    set opacity(value: number) {
      this._opacity = Number(value);
      void runDomOp({
        op: "layerSetProps",
        documentId: this.docId,
        layerId: this.id,
        opacity: this._opacity,
      }).catch(() => {});
    }

    get blendMode(): string {
      return this._blendMode;
    }
    set blendMode(value: string) {
      this._blendMode = String(value || "normal");
      void runDomOp({
        op: "layerSetProps",
        documentId: this.docId,
        layerId: this.id,
        blendMode: this._blendMode,
      }).catch(() => {});
    }

    async move(targetLayer: { id: number }, placement: string): Promise<void> {
      if (!targetLayer || typeof targetLayer.id !== "number") return;
      await runDomOp({
        op: "layerMove",
        documentId: this.docId,
        layerId: this.id,
        targetLayerId: targetLayer.id,
        placement,
      });
    }

    async duplicate(
      targetDocOrLayer?: { id?: number; layers?: unknown },
    ): Promise<DesktopLayerProxy | null> {
      const targetDocId =
        targetDocOrLayer &&
        typeof targetDocOrLayer.id === "number" &&
        cachedDocuments.some((d) => d.id === targetDocOrLayer.id)
          ? targetDocOrLayer.id
          : undefined;
      const res = await runDomOp({
        op: "layerDuplicate",
        documentId: this.docId,
        layerId: this.id,
        ...(targetDocId !== undefined ? { targetDocumentId: targetDocId } : {}),
      });
      const ownerDoc =
        cachedDocuments.find((d) => d.id === (targetDocId ?? this.docId)) ??
        cachedActiveDoc;
      if (typeof res.layerId === "number" && ownerDoc) {
        return (
          findLayerProxyById(ownerDoc.layers, res.layerId) ??
          ownerDoc.activeLayers[0] ??
          null
        );
      }
      return ownerDoc?.activeLayers[0] ?? null;
    }

    async scale(
      pctX: number,
      pctY: number,
      anchor?: string,
    ): Promise<void> {
      await runDomOp({
        op: "layerScale",
        documentId: this.docId,
        layerId: this.id,
        pctX,
        pctY,
        ...(anchor ? { anchor } : {}),
      });
    }

    async translate(dx: number, dy: number): Promise<void> {
      await runDomOp({
        op: "layerTranslate",
        documentId: this.docId,
        layerId: this.id,
        dx,
        dy,
      });
    }

    async delete(): Promise<void> {
      await runDomOp({
        op: "layerDelete",
        documentId: this.docId,
        layerId: this.id,
      });
    }
  }

  class DesktopDocumentProxy {
    readonly id: number;
    title = "";
    name = "";
    width = 0;
    height = 0;
    resolution = 72;
    private _bitsPerChannel = 8;
    mode = "RGBColor";
    colorProfileName = "";
    path = "";
    layers: DesktopLayerProxy[] = [];
    activeLayers: DesktopLayerProxy[] = [];
    historyStates: Array<{ index: number }> = [];
    private _activeHistoryIndex = -1;
    private readonly layerProxyCache = new Map<number, DesktopLayerProxy>();
    readonly saveAs: {
      png: (
        entry: { nativePath?: string } | string,
        options?: unknown,
        asCopy?: boolean,
      ) => Promise<void>;
    };
    readonly selection: {
      bounds: {
        left: number;
        top: number;
        right: number;
        bottom: number;
        width: number;
        height: number;
      } | null;
      load: (source: { id?: number }) => Promise<void>;
      expand: (by: number, effectAtBounds?: boolean) => Promise<void>;
      contract: (by: number, effectAtBounds?: boolean) => Promise<void>;
      smooth: (radius: number, effectAtBounds?: boolean) => Promise<void>;
      selectAll: () => Promise<void>;
      deselect: () => Promise<void>;
    };

    constructor(raw: DesktopDocumentState) {
      this.id = raw.id;
      const docId = raw.id;
      this.saveAs = {
        async png(
          entry: { nativePath?: string } | string,
          _options?: unknown,
          asCopy = true,
        ) {
          const targetPath = typeof entry === "string" ? entry : entry?.nativePath;
          if (!targetPath) throw new Error("Missing file path for saveAs.png");
          await runDomOp({
            op: "saveAsPng",
            documentId: docId,
            path: targetPath,
            asCopy: Boolean(asCopy),
          });
        },
      };
      this.selection = {
        bounds: null,
        async load(source: { id?: number }) {
          if (typeof source?.id === "number") {
            await runDomOp({
              op: "selectionLoadFromLayer",
              documentId: docId,
              layerId: source.id,
            });
          }
        },
        async expand(by: number, effectAtBounds = false) {
          await runDomOp({
            op: "selectionExpand",
            documentId: docId,
            by,
            effectAtBounds,
          });
        },
        async contract(by: number, effectAtBounds = false) {
          await runDomOp({
            op: "selectionContract",
            documentId: docId,
            by,
            effectAtBounds,
          });
        },
        async smooth(radius: number, effectAtBounds = false) {
          await runDomOp({
            op: "selectionSmooth",
            documentId: docId,
            radius,
            effectAtBounds,
          });
        },
        async selectAll() {
          await runDomOp({ op: "selectionSelectAll", documentId: docId });
        },
        async deselect() {
          await runDomOp({ op: "selectionDeselect", documentId: docId });
        },
      };
      this.syncFromState(raw);
    }

    /** Refresh this proxy in place so callers holding a Document reference across
     * `action.batchPlay` / DOM mutations observe live UXP-identical state. */
    syncFromState(raw: DesktopDocumentState): void {
      this.title = raw.title || raw.name;
      this.name = raw.name || raw.title;
      this.width = raw.width;
      this.height = raw.height;
      this.resolution = raw.resolution || 72;
      this._bitsPerChannel = raw.depth || 8;
      this.mode = normalizeDocMode(raw.mode);
      this.colorProfileName = raw.colorProfileName || "";
      this.path = raw.path || "";

      const seenLayerIds = new Set<number>();
      const buildLayerNode = (node: DesktopLayerState): DesktopLayerProxy => {
        seenLayerIds.add(node.id);
        const existing = this.layerProxyCache.get(node.id);
        if (existing) {
          existing.syncFromState(node, this.layerProxyCache);
          if (node.layers) {
            const markSubtree = (children: DesktopLayerState[]) => {
              for (const child of children) {
                seenLayerIds.add(child.id);
                if (child.layers) markSubtree(child.layers);
              }
            };
            markSubtree(node.layers);
          }
          return existing;
        }
        const created = new DesktopLayerProxy(this.id, node, this.layerProxyCache);
        if (node.layers) {
          const markSubtree = (children: DesktopLayerState[]) => {
            for (const child of children) {
              seenLayerIds.add(child.id);
              if (child.layers) markSubtree(child.layers);
            }
          };
          markSubtree(node.layers);
        }
        return created;
      };

      this.layers = (raw.layers ?? []).map(buildLayerNode);
      for (const cachedId of this.layerProxyCache.keys()) {
        if (!seenLayerIds.has(cachedId)) {
          this.layerProxyCache.delete(cachedId);
        }
      }

      const hCount = Math.max(0, Number(raw.historyCount ?? 0));
      this.historyStates = Array.from({ length: hCount }, (_, idx) => ({
        index: idx,
      }));
      this._activeHistoryIndex =
        typeof raw.activeHistoryIndex === "number"
          ? raw.activeHistoryIndex
          : hCount - 1;

      this.activeLayers = (raw.activeLayerIds ?? [])
        .map((id) => this.layerProxyCache.get(id))
        .filter((l): l is DesktopLayerProxy => Boolean(l));

      const sel = raw.selection;
      this.selection.bounds =
        sel && sel.length === 4
          ? {
              left: sel[0],
              top: sel[1],
              right: sel[2],
              bottom: sel[3],
              width: sel[2] - sel[0],
              height: sel[3] - sel[1],
            }
          : null;
    }

    get activeHistoryState(): { index: number } | null {
      return this._activeHistoryIndex >= 0 &&
        this._activeHistoryIndex < this.historyStates.length
        ? this.historyStates[this._activeHistoryIndex]
        : null;
    }
    set activeHistoryState(target: { index?: number } | null) {
      if (target && typeof target.index === "number" && target.index >= 0) {
        this._activeHistoryIndex = target.index;
        void runDomOp({
          op: "historyRollback",
          documentId: this.id,
          historyIndex: target.index,
        }).catch(() => {});
      }
    }

    async createPixelLayer(options?: {
      name?: string;
      opacity?: number;
      blendMode?: string;
    }): Promise<DesktopLayerProxy | null> {
      const res = await runDomOp({
        op: "createPixelLayer",
        documentId: this.id,
        ...(options?.name !== undefined ? { name: options.name } : {}),
        ...(options?.opacity !== undefined ? { opacity: options.opacity } : {}),
        ...(options?.blendMode !== undefined
          ? { blendMode: options.blendMode }
          : {}),
      });
      const freshDoc =
        cachedDocuments.find((d) => d.id === this.id) ?? cachedActiveDoc;
      if (typeof res.layerId === "number" && freshDoc) {
        return (
          findLayerProxyById(freshDoc.layers, res.layerId) ??
          freshDoc.activeLayers[0] ??
          null
        );
      }
      return freshDoc?.activeLayers[0] ?? null;
    }

    async createLayerGroup(options?: {
      name?: string;
    }): Promise<DesktopLayerProxy | null> {
      const res = await runDomOp({
        op: "createLayerGroup",
        documentId: this.id,
        ...(options?.name !== undefined ? { name: options.name } : {}),
      });
      const freshDoc =
        cachedDocuments.find((d) => d.id === this.id) ?? cachedActiveDoc;
      if (typeof res.layerId === "number" && freshDoc) {
        return (
          findLayerProxyById(freshDoc.layers, res.layerId) ??
          freshDoc.activeLayers[0] ??
          null
        );
      }
      return freshDoc?.activeLayers[0] ?? null;
    }

    get bitsPerChannel(): number {
      return this._bitsPerChannel;
    }
    set bitsPerChannel(depth: number) {
      this._bitsPerChannel = depth;
      void runDomOp({
        op: "setBitsPerChannel",
        documentId: this.id,
        depth,
      }).catch(() => {});
    }

    async duplicate(name?: string, merge?: boolean): Promise<DesktopDocumentProxy> {
      const res = await runDomOp({
        op: "duplicateDocument",
        documentId: this.id,
        name,
        merge: Boolean(merge),
      });
      const dup = cachedDocuments.find((d) => d.id === res.documentId);
      if (!dup) throw new Error("Failed to locate duplicated document");
      return dup;
    }

    async crop(bounds: {
      left: number;
      top: number;
      right: number;
      bottom: number;
    }): Promise<void> {
      await runDomOp({
        op: "cropDocument",
        documentId: this.id,
        left: bounds.left,
        top: bounds.top,
        right: bounds.right,
        bottom: bounds.bottom,
      });
    }

    async resizeImage(width: number, height: number): Promise<void> {
      await runDomOp({
        op: "resizeDocument",
        documentId: this.id,
        width,
        height,
      });
    }

    async flatten(): Promise<void> {
      await runDomOp({ op: "flattenDocument", documentId: this.id });
    }

    async changeMode(mode: string): Promise<void> {
      await runDomOp({ op: "changeMode", documentId: this.id, mode });
    }

    async convertProfile(profile: string): Promise<void> {
      await runDomOp({ op: "convertProfile", documentId: this.id, profile });
    }

    async closeWithoutSaving(): Promise<void> {
      await runDomOp({ op: "closeDocument", documentId: this.id });
    }
  }

  type DesktopDocumentsCollection = DesktopDocumentProxy[] & {
    add: (options?: {
      width?: number;
      height?: number;
      resolution?: number;
      name?: string;
      mode?: string;
      fill?: string;
      profile?: string;
    }) => Promise<DesktopDocumentProxy | null>;
  };

  function rebuildDocumentProxies(): void {
    const rawDocs = state.documents ?? [];
    const aliveIds = new Set<number>();
    const arr = rawDocs.map((doc) => {
      aliveIds.add(doc.id);
      const existing = documentProxyCache.get(doc.id);
      if (existing) {
        existing.syncFromState(doc);
        return existing;
      }
      const created = new DesktopDocumentProxy(doc);
      documentProxyCache.set(doc.id, created);
      return created;
    }) as DesktopDocumentsCollection;
    for (const cachedId of documentProxyCache.keys()) {
      if (!aliveIds.has(cachedId)) {
        documentProxyCache.delete(cachedId);
      }
    }
    arr.add = (options) => app.createDocument(options);
    cachedDocuments = arr;
    cachedActiveDoc =
      cachedDocuments.find((d) => d.id === state.activeDocumentId) ??
      cachedDocuments[0] ??
      null;
  }

  function applyFullState(next: DesktopPSFullState | null | undefined): void {
    if (!next) {
      state = {
        version: state.version,
        theme: state.theme,
        activeDocumentId: null,
        documents: [],
      };
    } else {
      state = next;
    }
    rebuildDocumentProxies();
  }

  async function runDomOp(payload: Record<string, unknown>): Promise<DomOpReply> {
    return enqueueBridgeOp(async () => {
      const reply = await bridge.call<DomOpReply>("DesktopHost.PsDomOp", payload);
      if (reply?.state) {
        applyFullState(reply.state);
      }
      return reply ?? {};
    });
  }

  const app = {
    SolidColor: DesktopSolidColor,
    get currentTool(): { id: string } | null {
      return state.currentToolId ? { id: state.currentToolId } : null;
    },
    get foregroundColor(): DesktopSolidColor {
      const c = state.foregroundColor;
      return new DesktopSolidColor(c?.red ?? 0, c?.green ?? 0, c?.blue ?? 0);
    },
    set foregroundColor(color: DesktopSolidColor | { rgb?: { red: number; green: number; blue: number } }) {
      const rgb = color?.rgb ?? { red: 0, green: 0, blue: 0 };
      state.foregroundColor = {
        red: Math.round(rgb.red),
        green: Math.round(rgb.green),
        blue: Math.round(rgb.blue),
      };
      void runDomOp({
        op: "setForegroundColor",
        red: state.foregroundColor.red,
        green: state.foregroundColor.green,
        blue: state.foregroundColor.blue,
      }).catch(() => {});
    },
    get documents(): DesktopDocumentsCollection {
      return cachedDocuments;
    },
    get activeDocument(): DesktopDocumentProxy | null {
      return cachedActiveDoc;
    },
    set activeDocument(doc: DesktopDocumentProxy | null) {
      if (!doc) return;
      const found = cachedDocuments.find((d) => d.id === doc.id);
      if (found) {
        cachedActiveDoc = found;
        state.activeDocumentId = found.id;
      }
      void runDomOp({ op: "activateDocument", documentId: doc.id }).catch(
        (err) => console.warn("[Companion] activateDocument failed:", err),
      );
    },
    async showAlert(message: string): Promise<void> {
      await bridge.call("DesktopHost.ShowAlert", String(message ?? ""));
    },
    async open(entry: { nativePath?: string } | string): Promise<DesktopDocumentProxy | null> {
      const path = typeof entry === "string" ? entry : entry?.nativePath;
      if (!path) throw new Error("Missing file path for app.open");
      const res = await runDomOp({ op: "openDocument", path });
      return cachedDocuments.find((d) => d.id === res.documentId) ?? cachedActiveDoc;
    },
    async createDocument(options?: {
      width?: number;
      height?: number;
      resolution?: number;
      name?: string;
      mode?: string;
      fill?: string;
      profile?: string;
    }): Promise<DesktopDocumentProxy | null> {
      const res = await runDomOp({
        op: "createDocument",
        width: options?.width ?? 1024,
        height: options?.height ?? 1024,
        resolution: options?.resolution ?? 72,
        name: options?.name ?? "Untitled",
        mode: options?.mode ?? "rgb",
        fill: options?.fill ?? "transparent",
        ...(options?.profile ? { profile: options.profile } : {}),
      });
      return cachedDocuments.find((d) => d.id === res.documentId) ?? cachedActiveDoc;
    },
  };

  rebuildDocumentProxies();

  const hostControl = {
    async suspendHistory(options: {
      documentID: number;
      name: string;
    }): Promise<number> {
      const id = nextSuspensionId++;
      try {
        const res = await runDomOp({
          op: "historyMark",
          documentId: options.documentID,
        });
        if (
          (typeof res.historyId === "number" && res.historyId > 0) ||
          (typeof res.historyIndex === "number" && res.historyIndex >= 0)
        ) {
          historyMarks.set(id, {
            documentId: options.documentID,
            historyIndex:
              typeof res.historyIndex === "number" ? res.historyIndex : -1,
            ...(typeof res.historyId === "number" && res.historyId > 0
              ? { historyId: res.historyId }
              : {}),
          });
        }
      } catch {
        // Best-effort history mark.
      }
      return id;
    },
    async resumeHistory(suspensionID: number, commit: boolean): Promise<void> {
      const mark = historyMarks.get(suspensionID);
      historyMarks.delete(suspensionID);
      if (!commit && mark) {
        await runDomOp({
          op: "historyRollback",
          documentId: mark.documentId,
          historyIndex: mark.historyIndex,
          ...(mark.historyId ? { historyId: mark.historyId } : {}),
        });
      }
    },
  };

  const core = {
    async executeAsModal<T>(
      operation: (executionContext: { hostControl: typeof hostControl }) => Promise<T>,
    ): Promise<T> {
      // Match Photoshop UXP's re-entrant modal semantics: nested executeAsModal calls
      // invoked from inside an active modal scope (e.g. executeImagePlacement ->
      // applySmartObjectLocalWarp) run immediately instead of deadlocking behind
      // their own outer promise on modalQueue.
      if (modalDepth > 0) {
        modalDepth += 1;
        try {
          return await operation({ hostControl });
        } finally {
          modalDepth -= 1;
        }
      }
      const run = async (): Promise<T> => {
        modalDepth += 1;
        try {
          return await operation({ hostControl });
        } finally {
          modalDepth -= 1;
        }
      };
      const next = modalQueue.then(run, run);
      modalQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    suppressResizeGripper(): void {
      // No-op in floating desktop window.
    },
  };

  const action = {
    async batchPlay(
      descriptors: Record<string, unknown>[],
    ): Promise<Record<string, unknown>[]> {
      return enqueueBridgeOp(async () => {
        const withState = hasMutatingDescriptor(descriptors);
        const reply = await bridge.call<BatchPlayReply>(
          "DesktopHost.PsBatchPlay",
          descriptors,
          withState,
        );
        if (reply?.state) {
          applyFullState(reply.state);
        }
        if (selectsInteractiveCanvasTool(descriptors)) {
          void bridge.call("DesktopHost.FocusPhotoshop").catch(() => {});
        }
        return Array.isArray(reply?.results) ? reply.results : [];
      });
    },
    addNotificationListener(
      events: string[],
      callback: (event: string, descriptor?: unknown) => void,
    ): void {
      eventListeners.add({ events: new Set(events), callback });
    },
    removeNotificationListener(
      _events: string[],
      callback: (event: string, descriptor?: unknown) => void,
    ): void {
      for (const entry of eventListeners) {
        if (entry.callback === callback) {
          eventListeners.delete(entry);
        }
      }
    },
  };

  const constants = {
    ChangeMode: {
      RGB: "RGB",
      GRAYSCALE: "GRAYSCALE",
      CMYK: "CMYK",
    },
    NewDocumentMode: {
      RGB: "rgb",
      GRAYSCALE: "grayscale",
      CMYK: "cmyk",
    },
    DocumentFill: {
      WHITE: "white",
      TRANSPARENT: "transparent",
      BACKGROUNDCOLOR: "backgroundColor",
    },
    BitsPerChannelType: {
      ONE: 1,
      EIGHT: 8,
      SIXTEEN: 16,
      THIRTYTWO: 32,
    },
    Intent: {
      RELATIVECOLORIMETRIC: "relativeColorimetric",
      PERCEPTUAL: "perceptual",
    },
    ElementPlacement: {
      PLACEBEFORE: "placeBefore",
      PLACEAFTER: "placeAfter",
      PLACEINSIDE: "placeInside",
    },
    LayerKind: {
      PIXEL: "pixel",
      NORMAL: "normal",
      GROUP: "group",
      SMARTOBJECT: "smartObject",
      TEXT: "text",
      VECTOR: "vector",
    },
    AnchorPosition: {
      TOPLEFT: "topLeft",
      TOPCENTER: "topCenter",
      TOPRIGHT: "topRight",
      MIDDLELEFT: "middleLeft",
      MIDDLECENTER: "middleCenter",
      MIDDLERIGHT: "middleRight",
      BOTTOMLEFT: "bottomLeft",
      BOTTOMCENTER: "bottomCenter",
      BOTTOMRIGHT: "bottomRight",
    },
    BlendMode: {
      NORMAL: "normal",
      MULTIPLY: "multiply",
      SCREEN: "screen",
      OVERLAY: "overlay",
      SOFTLIGHT: "softLight",
      HARDLIGHT: "hardLight",
      COLORDODGE: "colorDodge",
      LINEARDODGE: "linearDodge",
      COLORBURN: "colorBurn",
      LINEARBURN: "linearBurn",
      DARKEN: "darken",
      LIGHTEN: "lighten",
      DIFFERENCE: "difference",
      EXCLUSION: "exclusion",
      HUE: "hue",
      SATURATION: "saturation",
      COLOR: "color",
      LUMINOSITY: "luminosity",
      PASSTHROUGH: "passThrough",
    },
  };

  function makeImageData(
    bytes: Uint8Array,
    width: number,
    height: number,
    components: number,
    colorSpace = components === 1 ? "Grayscale" : "RGB",
  ): DesktopImageData {
    let buffer: Uint8Array | null = bytes;
    return {
      width,
      height,
      components,
      colorSpace,
      get data() {
        return buffer ?? new Uint8Array(0);
      },
      async getData() {
        return buffer ?? new Uint8Array(0);
      },
      async dispose() {
        buffer = null;
      },
    };
  }

  async function capturePixelsFast(
    payload: Record<string, unknown>,
  ): Promise<{ resp: DesktopCapturePixelsResponse; bytes: Uint8Array } | null> {
    const nativeCapture = (
      globalThis as {
        __HENJI_NATIVE_PS_CAPTURE__?: (
          reqJson: string,
        ) => Promise<{ metaJson: string; bytes: Uint8Array }>;
      }
    ).__HENJI_NATIVE_PS_CAPTURE__;
    if (typeof nativeCapture === "function") {
      const rawRes = await nativeCapture(JSON.stringify(payload));
      const resp = (
        rawRes.metaJson ? JSON.parse(rawRes.metaJson) : null
      ) as DesktopCapturePixelsResponse | null;
      if (!resp) return null;
      return { resp, bytes: rawRes.bytes };
    }
    const resp = await bridge.call<DesktopCapturePixelsResponse>(
      "DesktopHost.PsCapturePixels",
      payload,
    );
    if (!resp) return null;
    return {
      resp,
      bytes: resp.dataBase64
        ? base64ToUint8Array(resp.dataBase64)
        : new Uint8Array(0),
    };
  }

  const imaging = {
    async getPixels(options: {
      documentID?: number;
      layerID?: number;
      sourceBounds?: { left: number; top: number; right: number; bottom: number };
      targetSize?: { width: number; height: number };
      applyAlpha?: boolean;
      skipFallbackExport?: boolean;
    }) {
      return enqueueBridgeOp(async () => {
        const docId = options?.documentID ?? cachedActiveDoc?.id ?? 0;
        const targetDoc =
          cachedDocuments.find((d) => d.id === docId) ?? cachedActiveDoc;
        const captured = await capturePixelsFast({
          documentId: docId,
          ...(targetDoc && targetDoc.width > 0 && targetDoc.height > 0
            ? {
                documentWidth: targetDoc.width,
                documentHeight: targetDoc.height,
              }
            : {}),
          layerId: options?.layerID ?? 0,
          sourceBounds: options?.sourceBounds
            ? {
                left: Math.floor(options.sourceBounds.left),
                top: Math.floor(options.sourceBounds.top),
                right: Math.ceil(options.sourceBounds.right),
                bottom: Math.ceil(options.sourceBounds.bottom),
              }
            : undefined,
          targetWidth: options?.targetSize?.width ?? 0,
          targetHeight: options?.targetSize?.height ?? 0,
          applyAlpha: options?.applyAlpha !== false,
          ...(options?.skipFallbackExport ? { skipFallbackExport: true } : {}),
        });
        if (!captured || captured.resp.width <= 0 || captured.resp.height <= 0) {
          return {
            imageData: null,
            sourceBounds: captured?.resp?.sourceBounds,
            level: 0,
          };
        }
        return {
          imageData: makeImageData(
            captured.bytes,
            captured.resp.width,
            captured.resp.height,
            captured.resp.components,
          ),
          sourceBounds: captured.resp.sourceBounds,
          level: 0,
        };
      });
    },
    async getSelection(options: {
      documentID?: number;
      sourceBounds?: { left: number; top: number; right: number; bottom: number };
      targetSize?: { width: number; height: number };
    }) {
      return enqueueBridgeOp(async () => {
        const captured = await capturePixelsFast({
          documentId: options?.documentID ?? cachedActiveDoc?.id ?? 0,
          sourceBounds: options?.sourceBounds
            ? {
                left: Math.floor(options.sourceBounds.left),
                top: Math.floor(options.sourceBounds.top),
                right: Math.ceil(options.sourceBounds.right),
                bottom: Math.ceil(options.sourceBounds.bottom),
              }
            : undefined,
          targetWidth: options?.targetSize?.width ?? 0,
          targetHeight: options?.targetSize?.height ?? 0,
          selectionOnly: true,
        });
        if (
          !captured ||
          !captured.resp.hasSelection ||
          captured.resp.width <= 0 ||
          captured.resp.height <= 0
        ) {
          return { imageData: null, sourceBounds: captured?.resp?.sourceBounds };
        }
        return {
          imageData: makeImageData(
            captured.bytes,
            captured.resp.width,
            captured.resp.height,
            1,
            "Grayscale",
          ),
          sourceBounds: captured.resp.sourceBounds,
        };
      });
    },
    async createImageDataFromBuffer(
      buffer: Uint8Array,
      options: {
        width: number;
        height: number;
        components: number;
        colorSpace?: string;
      },
    ): Promise<DesktopImageData> {
      return makeImageData(
        new Uint8Array(buffer),
        options.width,
        options.height,
        options.components,
        options.colorSpace,
      );
    },
    async putSelection(options: {
      documentID?: number;
      imageData: DesktopImageData;
      targetBounds?: { left: number; top: number; width: number; height: number };
      commandName?: string;
    }): Promise<void> {
      const docId = options.documentID ?? cachedActiveDoc?.id ?? 0;
      const doc = cachedDocuments.find((d) => d.id === docId);
      const tb = options.targetBounds ?? {
        left: 0,
        top: 0,
        width: doc?.width ?? options.imageData.width,
        height: doc?.height ?? options.imageData.height,
      };
      const bytes = await options.imageData.getData();
      return enqueueBridgeOp(async () => {
        const nativePutMask = (
          globalThis as {
            __HENJI_NATIVE_PS_PUT_MASK__?: (
              isLayerMask: boolean,
              reqJson: string,
              maskBytes: Uint8Array,
            ) => Promise<string>;
          }
        ).__HENJI_NATIVE_PS_PUT_MASK__;
        const meta = {
          documentId: docId,
          width: options.imageData.width,
          height: options.imageData.height,
          components: options.imageData.components,
          bounds: [tb.left, tb.top, tb.left + tb.width, tb.top + tb.height],
          commandName: options.commandName ?? "恢复选区",
        };
        const reply =
          typeof nativePutMask === "function"
            ? ((JSON.parse(
                (await nativePutMask(false, JSON.stringify(meta), bytes)) ||
                  "{}",
              ) as DomOpReply) ?? {})
            : await bridge.call<DomOpReply>("DesktopHost.PsPutSelection", {
                ...meta,
                maskBase64: uint8ArrayToBase64(bytes),
              });
        if (reply?.state) applyFullState(reply.state);
      });
    },
    async putLayerMask(options: {
      documentID?: number;
      layerID: number;
      imageData: DesktopImageData;
      targetBounds?: { left: number; top: number; width: number; height: number };
      commandName?: string;
    }): Promise<void> {
      const docId = options.documentID ?? cachedActiveDoc?.id ?? 0;
      const doc = cachedDocuments.find((d) => d.id === docId);
      const tb = options.targetBounds ?? {
        left: 0,
        top: 0,
        width: doc?.width ?? options.imageData.width,
        height: doc?.height ?? options.imageData.height,
      };
      const bytes = await options.imageData.getData();
      return enqueueBridgeOp(async () => {
        const nativePutMask = (
          globalThis as {
            __HENJI_NATIVE_PS_PUT_MASK__?: (
              isLayerMask: boolean,
              reqJson: string,
              maskBytes: Uint8Array,
            ) => Promise<string>;
          }
        ).__HENJI_NATIVE_PS_PUT_MASK__;
        const meta = {
          documentId: docId,
          layerId: options.layerID,
          width: options.imageData.width,
          height: options.imageData.height,
          components: options.imageData.components,
          bounds: [tb.left, tb.top, tb.left + tb.width, tb.top + tb.height],
          commandName: options.commandName ?? "更新图层蒙版",
        };
        const reply =
          typeof nativePutMask === "function"
            ? ((JSON.parse(
                (await nativePutMask(true, JSON.stringify(meta), bytes)) ||
                  "{}",
              ) as DomOpReply) ?? {})
            : await bridge.call<DomOpReply>("DesktopHost.PsPutLayerMask", {
                ...meta,
                maskBase64: uint8ArrayToBase64(bytes),
              });
        if (reply?.state) applyFullState(reply.state);
      });
    },
  };

  async function placeCompound(
    req: DesktopPlaceCompoundRequest,
  ): Promise<DesktopPlaceCompoundResult> {
    return enqueueBridgeOp(async () => {
      const nativePlace = (
        globalThis as {
          __HENJI_NATIVE_PS_PLACE__?: (
            reqJson: string,
            imageBytes: Uint8Array | null,
            maskBytes?: Uint8Array | null,
          ) => Promise<string>;
        }
      ).__HENJI_NATIVE_PS_PLACE__;
      let res: DesktopPlaceCompoundResult;
      if (
        typeof nativePlace === "function" &&
        (req.imageBytes || req.maskBytes)
      ) {
        const { imageBytes, maskBytes, ...meta } = req;
        const raw = await nativePlace(
          JSON.stringify(meta),
          imageBytes ?? null,
          maskBytes ?? null,
        );
        res = JSON.parse(raw || "{}") as DesktopPlaceCompoundResult;
      } else {
        const { imageBytes, maskBytes, ...rest } = req;
        const wireReq: DesktopPlaceCompoundRequest = {
          ...rest,
          ...(imageBytes && !rest.imageBase64
            ? { imageBase64: uint8ArrayToBase64(imageBytes) }
            : {}),
          ...(maskBytes && !rest.maskBase64
            ? { maskBase64: uint8ArrayToBase64(maskBytes) }
            : {}),
        };
        res = await bridge.call<DesktopPlaceCompoundResult>(
          "DesktopHost.PsPlaceCompound",
          wireReq,
        );
      }
      if (res?.state) {
        applyFullState(res.state);
      }
      return res;
    });
  }

  async function placeLayerStack(
    req: DesktopPlaceLayerStackRequest,
  ): Promise<DesktopPlaceLayerStackResult> {
    return enqueueBridgeOp(async () => {
      const res = await bridge.call<DesktopPlaceLayerStackResult>(
        "DesktopHost.PsPlaceLayerStack",
        req,
      );
      if (res?.state) {
        applyFullState(res.state);
      }
      return res;
    });
  }

  async function captureLayerThumbnails(
    req: DesktopLayerThumbnailsRequest,
  ): Promise<DesktopLayerThumbnailsResponse> {
    return enqueueBridgeOp(() =>
      bridge.call<DesktopLayerThumbnailsResponse>(
        "DesktopHost.PsCaptureLayerThumbnails",
        req,
      ),
    );
  }

  async function exportLayerDataUrl(
    req: DesktopExportLayerDataUrlRequest,
  ): Promise<DesktopExportDataUrlResponse> {
    return enqueueBridgeOp(() =>
      bridge.call<DesktopExportDataUrlResponse>(
        "DesktopHost.PsExportLayerDataUrl",
        req,
      ),
    );
  }

  async function exportArtboardDataUrl(
    req: DesktopExportArtboardDataUrlRequest,
  ): Promise<DesktopExportDataUrlResponse> {
    return enqueueBridgeOp(() =>
      bridge.call<DesktopExportDataUrlResponse>(
        "DesktopHost.PsExportArtboardDataUrl",
        req,
      ),
    );
  }

  const DOC_SYNC_EVENT_NAMES = new Set([
    "open",
    "close",
    "select",
    "make",
    "newDocument",
  ]);

  function summarizeLayerTree(layers: DesktopLayerState[] | undefined): string {
    if (!layers || layers.length === 0) return "";
    const parts: string[] = [];
    const walk = (nodes: DesktopLayerState[]) => {
      for (const n of nodes) {
        parts.push(`${n.id}:${n.visible ? 1 : 0}:${n.opacity}`);
        if (n.layers && n.layers.length > 0) walk(n.layers);
      }
    };
    walk(layers);
    return parts.join(";");
  }

  function summarizeState(st: DesktopPSFullState): {
    activeDocumentId: number | null;
    docIdsSig: string;
    activeCanvasSig: string;
  } {
    const docs = st.documents ?? [];
    const docIdsSig = docs.map((d) => d.id).join(",");
    const active =
      docs.find((d) => d.id === st.activeDocumentId) ?? docs[0] ?? null;
    const activeDocumentId = active?.id ?? null;
    if (!active) {
      return { activeDocumentId: null, docIdsSig, activeCanvasSig: "" };
    }
    const selSig = Array.isArray(active.selection)
      ? active.selection.join(",")
      : "";
    const activeCanvasSig = [
      active.id,
      `${active.width}x${active.height}`,
      selSig,
      active.historyCount ?? 0,
      active.activeHistoryIndex ?? -1,
      (active.activeLayerIds ?? []).join(","),
      summarizeLayerTree(active.layers),
    ].join("|");
    return { activeDocumentId, docIdsSig, activeCanvasSig };
  }

  return {
    photoshop: {
      app,
      core,
      action,
      constants,
      imaging,
      __henjiPlaceCompound: placeCompound,
      __henjiPlaceLayerStack: placeLayerStack,
      __henjiCaptureLayerThumbnails: captureLayerThumbnails,
      __henjiExportLayerDataUrl: exportLayerDataUrl,
      __henjiExportArtboardDataUrl: exportArtboardDataUrl,
    },
    applyFullState,
    dispatchPsEvent(
      eventName: string,
      nextState?: DesktopPSFullState | null,
      descriptor?: Record<string, unknown>,
    ) {
      const prevSummary = summarizeState(state);
      if (nextState !== undefined) {
        applyFullState(nextState);
      }
      const nextSummary = summarizeState(state);
      const docsChanged =
        prevSummary.activeDocumentId !== nextSummary.activeDocumentId ||
        prevSummary.docIdsSig !== nextSummary.docIdsSig;
      const canvasChanged =
        docsChanged ||
        prevSummary.activeCanvasSig !== nextSummary.activeCanvasSig;
      const syntheticDocEvent =
        nextSummary.activeDocumentId == null ? "close" : "select";

      for (const entry of eventListeners) {
        let dispatchedEvent: string | null = null;
        if (eventName === "connect") {
          if (
            entry.events.has("select") ||
            entry.events.has("open") ||
            entry.events.has("close")
          ) {
            dispatchedEvent = syntheticDocEvent;
          }
        } else if (docsChanged && !DOC_SYNC_EVENT_NAMES.has(eventName)) {
          if (entry.events.has(syntheticDocEvent)) {
            dispatchedEvent = syntheticDocEvent;
          } else if (entry.events.has(eventName)) {
            dispatchedEvent = eventName;
          }
        } else if (entry.events.has(eventName)) {
          dispatchedEvent = eventName;
        } else if (canvasChanged && entry.events.has("set")) {
          dispatchedEvent = "set";
        }
        if (dispatchedEvent !== null) {
          try {
            entry.callback(
              dispatchedEvent,
              dispatchedEvent === eventName ? descriptor : undefined,
            );
          } catch (err) {
            console.warn("[Companion] event listener error:", err);
          }
        }
      }
    },
    async refreshState() {
      await enqueueBridgeOp(async () => {
        const next = await bridge.call<DesktopPSFullState>(
          "DesktopHost.PsFullState",
        );
        applyFullState(next);
      });
    },
  };
}
