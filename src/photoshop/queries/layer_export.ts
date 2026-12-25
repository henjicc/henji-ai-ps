import { photoshop } from "../../globals";
import type {
  DesktopExportDataUrlResponse,
  DesktopExportLayerDataUrlRequest,
} from "../../companion/types";
import { app, action, core, fs, formats, imaging } from "../host";
import { getBatchPlayDescriptorError } from "../batch-play/result";
import {
  assertDocumentMatchesSnapshot,
  normalizeDocumentTarget,
  type DocumentTargetSnapshot,
} from "./document-identity";
import {
  copyTypedPixelData,
  normalizeToAlphaPreservingPixels,
  STANDARD_SRGB_PROFILE,
} from "./imaging-capture";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import {
  encodeCompressedPng,
  uint8ArrayToBase64,
  uint8ArrayToDataUrl,
} from "../../infrastructure/comfyui/png-encoder";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface LayerStackInfo {
  id: number;
  name: string;
  itemIndex: number;
}

interface LayerBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface DirectLayerPixelRead {
  width: number;
  height: number;
  components: number;
  data: Uint8Array | Uint16Array | Float32Array;
}

function findLayerById(layers: readonly any[] | undefined, layerId: number): any | null {
  if (!layers) return null;
  for (const layer of layers) {
    if (layer?.id === layerId) return layer;
    if (Array.isArray(layer?.layers)) {
      const nested = findLayerById(layer.layers, layerId);
      if (nested) return nested;
    }
  }
  return null;
}

function hasLayerId(layers: readonly any[] | undefined, layerId: number): boolean {
  return findLayerById(layers, layerId) !== null;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  return uint8ArrayToBase64(new Uint8Array(buffer));
}

async function getLayerItemIndex(
  layerId: number,
  documentId?: number,
): Promise<number | undefined> {
  try {
    console.log(`[LayerExport] Fetching itemIndex for layerId=${layerId}`);
    const target: any[] = [{ _ref: "layer", _id: layerId }];
    if (documentId) target.push({ _ref: "document", _id: documentId });
    const result = await action.batchPlay(
      [
        {
          _obj: "get",
          _target: target,
          _options: { dialogOptions: "dontDisplay" },
        },
      ],
      { synchronousExecution: true },
    );

    const itemIndex = result?.[0]?.itemIndex;
    console.log(`[LayerExport] itemIndex for layerId=${layerId}: ${itemIndex}`);
    return itemIndex;
  } catch (e) {
    console.warn(`[LayerExport] Failed to get itemIndex for layerId=${layerId}`, e);
    return undefined;
  }
}

async function getLayerDescriptor(
  layerId: number,
  documentId?: number,
): Promise<Record<string, any> | null> {
  try {
    const target: any[] = [{ _ref: "layer", _id: layerId }];
    if (documentId) target.push({ _ref: "document", _id: documentId });
    const result = await action.batchPlay(
      [
        {
          _obj: "get",
          _target: target,
          _options: { dialogOptions: "dontDisplay" },
        },
      ],
      { synchronousExecution: true },
    );
    const desc = result?.[0];
    if (!desc || typeof desc !== "object" || getBatchPlayDescriptorError(desc)) {
      return null;
    }
    return desc;
  } catch {
    return null;
  }
}

/**
 * Determine whether a layer can be exported directly with `imaging.getPixels({ layerID })`
 * with full WYSIWYG parity (plain raster layer without masks, layer effects, or clipping).
 * Smart objects, groups, text/vector/adjustment layers, and masked/styled layers fall
 * back to Quick Export so Photoshop renders their full appearance.
 */
function isDirectImagingExportSafe(
  domLayer: any,
  descriptor: Record<string, any> | null,
): boolean {
  if (!domLayer) return false;
  if (Array.isArray(domLayer.layers)) return false;

  const domKind = domLayer.kind != null ? String(domLayer.kind).toLowerCase() : "";
  if (
    domKind &&
    domKind !== "pixel" &&
    domKind !== "normal" &&
    domKind !== "1"
  ) {
    return false;
  }
  if (domLayer.hasUserMask === true || domLayer.hasVectorMask === true) {
    return false;
  }

  if (descriptor) {
    // Photoshop ActionManager layerKind: 1 = kPixelSheet (normal raster layer)
    if (
      typeof descriptor.layerKind === "number" &&
      descriptor.layerKind !== 1
    ) {
      return false;
    }
    if (
      descriptor.hasUserMask === true ||
      descriptor.hasVectorMask === true ||
      descriptor.hasFilterMask === true
    ) {
      return false;
    }
    if (
      descriptor.layerEffects &&
      descriptor.layerFXVisible !== false
    ) {
      return false;
    }
    if (descriptor.group === true) {
      return false;
    }
  }

  return true;
}

async function getLayerBounds(
  layerId: number,
  documentId?: number,
): Promise<LayerBounds | null> {
  try {
    const desc = await getLayerDescriptor(layerId, documentId);
    const bounds = desc?.bounds || desc?.boundsNoEffects;
    if (!bounds) return null;

    const left = bounds.left?._value ?? bounds.left;
    const top = bounds.top?._value ?? bounds.top;
    const right = bounds.right?._value ?? bounds.right;
    const bottom = bounds.bottom?._value ?? bounds.bottom;

    if ([left, top, right, bottom].some((v) => typeof v !== "number")) {
      return null;
    }

    return {
      left,
      top,
      right,
      bottom,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top),
    };
  } catch (e) {
    console.warn(`[LayerExport] Failed to get bounds for layerId=${layerId}`, e);
    return null;
  }
}

function estimateWaitMsForBounds(bounds: LayerBounds | null): number {
  if (!bounds) return 1000;

  const area = bounds.width * bounds.height;
  if (!area || area <= 0) return 1000;

  const megaPixels = area / 1000000;
  const scaled = Math.round(1000 * Math.max(1, Math.sqrt(megaPixels)));
  return Math.min(8000, Math.max(1000, scaled));
}

async function readFileBinary(entry: any): Promise<ArrayBuffer> {
  const data = await entry.read({ format: formats.binary });
  return data.binary_data || data;
}

async function waitForStableFile(
  entry: any,
  maxWaitMs: number,
  intervalMs: number,
): Promise<{ data: ArrayBuffer; size: number; stable: boolean }> {
  const attempts = Math.max(1, Math.ceil(maxWaitMs / intervalMs));
  let lastSize = -1;
  let stableCount = 0;
  let lastData: ArrayBuffer | null = null;

  for (let i = 0; i < attempts; i++) {
    let size = typeof entry.size === "number" ? entry.size : null;
    if (size === null) {
      const buf = await readFileBinary(entry);
      size = buf.byteLength;
      lastData = buf;
    }

    if (size === lastSize && size > 0) {
      stableCount++;
    } else {
      stableCount = 0;
    }
    lastSize = size;

    if (stableCount >= 2) {
      if (!lastData) {
        lastData = await readFileBinary(entry);
      }
      return { data: lastData, size: lastSize, stable: true };
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  if (!lastData) {
    lastData = await readFileBinary(entry);
    lastSize = lastData.byteLength;
  }
  return { data: lastData, size: lastSize, stable: false };
}

async function selectLayerById(layerId: number): Promise<boolean> {
  const result = await action.batchPlay(
    [
      {
        _obj: "select",
        _target: [{ _ref: "layer", _id: layerId }],
        selectionModifier: {
          _enum: "selectionModifierType",
          _value: "replaceSelection",
        },
        makeVisible: false,
        _options: { dialogOptions: "dontDisplay" },
      },
    ],
    { synchronousExecution: true },
  );
  if (Array.isArray(result) && result.some((d) => getBatchPlayDescriptorError(d))) {
    return false;
  }
  return true;
}

/** Active layers ordered topmost-first (by itemIndex descending). */
export async function getActiveLayersInStackOrder(
  documentId?: number,
): Promise<LayerStackInfo[]> {
  const doc = documentId
    ? app.documents.find((candidate) => candidate.id === documentId)
    : app.activeDocument;
  if (!doc) return [];

  const layers = doc.activeLayers || [];
  if (layers.length === 0) return [];

  const infos: LayerStackInfo[] = [];
  for (const layer of layers) {
    let itemIndex: number | undefined = (layer as any).itemIndex;
    console.log(
      `[LayerExport] Active layer: id=${layer.id}, name=${layer.name}, itemIndex=${itemIndex}`,
    );
    if (typeof itemIndex !== "number") {
      itemIndex = await getLayerItemIndex(layer.id, doc.id);
    }

    infos.push({
      id: layer.id,
      name: layer.name || "",
      itemIndex: typeof itemIndex === "number" ? itemIndex : 0,
    });
  }

  infos.sort((a, b) => b.itemIndex - a.itemIndex);
  console.log(
    "[LayerExport] Active layers in stack order (topmost first):",
    infos.map((i) => `${i.itemIndex}:${i.name || i.id}`).join(", "),
  );
  return infos;
}

export interface QuickExportLayerOptions {
  /** Optional longest-edge cap (px) for AI reference exports to avoid shipping multi-megabyte full-res buffers. */
  maxEdge?: number;
}

function computeTargetSizeForMaxEdge(
  bounds: { width: number; height: number } | null | undefined,
  maxEdge?: number,
): { width: number; height: number } | undefined {
  if (!maxEdge || !Number.isFinite(maxEdge) || maxEdge <= 0 || !bounds) {
    return undefined;
  }
  const w = Math.round(bounds.width);
  const h = Math.round(bounds.height);
  if (w <= 0 || h <= 0 || Math.max(w, h) <= maxEdge) return undefined;
  const scale = maxEdge / Math.max(w, h);
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

/**
 * Export each layer id to a PNG/JPEG base64 data URL (null on failure).
 * On Desktop Companion, uses a single native bridge call (zero document
 * duplicate for raster/smart-object/text/masked layers, native Go encoding,
 * zero polling delay). On UXP, plain raster layers use direct in-memory
 * `imaging.getPixels({ layerID })`; other layers fall back to Quick Export.
 */
export async function quickExportLayersToPngBase64(
  layerIds: number[],
  target?: number | DocumentTargetSnapshot,
  options?: QuickExportLayerOptions,
): Promise<(string | null)[]> {
  if (!layerIds || layerIds.length === 0) return [];

  const normalizedTarget = normalizeDocumentTarget(target);
  const initialDoc = normalizedTarget
    ? assertDocumentMatchesSnapshot(
        app.documents.find((doc) => doc.id === normalizedTarget.documentId),
        normalizedTarget,
      )
    : app.activeDocument;
  if (!initialDoc) throw new Error("No active document");

  const pinnedTarget: DocumentTargetSnapshot = {
    documentId: initialDoc.id,
    width: normalizedTarget?.width ?? initialDoc.width,
    height: normalizedTarget?.height ?? initialDoc.height,
  };

  const results: (string | null)[] = new Array(layerIds.length).fill(null);
  const maxEdge =
    typeof options?.maxEdge === "number" &&
    Number.isFinite(options.maxEdge) &&
    options.maxEdge > 0
      ? Math.round(options.maxEdge)
      : 0;

  // Desktop Companion fast path: one single Go+ExtendScript round-trip per layer,
  // covering plain raster, Smart Object, text, and regular-masked layers in memory
  // with native Go JPEG/PNG encoding and zero file-polling delay on fallback.
  const exportLayerDataUrlFn = (
    photoshop as {
      __henjiExportLayerDataUrl?: (
        req: DesktopExportLayerDataUrlRequest,
      ) => Promise<DesktopExportDataUrlResponse>;
    }
  )?.__henjiExportLayerDataUrl;
  if (typeof exportLayerDataUrlFn === "function") {
    const validEntries: Array<{ index: number; layerId: number }> = [];
    for (let i = 0; i < layerIds.length; i += 1) {
      if (findLayerById(initialDoc.layers, layerIds[i])) {
        validEntries.push({ index: i, layerId: layerIds[i] });
      }
    }
    if (validEntries.length === 0) return results;

    await core.executeAsModal(
      async () => {
        const doc = assertDocumentMatchesSnapshot(
          app.documents.find(
            (candidate) => candidate.id === pinnedTarget.documentId,
          ),
          pinnedTarget,
        );
        for (const item of validEntries) {
          if (!hasLayerId(doc.layers, item.layerId)) continue;
          try {
            const exported = await exportLayerDataUrlFn({
              documentId: doc.id,
              layerId: item.layerId,
              ...(maxEdge > 0 ? { maxEdge } : {}),
            });
            if (exported?.dataUrl) {
              results[item.index] = exported.dataUrl;
            }
          } catch (err) {
            console.warn(
              `[LayerExport] Fast companion export failed for layerId=${item.layerId}`,
              err,
            );
          }
        }
      },
      { commandName: "Export Reference Layers" },
    );
    return results;
  }

  const directCandidates: Array<{
    index: number;
    layerId: number;
    targetSize?: { width: number; height: number };
  }> = [];
  const fallbackIndices: number[] = [];

  const canUseImaging = typeof imaging?.getPixels === "function";
  for (let i = 0; i < layerIds.length; i += 1) {
    const layerId = layerIds[i];
    const domLayer = findLayerById(initialDoc.layers, layerId);
    if (!domLayer) continue;

    if (canUseImaging) {
      const desc = await getLayerDescriptor(layerId, pinnedTarget.documentId);
      if (isDirectImagingExportSafe(domLayer, desc)) {
        const descBounds = desc?.bounds || desc?.boundsNoEffects;
        const left = descBounds?.left?._value ?? descBounds?.left;
        const top = descBounds?.top?._value ?? descBounds?.top;
        const right = descBounds?.right?._value ?? descBounds?.right;
        const bottom = descBounds?.bottom?._value ?? descBounds?.bottom;
        const parsedBounds =
          typeof left === "number" &&
          typeof top === "number" &&
          typeof right === "number" &&
          typeof bottom === "number"
            ? { width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
            : domLayer.bounds;
        directCandidates.push({
          index: i,
          layerId,
          targetSize: computeTargetSizeForMaxEdge(parsedBounds, maxEdge),
        });
        continue;
      }
    }
    fallbackIndices.push(i);
  }

  if (directCandidates.length > 0) {
    const directReads = new Map<number, DirectLayerPixelRead>();
    await core.executeAsModal(
      async () => {
        const doc = assertDocumentMatchesSnapshot(
          app.documents.find((candidate) => candidate.id === pinnedTarget.documentId),
          pinnedTarget,
        );
        for (const item of directCandidates) {
          if (!hasLayerId(doc.layers, item.layerId)) continue;
          const readDirectLayer = async (
            withComponentSize: boolean,
          ): Promise<DirectLayerPixelRead | null> => {
            const res = await imaging.getPixels({
              documentID: doc.id,
              layerID: item.layerId,
              ...(item.targetSize ? { targetSize: item.targetSize } : {}),
              colorSpace: "RGB",
              colorProfile: STANDARD_SRGB_PROFILE,
              ...(withComponentSize ? { componentSize: 8 } : {}),
              applyAlpha: false,
            });
            const imageData = res?.imageData;
            if (!imageData) return null;
            try {
              if (imageData.width <= 0 || imageData.height <= 0) {
                return null;
              }
              const raw = await imageData.getData({
                chunky: true,
                fullRange: true,
              });
              return {
                width: imageData.width,
                height: imageData.height,
                components: imageData.components,
                data: copyTypedPixelData(raw),
              };
            } finally {
              await imageData.dispose?.();
            }
          };

          let read: DirectLayerPixelRead | null = null;
          let primaryError: unknown;
          try {
            read = await readDirectLayer(true);
          } catch (err) {
            primaryError = err;
            try {
              read = await readDirectLayer(false);
              if (read) {
                recordDiagnostic("capture", "read_pixels_fallback", {
                  target: "layer-export",
                  strategy: "direct_native_depth",
                  primaryError,
                });
              }
            } catch {
              // Smart object / effect / unsupported layer falls back to Quick Export.
              read = null;
            }
          }

          if (read) {
            directReads.set(item.index, read);
          } else {
            fallbackIndices.push(item.index);
          }
        }
      },
      { commandName: "Export Reference Layers" },
    );

    for (const [idx, read] of directReads) {
      const { data, channels } = normalizeToAlphaPreservingPixels(
        read.data,
        read.width,
        read.height,
        read.components,
      );
      const pngBytes = encodeCompressedPng(
        data,
        read.width,
        read.height,
        channels,
        1,
      );
      results[idx] = uint8ArrayToDataUrl(pngBytes, "image/png");
    }
  }

  if (fallbackIndices.length === 0) {
    return results;
  }

  const tempRoot = await fs.getTemporaryFolder();
  const exportItems: {
    resultIndex: number;
    layerId: number;
    folder: any;
    waitMs: number;
    exported: boolean;
  }[] = [];

  for (let i = 0; i < fallbackIndices.length; i += 1) {
    const resultIndex = fallbackIndices[i];
    const layerId = layerIds[resultIndex];
    const folderName = `ref_layer_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 8)}`;
    const folder = await tempRoot.createFolder(folderName);
    const bounds = await getLayerBounds(layerId, pinnedTarget.documentId);
    const waitMs = estimateWaitMsForBounds(bounds);
    exportItems.push({
      resultIndex,
      layerId,
      folder,
      waitMs,
      exported: false,
    });
  }

  await core.executeAsModal(
    async () => {
      const doc = assertDocumentMatchesSnapshot(
        app.documents.find((candidate) => candidate.id === pinnedTarget.documentId),
        pinnedTarget,
      );
      const previous = app.activeDocument;
      if (app.activeDocument?.id !== doc.id) {
        app.activeDocument = doc;
      }
      const originalActiveLayerId = doc.activeLayers?.[0]?.id || null;

      try {
        for (const item of exportItems) {
          if (!hasLayerId(doc.layers, item.layerId)) {
            console.warn(
              `[LayerExport] Layer ${item.layerId} does not belong to target document ${doc.id}, skipping`,
            );
            continue;
          }

          let selected = false;
          try {
            selected = await selectLayerById(item.layerId);
            await new Promise((resolve) => setTimeout(resolve, 50));
          } catch (e) {
            console.warn(
              `[LayerExport] Failed to select layerId=${item.layerId}`,
              e,
            );
          }
          if (!selected) continue;

          const command = {
            _obj: "exportSelectionAsFileTypePressed",
            _target: { _ref: "layer", _id: item.layerId },
            fileType: "png",
            quality: 32,
            metadata: 0,
            destFolder: item.folder.nativePath,
            sRGB: true,
            openWindow: false,
            _options: { dialogOptions: "dontDisplay" },
          };

          const result = await action.batchPlay([command], {
            synchronousExecution: true,
          });
          const hasError =
            Array.isArray(result) &&
            result.some((d) => getBatchPlayDescriptorError(d));
          if (!hasError) {
            item.exported = true;
          }
        }

        if (originalActiveLayerId && hasLayerId(doc.layers, originalActiveLayerId)) {
          try {
            await selectLayerById(originalActiveLayerId);
          } catch (e) {
            console.warn(
              `[LayerExport] Failed to restore active layerId=${originalActiveLayerId}`,
              e,
            );
          }
        }
      } finally {
        if (
          previous &&
          previous.id !== doc.id &&
          app.documents.find((candidate) => candidate.id === previous.id)
        ) {
          app.activeDocument = previous;
        }
      }
    },
    { commandName: "Quick Export Layers" },
  );

  for (const item of exportItems) {
    let base64: string | null = null;
    try {
      if (!item.exported) {
        results[item.resultIndex] = null;
        continue;
      }
      let entries = await item.folder.getEntries();
      const intervalMs = 100;
      let attempts = Math.ceil((item.waitMs || 1000) / intervalMs);
      while (entries.length === 0 && attempts > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        entries = await item.folder.getEntries();
        attempts--;
      }

      let pngFile = entries.find(
        (entry: any) =>
          entry.isFile && entry.name.toLowerCase().endsWith(".png"),
      );
      if (!pngFile) {
        pngFile = entries.find((entry: any) => entry.isFile);
      }

      if (pngFile) {
        const stableWaitMs = Math.max(1000, item.waitMs || 1000);
        const stableResult = await waitForStableFile(pngFile, stableWaitMs, 150);
        const encoded = arrayBufferToBase64(stableResult.data);
        base64 = `data:image/png;base64,${encoded}`;
        try {
          await pngFile.delete();
        } catch {
          /* ignore */
        }
      } else {
        console.warn(`[LayerExport] No PNG found for layerId=${item.layerId}`);
      }
    } catch (e) {
      console.error(
        `[LayerExport] Failed to read exported PNG for layerId=${item.layerId}`,
        e,
      );
      base64 = null;
    } finally {
      try {
        await item.folder.delete();
      } catch {
        /* ignore */
      }
    }

    results[item.resultIndex] = base64;
  }

  return results;
}
