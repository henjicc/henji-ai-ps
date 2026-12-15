import { app, action, core, fs, formats } from "../host";
import { getBatchPlayDescriptorError } from "../batch-play/result";
import {
  assertDocumentMatchesSnapshot,
  normalizeDocumentTarget,
  type DocumentTargetSnapshot,
} from "./document-identity";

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

function hasLayerId(layers: readonly any[] | undefined, layerId: number): boolean {
  if (!layers) return false;
  for (const layer of layers) {
    if (layer?.id === layerId) return true;
    if (Array.isArray(layer?.layers) && hasLayerId(layer.layers, layerId)) {
      return true;
    }
  }
  return false;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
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

async function getLayerBounds(
  layerId: number,
  documentId?: number,
): Promise<LayerBounds | null> {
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

    const bounds = result?.[0]?.bounds || result?.[0]?.boundsNoEffects;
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

/** Quick-export each layer id to a PNG base64 data URL (null on failure). */
export async function quickExportLayersToPngBase64(
  layerIds: number[],
  target?: number | DocumentTargetSnapshot,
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

  const tempRoot = await fs.getTemporaryFolder();
  const exportItems: {
    layerId: number;
    folder: any;
    waitMs: number;
    exported: boolean;
  }[] = [];

  for (let i = 0; i < layerIds.length; i++) {
    const folderName = `ref_layer_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 8)}`;
    const folder = await tempRoot.createFolder(folderName);
    const bounds = await getLayerBounds(layerIds[i], pinnedTarget.documentId);
    const waitMs = estimateWaitMsForBounds(bounds);
    exportItems.push({
      layerId: layerIds[i],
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

  const results: (string | null)[] = [];

  for (const item of exportItems) {
    let base64: string | null = null;
    try {
      if (!item.exported) {
        results.push(null);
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

    results.push(base64);
  }

  return results;
}
