import { app, core, action, constants, fs, formats, imaging } from "../host";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import {
  assertDocumentMatchesSnapshot,
  normalizeDocumentTarget,
  type DocumentTargetSnapshot,
} from "../queries/document-identity";
import { arrayBufferToBase64 } from "../../shared/utils";
import { clampToMaxPixels } from "../../shared/utils/size";
import { encodeJpeg } from "../../shared/utils/jpeg-encoder";
import {
  encodeCompressedPng,
  uint8ArrayToDataUrl,
} from "../../infrastructure/comfyui/png-encoder";
import {
  copyTypedPixelData,
  DocumentIdentityError,
  restoreRgbToWhiteCanvas,
  STANDARD_SRGB_PROFILE,
  type RawImagingPixelRead,
} from "../queries/imaging-capture";
import { projectRevealMaskToCrop } from "../queries/comfy-capture";
import {
  computeEraseExpandPixels,
  computeExpandedRegion,
  isValidEraseRevealMask,
  type EraseRevealMask,
  type Rect,
} from "../../tools/erase/geometry";
import { isAdjustRatioEnabled, getRatioPresets } from "../../infrastructure/storage";

/* eslint-disable @typescript-eslint/no-explicit-any */

type PsDoc = NonNullable<typeof app.activeDocument>;
type PsLayer = PsDoc["layers"][number];

// Mirrors the safe pixel cap already used for selection capture
// (`getSelectionBase64`), applied once after cropping so the image and mask
// exports always share identical dimensions.
const MAX_ERASE_PIXELS = 36000000;
// Upper bound for persisted reveal-mask pixel grid (4MP = ~4MB max grayscale);
// smaller strokes keep exact 1:1 native document resolution.
export const MAX_ERASE_MASK_PIXELS = 4_194_304;

function resolveTargetDocument(
  target?: number | DocumentTargetSnapshot,
): PsDoc {
  const normalized = normalizeDocumentTarget(target);
  const doc = normalized
    ? app.documents.find((candidate) => candidate.id === normalized.documentId)
    : app.activeDocument;
  return assertDocumentMatchesSnapshot(doc, normalized, {
    closedMessage: normalized
      ? "Target document is not open"
      : "No active document",
  });
}

function restoreActiveDocument(previous: PsDoc | null | undefined, currentId: number): void {
  if (
    previous &&
    previous.id !== currentId &&
    app.documents.find((candidate) => candidate.id === previous.id)
  ) {
    app.activeDocument = previous;
  }
}

/** Snapshot each layer's current visibility, to be restored later via
 *  `restoreVisibility`. */
function snapshotVisibility(layers: PsLayer[]): Map<number, boolean> {
  return new Map(layers.map((l) => [l.id, l.visible] as const));
}

function restoreVisibility(layers: PsLayer[], snapshot: Map<number, boolean>): void {
  for (const l of layers) {
    const want = snapshot.get(l.id);
    if (want !== undefined && l.visible !== want) {
      console.warn(
        `[Erase] Layer "${l.name}" (${l.id}) visibility drifted to ${l.visible}, restoring to ${want}`,
      );
      l.visible = want;
    }
  }
}

export type PsSolidColor = InstanceType<typeof app.SolidColor>;

export interface EraseModeEntry {
  layerId: number;
  /** Snapshot of whatever the user had active, restored by `restorePreviousToolState`. */
  prevForegroundColor: PsSolidColor | null;
  prevToolId: string | null;
}

/**
 * Create the red, 50%-opacity paint layer the user draws the erase mask on,
 * bound strictly to the requested target document.
 */
export async function enterEraseMode(
  layerName: string,
  target?: number | DocumentTargetSnapshot,
): Promise<EraseModeEntry> {
  let layerId: number | null = null;
  let prevForegroundColor: PsSolidColor | null = null;
  let prevToolId: string | null = null;

  await core.executeAsModal(
    async () => {
      const doc = resolveTargetDocument(target);
      if (app.activeDocument?.id !== doc.id) {
        app.activeDocument = doc;
      }

      prevForegroundColor = app.foregroundColor;
      prevToolId = app.currentTool?.id || null;

      const otherLayers: PsLayer[] = [...doc.layers];
      const originalVisibility = snapshotVisibility(otherLayers);

      const layer = await doc.createPixelLayer({
        name: layerName,
        opacity: 50,
      });
      if (!layer) throw new Error("Failed to create erase mask layer");
      layerId = layer.id;

      restoreVisibility(otherLayers, originalVisibility);

      const red = new app.SolidColor();
      red.rgb.red = 255;
      red.rgb.green = 0;
      red.rgb.blue = 0;
      app.foregroundColor = red;

      await action.batchPlay(
        [
          {
            _obj: "select",
            _target: [{ _ref: "paintbrushTool" }],
            _isCommand: true,
          },
        ],
        { synchronousExecution: true },
      );
    },
    { commandName: "Enter Erase Mode" },
  );

  if (layerId === null) throw new Error("Failed to create erase mask layer");
  return { layerId, prevForegroundColor, prevToolId };
}

/** Restore the foreground color + tool captured by `enterEraseMode`, on confirm or cancel. */
export async function restorePreviousToolState(
  prevForegroundColor: PsSolidColor | null,
  prevToolId: string | null,
): Promise<void> {
  await core.executeAsModal(
    async () => {
      if (prevForegroundColor) {
        app.foregroundColor = prevForegroundColor;
      }
      if (prevToolId) {
        try {
          await action.batchPlay(
            [{ _obj: "select", _target: [{ _ref: prevToolId }], _isCommand: true }],
            { synchronousExecution: true },
          );
        } catch (e) {
          console.warn(`[Erase] Failed to restore previous tool '${prevToolId}'`, e);
        }
      }
    },
    { commandName: "Restore Previous Tool" },
  );
}

/** Delete a layer ONLY inside the explicitly specified document (never falls back to activeDocument). */
export async function deleteLayerIfExists(
  layerId: number,
  targetDocumentId?: number,
): Promise<void> {
  if (targetDocumentId == null) return;
  await core.executeAsModal(
    async () => {
      const doc = app.documents.find((candidate) => candidate.id === targetDocumentId);
      if (!doc) return;
      const layer = doc.layers.find((l) => l.id === layerId);
      if (!layer) return;
      const previous = app.activeDocument;
      if (app.activeDocument?.id !== doc.id) {
        app.activeDocument = doc;
      }
      try {
        await layer.delete();
      } finally {
        restoreActiveDocument(previous, doc.id);
      }
    },
    { commandName: "Discard Erase Layer" },
  );
}

async function fillActiveLayer(color: "black" | "white"): Promise<void> {
  const results = await action.batchPlay(
    [
      {
        _obj: "fill",
        using: { _enum: "fillContents", _value: color },
        opacity: { _unit: "percentUnit", _value: 100 },
        mode: { _enum: "blendMode", _value: "normal" },
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );
  if (Array.isArray(results) && results.length > 0) {
    assertBatchPlaySucceeded(results, {
      fallbackMessage: `Failed to fill erase layer with ${color}`,
    });
  }
}

async function saveCompositeToFile(
  file: any,
  format: "jpg" | "png",
): Promise<void> {
  const fileToken = await fs.createSessionToken(file);
  const asDescriptor =
    format === "jpg"
      ? {
          _obj: "JPEGFormat",
          extendedQuality: 10,
          matte: { _enum: "matteColor", _value: "none" },
        }
      : { _obj: "PNGFormat" };

  const results = await action.batchPlay(
    [
      {
        _obj: "save",
        as: asDescriptor,
        in: { _path: fileToken, _kind: "local" },
        copy: true,
        _options: { dialogOptions: "dontDisplay" },
      },
    ],
    { synchronousExecution: true },
  );
  if (Array.isArray(results) && results.length > 0) {
    assertBatchPlaySucceeded(results, {
      fallbackMessage: "Failed to save erase composite",
    });
  }
}

async function readFileAsBase64(file: any, mime: string): Promise<string> {
  const rawData = await file.read({ format: formats.binary });
  const data = rawData.binary_data || rawData;
  return `data:${mime};base64,${arrayBufferToBase64(data)}`;
}

export interface CaptureEraseResult {
  image: string;
  mask: string;
  region: Rect;
  /** Hidden layer holding the painted shape; kept until backfill builds the
   *  result's reveal-mask from it, then deleted. */
  stencilLayerId: number;
  /** Document-space 8-bit reveal mask captured before crop/downscale so
   *  placement can safely reconstruct the exact region after restart or rebind. */
  revealMask: EraseRevealMask;
}

function extractGrayscaleChannel(
  raw: Uint8Array | Uint16Array | Float32Array,
  pixelCount: number,
  components: number,
): Uint8Array {
  const step = Math.max(1, components);
  const out = new Uint8Array(pixelCount);
  if (raw instanceof Uint8Array) {
    if (step === 1 && raw.length >= pixelCount) {
      out.set(raw.subarray(0, pixelCount));
      return out;
    }
    for (let i = 0; i < pixelCount; i++) {
      out[i] = raw[i * step] ?? 0;
    }
    return out;
  }
  if (raw instanceof Uint16Array) {
    for (let i = 0; i < pixelCount; i++) {
      out[i] = Math.round(((raw[i * step] ?? 0) * 255) / 65535);
    }
    return out;
  }
  for (let i = 0; i < pixelCount; i++) {
    const v = raw[i * step] ?? 0;
    out[i] = Math.max(0, Math.min(255, Math.round(v * 255)));
  }
  return out;
}

/**
 * Capture the stencil layer's exact 8-bit grayscale transparency in full document
 * coordinates BEFORE cropping or downscaling for the remote provider.
 */
async function captureRevealMaskFromStencil(
  doc: PsDoc,
  stencilLayer: PsLayer,
  bbox: Rect,
  docWidth: number,
  docHeight: number,
): Promise<EraseRevealMask> {
  if (typeof imaging?.getSelection !== "function") {
    throw new Error("Photoshop Imaging API getSelection is unavailable");
  }
  const left = Math.max(0, Math.floor(bbox.left));
  const top = Math.max(0, Math.floor(bbox.top));
  const right = Math.min(docWidth, Math.ceil(bbox.left + bbox.width));
  const bottom = Math.min(docHeight, Math.ceil(bbox.top + bbox.height));
  const captureWidth = right - left;
  const captureHeight = bottom - top;
  if (captureWidth <= 0 || captureHeight <= 0) {
    throw new Error("erase_no_paint");
  }

  const target = clampToMaxPixels(
    captureWidth,
    captureHeight,
    MAX_ERASE_MASK_PIXELS,
  );
  const scaled =
    target.width !== captureWidth || target.height !== captureHeight;

  await doc.selection.load(stencilLayer);
  const selectionResult = await imaging.getSelection({
    documentID: doc.id,
    sourceBounds: { left, top, right, bottom },
    ...(scaled ? { targetSize: target } : {}),
  });
  let revealMask: EraseRevealMask;
  try {
    const imageData = selectionResult?.imageData;
    if (!imageData || imageData.width <= 0 || imageData.height <= 0) {
      throw new Error("erase_no_paint");
    }
    const raw = await imageData.getData({ chunky: true, fullRange: true });
    const pixelCount = imageData.width * imageData.height;
    const data = extractGrayscaleChannel(
      raw,
      pixelCount,
      imageData.components ?? 1,
    );
    const sb = selectionResult.sourceBounds;
    const sbLeft = Math.max(0, Math.floor(sb?.left ?? left));
    const sbTop = Math.max(0, Math.floor(sb?.top ?? top));
    const sbRight = Math.min(docWidth, Math.ceil(sb?.right ?? right));
    const sbBottom = Math.min(docHeight, Math.ceil(sb?.bottom ?? bottom));
    const bounds: Rect = {
      left: sbLeft,
      top: sbTop,
      width: sbRight - sbLeft,
      height: sbBottom - sbTop,
    };
    revealMask = {
      width: imageData.width,
      height: imageData.height,
      bounds,
      documentWidth: docWidth,
      documentHeight: docHeight,
      expandPixels: computeEraseExpandPixels(bbox.width, bbox.height),
      data,
    };
  } finally {
    await selectionResult?.imageData?.dispose?.();
  }

  if (!isValidEraseRevealMask(revealMask)) {
    throw new Error("erase_no_paint");
  }
  await doc.selection.deselect();
  return revealMask;
}

/**
 * Create a hidden stencil layer whose alpha matches the target document's current
 * selection. Throws "erase_no_selection" when there's no active selection.
 */
export async function createStencilFromSelection(
  eraseId: string,
  target?: number | DocumentTargetSnapshot,
): Promise<number> {
  let layerId: number | null = null;

  await core.executeAsModal(
    async () => {
      const doc = resolveTargetDocument(target);
      const previous = app.activeDocument;
      if (app.activeDocument?.id !== doc.id) {
        app.activeDocument = doc;
      }
      try {
        if (!doc.selection.bounds) throw new Error("erase_no_selection");

        const otherLayers: PsLayer[] = [...doc.layers];
        const originalVisibility = snapshotVisibility(otherLayers);

        const layer = await doc.createPixelLayer({
          name: `__erase_stencil_${eraseId}__`,
        });
        if (!layer) throw new Error("Failed to create stencil layer");
        layerId = layer.id;

        await fillActiveLayer("white");
        layer.visible = false;

        restoreVisibility(otherLayers, originalVisibility);
      } finally {
        restoreActiveDocument(previous, doc.id);
      }
    },
    { commandName: "Create Erase Stencil From Selection" },
  );

  if (layerId === null) throw new Error("Failed to create stencil layer");
  return layerId;
}

/**
 * Recompute the live selection from an immutable base snapshot strictly on the target document.
 */
export async function applySelectionAdjustment(
  baseLayerId: number,
  size: number,
  smooth: number,
  target?: number | DocumentTargetSnapshot,
): Promise<void> {
  await core.executeAsModal(
    async () => {
      const doc = resolveTargetDocument(target);
      const previous = app.activeDocument;
      if (app.activeDocument?.id !== doc.id) {
        app.activeDocument = doc;
      }
      try {
        const baseLayer = doc.layers.find((l) => l.id === baseLayerId);
        if (!baseLayer) throw new Error("Base selection layer not found");

        await doc.selection.load(baseLayer);

        const rounded = Math.round(size);
        if (rounded > 0) {
          await doc.selection.expand(rounded, false);
        } else if (rounded < 0) {
          await doc.selection.contract(-rounded, false);
        }

        if (smooth > 0) {
          await doc.selection.smooth(Math.round(smooth), false);
        }
      } finally {
        restoreActiveDocument(previous, doc.id);
      }
    },
    { commandName: "Adjust Erase Selection" },
  );
}

/**
 * Shared tail for both erase entry points: export an outward-expanded crop of
 * the target document (`image`) and a black/white mask from `stencilLayerId`.
 */
async function captureFromStencilLayer(
  stencilLayerId: number,
  target: DocumentTargetSnapshot,
): Promise<CaptureEraseResult> {
  const initialDoc = resolveTargetDocument(target);
  const stencilLayerRef = initialDoc.layers.find((l) => l.id === stencilLayerId);
  if (!stencilLayerRef) throw new Error("Stencil layer not found");

  const bbox: Rect = {
    left: stencilLayerRef.bounds.left,
    top: stencilLayerRef.bounds.top,
    width: stencilLayerRef.bounds.width,
    height: stencilLayerRef.bounds.height,
  };
  if (bbox.width <= 0 || bbox.height <= 0) {
    throw new Error("erase_no_paint");
  }

  const pinnedSnapshot: DocumentTargetSnapshot = {
    documentId: initialDoc.id,
    width: target.width ?? initialDoc.width,
    height: target.height ?? initialDoc.height,
  };

  const region = computeExpandedRegion(
    bbox,
    { width: pinnedSnapshot.width!, height: pinnedSnapshot.height! },
    { ratioPresets: isAdjustRatioEnabled() ? getRatioPresets() : null },
  );

  if (typeof imaging?.getPixels === "function") {
    try {
      const clamped = clampToMaxPixels(
        region.width,
        region.height,
        MAX_ERASE_PIXELS,
      );
      const regionBounds = {
        left: region.left,
        top: region.top,
        right: region.left + region.width,
        bottom: region.top + region.height,
        width: region.width,
        height: region.height,
      };
      let revealMask: EraseRevealMask | null = null;
      let pixelRead: RawImagingPixelRead | null = null;

      await core.executeAsModal(
        async (executionContext) => {
          let doc: PsDoc;
          try {
            doc = resolveTargetDocument(pinnedSnapshot);
          } catch (err) {
            throw new DocumentIdentityError(err);
          }
          const previous = app.activeDocument;
          if (app.activeDocument?.id !== doc.id) {
            app.activeDocument = doc;
          }
          const hostControl = executionContext?.hostControl as any;
          let suspensionID: any = null;
          if (hostControl) {
            suspensionID = await hostControl.suspendHistory({
              documentID: doc.id,
              name: "Capture Erase Inputs",
            });
          }

          try {
            const initialStencilLayer = doc.layers.find(
              (l) => l.id === stencilLayerId,
            );
            if (!initialStencilLayer) {
              throw new DocumentIdentityError("Stencil layer missing");
            }
            try {
              revealMask = await captureRevealMaskFromStencil(
                doc,
                initialStencilLayer,
                bbox,
                pinnedSnapshot.width!,
                pinnedSnapshot.height!,
              );
            } catch (maskErr) {
              if (
                maskErr instanceof Error &&
                maskErr.message === "erase_no_paint"
              ) {
                throw new DocumentIdentityError("erase_no_paint");
              }
              throw maskErr;
            }

            // Ensure the stencil layer stays hidden while sampling the composite;
            // suspendHistory rollback restores prior state without cropping or flattening.
            if (initialStencilLayer.visible) {
              initialStencilLayer.visible = false;
            }

            const result = await imaging.getPixels({
              documentID: doc.id,
              sourceBounds: {
                left: regionBounds.left,
                top: regionBounds.top,
                right: regionBounds.right,
                bottom: regionBounds.bottom,
              },
              targetSize: clamped,
              colorSpace: "RGB",
              colorProfile: STANDARD_SRGB_PROFILE,
              componentSize: 8,
              applyAlpha: true,
            });
            const imageData = result?.imageData;
            if (imageData) {
              try {
                if (imageData.width > 0 && imageData.height > 0) {
                  const raw = await imageData.getData({
                    chunky: true,
                    fullRange: true,
                  });
                  pixelRead = {
                    width: imageData.width,
                    height: imageData.height,
                    components: imageData.components,
                    data: copyTypedPixelData(raw),
                    sourceBounds: result.sourceBounds ?? {
                      left: regionBounds.left,
                      top: regionBounds.top,
                      right: regionBounds.right,
                      bottom: regionBounds.bottom,
                    },
                    level: result.level ?? 0,
                  };
                }
              } finally {
                await imageData.dispose?.();
              }
            }
          } finally {
            if (suspensionID !== null && hostControl) {
              await hostControl.resumeHistory(suspensionID, false);
            }
            restoreActiveDocument(previous, doc.id);
          }
        },
        { commandName: "Capture Erase Inputs" },
      );

      if (!revealMask) {
        throw new DocumentIdentityError("Failed to capture erase reveal mask");
      }
      const rgb = restoreRgbToWhiteCanvas(
        pixelRead,
        regionBounds,
        clamped.width,
        clamped.height,
      );
      const image = uint8ArrayToDataUrl(
        encodeJpeg(rgb, clamped.width, clamped.height, 92, 3),
        "image/jpeg",
      );
      const maskGray = projectRevealMaskToCrop(
        revealMask,
        regionBounds,
        clamped,
      );
      const mask = uint8ArrayToDataUrl(
        encodeCompressedPng(maskGray, clamped.width, clamped.height, 1),
        "image/png",
      );
      return { image, mask, region, stencilLayerId, revealMask };
    } catch (error) {
      if (error instanceof DocumentIdentityError) {
        throw new Error(error.message);
      }
      console.warn(
        "[Erase] Imaging API capture unavailable, falling back to legacy crop:",
        error,
      );
    }
  }

  const tempFolder = await fs.getTemporaryFolder();
  const imageFile = await tempFolder.createFile(`erase_img_${Date.now()}.jpg`, {
    overwrite: true,
  });
  const maskFile = await tempFolder.createFile(`erase_mask_${Date.now()}.png`, {
    overwrite: true,
  });

  let revealMask: EraseRevealMask | null = null;
  try {
    await core.executeAsModal(
      async (executionContext) => {
        const doc = resolveTargetDocument(pinnedSnapshot);
        const previous = app.activeDocument;
        if (app.activeDocument?.id !== doc.id) {
          app.activeDocument = doc;
        }
        const hostControl = executionContext?.hostControl as any;
        let suspensionID: any = null;
        if (hostControl) {
          suspensionID = await hostControl.suspendHistory({
            documentID: doc.id,
            name: "Capture Erase Inputs",
          });
        }

        try {
          const initialStencilLayer = doc.layers.find(
            (l) => l.id === stencilLayerId,
          );
          if (!initialStencilLayer) throw new Error("Stencil layer missing");
          revealMask = await captureRevealMaskFromStencil(
            doc,
            initialStencilLayer,
            bbox,
            pinnedSnapshot.width!,
            pinnedSnapshot.height!,
          );

          await doc.crop({
            left: region.left,
            top: region.top,
            right: region.left + region.width,
            bottom: region.top + region.height,
          } as any);

          const clamped = clampToMaxPixels(doc.width, doc.height, MAX_ERASE_PIXELS);
          if (clamped.width !== doc.width || clamped.height !== doc.height) {
            await doc.resizeImage(clamped.width, clamped.height);
          }

          const originalLayers: PsLayer[] = doc.layers.filter(
            (l) => l.id !== stencilLayerId,
          );
          const originalVisibility = snapshotVisibility(originalLayers);
          const stencilLayer = doc.layers.find((l) => l.id === stencilLayerId);
          if (!stencilLayer) throw new Error("Stencil layer missing");

          // ---- mask: black canvas, white where the user painted ----
          await doc.selection.load(stencilLayer);
          const maskLayer = await doc.createPixelLayer({ name: "erase_mask_bw" });
          if (!maskLayer) throw new Error("Failed to create mask layer");
          await doc.selection.selectAll();
          await fillActiveLayer("black");
          await doc.selection.load(stencilLayer);
          await fillActiveLayer("white");
          await doc.selection.deselect();

          for (const l of originalLayers) l.visible = false;
          maskLayer.visible = true;
          const mergeMaskRes = await action.batchPlay(
            [{ _obj: "mergeVisible", duplicate: true, _isCommand: true }],
            { synchronousExecution: true },
          );
          if (Array.isArray(mergeMaskRes) && mergeMaskRes.length > 0) {
            assertBatchPlaySucceeded(mergeMaskRes, {
              fallbackMessage: "Failed to merge erase mask layer",
            });
          }
          const maskMerged = doc.activeLayers[0] || null;
          await saveCompositeToFile(maskFile, "png");

          // ---- image: WYSIWYG visible layers ----
          restoreVisibility(originalLayers, originalVisibility);
          maskLayer.visible = false;
          if (maskMerged) maskMerged.visible = false;
          stencilLayer.visible = false;

          const mergeImgRes = await action.batchPlay(
            [{ _obj: "mergeVisible", duplicate: true, _isCommand: true }],
            { synchronousExecution: true },
          );
          if (Array.isArray(mergeImgRes) && mergeImgRes.length > 0) {
            assertBatchPlaySucceeded(mergeImgRes, {
              fallbackMessage: "Failed to merge erase image layers",
            });
          }
          await doc.flatten();
          try {
            if (typeof (doc as any).changeMode === "function" && constants?.ChangeMode?.RGB !== undefined) {
              await (doc as any).changeMode(constants.ChangeMode.RGB);
            }
            if (constants?.BitsPerChannelType?.EIGHT !== undefined && "bitsPerChannel" in (doc as any)) {
              (doc as any).bitsPerChannel = constants.BitsPerChannelType.EIGHT;
            }
            if (
              typeof (doc as any).convertProfile === "function" &&
              constants?.Intent?.RELATIVECOLORIMETRIC !== undefined
            ) {
              await (doc as any).convertProfile(
                STANDARD_SRGB_PROFILE,
                constants.Intent.RELATIVECOLORIMETRIC,
                true,
                true,
              );
            }
          } catch (profileErr) {
            console.warn(
              "[Erase] Legacy sRGB conversion skipped:",
              profileErr,
            );
          }
          await saveCompositeToFile(imageFile, "jpg");

          if (suspensionID !== null && hostControl) {
            await hostControl.resumeHistory(suspensionID, false);
          }
        } catch (innerError) {
          if (suspensionID !== null && hostControl) {
            await hostControl.resumeHistory(suspensionID, false);
          }
          throw innerError;
        } finally {
          restoreActiveDocument(previous, doc.id);
        }
      },
      { commandName: "Capture Erase Inputs" },
    );

    const [image, mask] = await Promise.all([
      readFileAsBase64(imageFile, "image/jpeg"),
      readFileAsBase64(maskFile, "image/png"),
    ]);

    if (!revealMask) {
      throw new Error("Failed to capture erase reveal mask");
    }
    return { image, mask, region, stencilLayerId, revealMask };
  } finally {
    try {
      await imageFile.delete();
    } catch (e) {
      console.warn("[Erase] Could not delete temp image file:", e);
    }
    try {
      await maskFile.delete();
    } catch (e) {
      console.warn("[Erase] Could not delete temp mask file:", e);
    }
  }
}

/**
 * Confirm step (drawing-mode path): snapshot the red layer's painted shape
 * into a hidden stencil layer strictly on the target document.
 */
export async function captureEraseInputs(
  redLayerId: number,
  eraseId: string,
  target?: number | DocumentTargetSnapshot,
): Promise<CaptureEraseResult> {
  const initialDoc = resolveTargetDocument(target);
  const normalized = normalizeDocumentTarget(target);
  const pinnedTarget: DocumentTargetSnapshot = {
    documentId: initialDoc.id,
    width: normalized?.width ?? initialDoc.width,
    height: normalized?.height ?? initialDoc.height,
  };

  let stencilLayerId = -1;
  await core.executeAsModal(
    async () => {
      const doc = resolveTargetDocument(pinnedTarget);
      const previous = app.activeDocument;
      if (app.activeDocument?.id !== doc.id) {
        app.activeDocument = doc;
      }
      try {
        const redLayer = doc.layers.find((l) => l.id === redLayerId);
        if (!redLayer) throw new Error("Erase mask layer not found");
        if (redLayer.bounds.width <= 0 || redLayer.bounds.height <= 0) {
          throw new Error("erase_no_paint");
        }
        const stencil = await redLayer.duplicate();
        if (!stencil) throw new Error("Failed to snapshot erase mask");
        stencil.name = `__erase_stencil_${eraseId}__`;
        stencil.visible = false;
        stencilLayerId = stencil.id;
        await redLayer.delete();
      } finally {
        restoreActiveDocument(previous, doc.id);
      }
    },
    { commandName: "Confirm Erase Mask" },
  );

  try {
    return await captureFromStencilLayer(stencilLayerId, pinnedTarget);
  } catch (error) {
    await deleteLayerIfExists(stencilLayerId, pinnedTarget.documentId).catch(
      () => undefined,
    );
    throw error;
  }
}

/**
 * Confirm step (existing-selection path): builds the stencil straight from
 * the target document's current selection.
 */
export async function captureEraseInputsFromSelection(
  eraseId: string,
  target?: number | DocumentTargetSnapshot,
): Promise<CaptureEraseResult> {
  const initialDoc = resolveTargetDocument(target);
  const normalized = normalizeDocumentTarget(target);
  const pinnedTarget: DocumentTargetSnapshot = {
    documentId: initialDoc.id,
    width: normalized?.width ?? initialDoc.width,
    height: normalized?.height ?? initialDoc.height,
  };
  const stencilLayerId = await createStencilFromSelection(eraseId, pinnedTarget);
  try {
    return await captureFromStencilLayer(stencilLayerId, pinnedTarget);
  } catch (error) {
    await deleteLayerIfExists(stencilLayerId, pinnedTarget.documentId).catch(
      () => undefined,
    );
    throw error;
  }
}
