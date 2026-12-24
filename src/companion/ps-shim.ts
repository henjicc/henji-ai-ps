import {
  base64ToUint8Array,
  uint8ArrayToBase64,
} from "../infrastructure/comfyui/png-encoder";
import type {
  DesktopCapturePixelsResponse,
  DesktopDocumentState,
  DesktopLayerState,
  DesktopPSFullState,
  DesktopPlaceCompoundRequest,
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

function hasMutatingDescriptor(descriptors: unknown[]): boolean {
  return descriptors.some(
    (d) => typeof d === "object" && d !== null && (d as { _obj?: string })._obj !== "get",
  );
}

export interface DesktopPhotoshopController {
  photoshop: Record<string, unknown>;
  applyFullState: (state: DesktopPSFullState | null | undefined) => void;
  dispatchPsEvent: (eventName: string, state?: DesktopPSFullState | null) => void;
  refreshState: () => Promise<void>;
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
  let cachedDocuments: DesktopDocumentProxy[] = [];
  let cachedActiveDoc: DesktopDocumentProxy | null = null;
  let modalQueue: Promise<unknown> = Promise.resolve();
  let nextSuspensionId = 1;
  const historyMarks = new Map<number, { documentId: number; historyIndex: number }>();
  const eventListeners = new Set<{
    events: Set<string>;
    callback: (event: string, descriptor?: unknown) => void;
  }>();

  class DesktopLayerProxy {
    readonly id: number;
    private _name: string;
    readonly kind: string;
    private _visible: boolean;
    private _opacity: number;
    readonly isBackgroundLayer: boolean;
    readonly isArtboard: boolean;
    readonly bounds: DesktopLayerState["bounds"];
    readonly layers?: DesktopLayerProxy[];
    private readonly docId: number;

    constructor(docId: number, raw: DesktopLayerState) {
      this.docId = docId;
      this.id = raw.id;
      this._name = raw.name;
      this.kind = raw.kind;
      this._visible = raw.visible;
      this._opacity = raw.opacity;
      this.isBackgroundLayer = Boolean(raw.isBackgroundLayer);
      this.isArtboard = Boolean(raw.isArtboard);
      this.bounds = raw.bounds;
      if (Array.isArray(raw.layers)) {
        this.layers = raw.layers.map((child) => new DesktopLayerProxy(docId, child));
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
    readonly title: string;
    readonly name: string;
    readonly width: number;
    readonly height: number;
    readonly resolution: number;
    private _bitsPerChannel: number;
    readonly mode: string;
    readonly colorProfileName: string;
    readonly path: string;
    readonly layers: DesktopLayerProxy[];
    readonly activeLayers: DesktopLayerProxy[];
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
      deselect: () => Promise<void>;
    };

    constructor(raw: DesktopDocumentState) {
      this.id = raw.id;
      this.title = raw.title || raw.name;
      this.name = raw.name || raw.title;
      this.width = raw.width;
      this.height = raw.height;
      this.resolution = raw.resolution || 72;
      this._bitsPerChannel = raw.depth || 8;
      this.mode = normalizeDocMode(raw.mode);
      this.colorProfileName = raw.colorProfileName || "";
      this.path = raw.path || "";
      this.layers = (raw.layers ?? []).map(
        (l) => new DesktopLayerProxy(raw.id, l),
      );

      const byId = new Map<number, DesktopLayerProxy>();
      const indexTree = (nodes: DesktopLayerProxy[]) => {
        for (const n of nodes) {
          byId.set(n.id, n);
          if (n.layers) indexTree(n.layers);
        }
      };
      indexTree(this.layers);
      this.activeLayers = (raw.activeLayerIds ?? [])
        .map((id) => byId.get(id))
        .filter((l): l is DesktopLayerProxy => Boolean(l));

      const sel = raw.selection;
      const docId = raw.id;
      this.selection = {
        bounds:
          sel && sel.length === 4
            ? {
                left: sel[0],
                top: sel[1],
                right: sel[2],
                bottom: sel[3],
                width: sel[2] - sel[0],
                height: sel[3] - sel[1],
              }
            : null,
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
        async deselect() {
          await runDomOp({ op: "selectionDeselect", documentId: docId });
        },
      };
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

  function rebuildDocumentProxies(): void {
    cachedDocuments = (state.documents ?? []).map(
      (doc) => new DesktopDocumentProxy(doc),
    );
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
    const reply = await bridge.call<DomOpReply>("DesktopHost.PsDomOp", payload);
    if (reply?.state) {
      applyFullState(reply.state);
    }
    return reply ?? {};
  }

  rebuildDocumentProxies();

  const app = {
    get documents(): DesktopDocumentProxy[] {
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
      fill?: string;
    }): Promise<DesktopDocumentProxy | null> {
      const res = await runDomOp({
        op: "createDocument",
        width: options?.width ?? 1024,
        height: options?.height ?? 1024,
        resolution: options?.resolution ?? 72,
        name: options?.name ?? "Untitled",
        fill: options?.fill ?? "transparent",
      });
      return cachedDocuments.find((d) => d.id === res.documentId) ?? cachedActiveDoc;
    },
  };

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
        if (typeof res.historyIndex === "number" && res.historyIndex >= 0) {
          historyMarks.set(id, {
            documentId: options.documentID,
            historyIndex: res.historyIndex,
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
        });
      }
    },
  };

  const core = {
    async executeAsModal<T>(
      operation: (executionContext: { hostControl: typeof hostControl }) => Promise<T>,
    ): Promise<T> {
      const run = async (): Promise<T> => {
        const result = await operation({ hostControl });
        return result;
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
      const withState = hasMutatingDescriptor(descriptors);
      const reply = await bridge.call<BatchPlayReply>(
        "DesktopHost.PsBatchPlay",
        descriptors,
        withState,
      );
      if (reply?.state) {
        applyFullState(reply.state);
      }
      return Array.isArray(reply?.results) ? reply.results : [];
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

  const imaging = {
    async getPixels(options: {
      documentID?: number;
      layerID?: number;
      sourceBounds?: { left: number; top: number; right: number; bottom: number };
      targetSize?: { width: number; height: number };
      applyAlpha?: boolean;
    }) {
      const resp = await bridge.call<DesktopCapturePixelsResponse>(
        "DesktopHost.PsCapturePixels",
        {
          documentId: options?.documentID ?? cachedActiveDoc?.id ?? 0,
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
        },
      );
      const bytes = base64ToUint8Array(resp.dataBase64 || "");
      return {
        imageData: makeImageData(bytes, resp.width, resp.height, resp.components),
        sourceBounds: resp.sourceBounds,
        level: 0,
      };
    },
    async getSelection(options: {
      documentID?: number;
      sourceBounds?: { left: number; top: number; right: number; bottom: number };
      targetSize?: { width: number; height: number };
    }) {
      const resp = await bridge.call<DesktopCapturePixelsResponse>(
        "DesktopHost.PsCapturePixels",
        {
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
        },
      );
      if (!resp.hasSelection || resp.width <= 0 || resp.height <= 0) {
        return { imageData: null, sourceBounds: resp.sourceBounds };
      }
      const bytes = base64ToUint8Array(resp.dataBase64 || "");
      return {
        imageData: makeImageData(bytes, resp.width, resp.height, 1, "Grayscale"),
        sourceBounds: resp.sourceBounds,
      };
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
      const reply = await bridge.call<DomOpReply>("DesktopHost.PsPutSelection", {
        documentId: docId,
        maskBase64: uint8ArrayToBase64(bytes),
        width: options.imageData.width,
        height: options.imageData.height,
        components: options.imageData.components,
        bounds: [tb.left, tb.top, tb.left + tb.width, tb.top + tb.height],
        commandName: options.commandName ?? "恢复选区",
      });
      if (reply?.state) applyFullState(reply.state);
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
      const reply = await bridge.call<DomOpReply>("DesktopHost.PsPutLayerMask", {
        documentId: docId,
        layerId: options.layerID,
        maskBase64: uint8ArrayToBase64(bytes),
        width: options.imageData.width,
        height: options.imageData.height,
        components: options.imageData.components,
        bounds: [tb.left, tb.top, tb.left + tb.width, tb.top + tb.height],
        commandName: options.commandName ?? "更新图层蒙版",
      });
      if (reply?.state) applyFullState(reply.state);
    },
  };

  async function placeCompound(
    req: DesktopPlaceCompoundRequest,
  ): Promise<DesktopPlaceCompoundResult> {
    const res = await bridge.call<DesktopPlaceCompoundResult>(
      "DesktopHost.PsPlaceCompound",
      req,
    );
    if (res?.state) {
      applyFullState(res.state);
    }
    return res;
  }

  return {
    photoshop: {
      app,
      core,
      action,
      constants,
      imaging,
      __henjiPlaceCompound: placeCompound,
    },
    applyFullState,
    dispatchPsEvent(eventName: string, nextState?: DesktopPSFullState | null) {
      if (nextState !== undefined) {
        applyFullState(nextState);
      }
      for (const entry of eventListeners) {
        if (entry.events.has(eventName) || eventName === "connect") {
          try {
            entry.callback(eventName === "connect" ? "select" : eventName);
          } catch (err) {
            console.warn("[Companion] event listener error:", err);
          }
        }
      }
    },
    async refreshState() {
      const next = await bridge.call<DesktopPSFullState>(
        "DesktopHost.PsFullState",
      );
      applyFullState(next);
    },
  };
}
