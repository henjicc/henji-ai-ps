import { app, core, action, fs, formats } from "../host";
import { arrayBufferToBase64 } from "../../shared/utils";
import { clampToMaxPixels } from "../../shared/utils/size";
import { computeExpandedRegion, type Rect } from "../../tools/erase/geometry";
import { isAdjustRatioEnabled, getRatioPresets } from "../../infrastructure/storage";

/* eslint-disable @typescript-eslint/no-explicit-any */

type PsDoc = NonNullable<typeof app.activeDocument>;
type PsLayer = PsDoc["layers"][number];

// Mirrors the safe pixel cap already used for selection capture
// (`getSelectionBase64`), applied once after cropping so the image and mask
// exports always share identical dimensions.
const MAX_ERASE_PIXELS = 36000000;

function getDocumentById(documentId?: number): PsDoc | null {
  if (!documentId) return app.activeDocument || null;
  return app.documents.find((doc) => doc.id === documentId) || null;
}

/** Snapshot each layer's current visibility, to be restored later via
 *  `restoreVisibility` — layer creation/fill has been observed to perturb
 *  sibling layers' visibility in some documents, so every entry point that
 *  creates a helper layer guards against it explicitly rather than trusting
 *  it to be side-effect-free. */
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
 * switching to the paintbrush + red foreground regardless of what the user
 * had selected — and snapshotting that prior tool/color so it can be
 * restored on confirm or cancel (see `restorePreviousToolState`).
 */
export async function enterEraseMode(layerName: string): Promise<EraseModeEntry> {
  let layerId: number | null = null;
  let prevForegroundColor: PsSolidColor | null = null;
  let prevToolId: string | null = null;

  await core.executeAsModal(
    async () => {
      const doc = app.activeDocument;
      if (!doc) throw new Error("No active document");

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

/** Delete a layer if it still exists (best-effort; used to discard the red
 *  paint layer on cancel, and the stencil layer on fail/cancel/discard). */
export async function deleteLayerIfExists(
  layerId: number,
  targetDocumentId?: number,
): Promise<void> {
  await core.executeAsModal(
    async () => {
      const doc = getDocumentById(targetDocumentId);
      if (!doc) return;
      const layer = doc.layers.find((l) => l.id === layerId);
      if (layer) await layer.delete();
    },
    { commandName: "Discard Erase Layer" },
  );
}

async function fillActiveLayer(color: "black" | "white"): Promise<void> {
  await action.batchPlay(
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

  await action.batchPlay(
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
}

/**
 * Create a hidden stencil layer whose alpha matches the document's current
 * selection (used by the "使用现有选区" entry point, which skips drawing mode
 * entirely). Throws "erase_no_selection" when there's no active selection.
 */
export async function createStencilFromSelection(eraseId: string): Promise<number> {
  let layerId: number | null = null;

  await core.executeAsModal(
    async () => {
      const doc = app.activeDocument;
      if (!doc) throw new Error("No active document");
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
    },
    { commandName: "Create Erase Stencil From Selection" },
  );

  if (layerId === null) throw new Error("Failed to create stencil layer");
  return layerId;
}

/**
 * Recompute the live selection from an immutable base snapshot (from
 * `createStencilFromSelection`) using a fixed pipeline: signed size (positive
 * = expand, negative = contract, 0 = no-op), then smooth. Always reloads from
 * the base rather than the current live selection, so the order the user
 * touches the sliders never matters and dragging one back to 0 cleanly drops
 * that step instead of compounding drift from repeated passes — and moving
 * the size slider always re-applies smooth on top of the *new* size, never
 * the other way around.
 */
export async function applySelectionAdjustment(
  baseLayerId: number,
  size: number,
  smooth: number,
): Promise<void> {
  await core.executeAsModal(
    async () => {
      const doc = app.activeDocument;
      if (!doc) throw new Error("No active document");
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
    },
    { commandName: "Adjust Erase Selection" },
  );
}

/**
 * Shared tail for both erase entry points: given a stencil layer whose alpha
 * is the desired mask shape, export an outward-expanded crop of the canvas
 * (`image`) and a same-sized black/white rendition of that shape (`mask`).
 * All destructive steps (crop/resize/fills/flatten) happen inside a single
 * suspended-history scope and are rolled back before returning, so only the
 * stencil layer itself remains in the document afterward.
 */
async function captureFromStencilLayer(stencilLayerId: number): Promise<CaptureEraseResult> {
  const doc = app.activeDocument;
  if (!doc) throw new Error("No active document");

  const stencilLayerRef = doc.layers.find((l) => l.id === stencilLayerId);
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

  const region = computeExpandedRegion(
    bbox,
    { width: doc.width, height: doc.height },
    { ratioPresets: isAdjustRatioEnabled() ? getRatioPresets() : null },
  );

  const tempFolder = await fs.getTemporaryFolder();
  const imageFile = await tempFolder.createFile(`erase_img_${Date.now()}.jpg`, {
    overwrite: true,
  });
  const maskFile = await tempFolder.createFile(`erase_mask_${Date.now()}.png`, {
    overwrite: true,
  });

  try {
    await core.executeAsModal(
      async (executionContext) => {
        const hostControl = executionContext?.hostControl as any;
        let suspensionID: any = null;
        if (hostControl) {
          suspensionID = await hostControl.suspendHistory({
            documentID: doc.id,
            name: "Capture Erase Inputs",
          });
        }

        try {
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

          // Snapshot the real content layers (and their *actual* visibility,
          // since Photoshop doesn't track `layer.visible` toggles in the
          // history system — suspendHistory's rollback below won't undo
          // them, so we must restore each layer's own state ourselves
          // instead of assuming "show everything" is correct) *before*
          // creating the mask helper layer, so hiding/restoring them never
          // touches it.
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
          await action.batchPlay(
            [{ _obj: "mergeVisible", duplicate: true, _isCommand: true }],
            { synchronousExecution: true },
          );
          const maskMerged = doc.activeLayers[0] || null;
          await saveCompositeToFile(maskFile, "png");

          // ---- image: exactly what was visible before we started (WYSIWYG)
          // — restore each layer's own prior visibility, not "show all". ----
          restoreVisibility(originalLayers, originalVisibility);
          maskLayer.visible = false;
          if (maskMerged) maskMerged.visible = false;
          stencilLayer.visible = false;

          await action.batchPlay(
            [{ _obj: "mergeVisible", duplicate: true, _isCommand: true }],
            { synchronousExecution: true },
          );
          await doc.flatten();
          await saveCompositeToFile(imageFile, "jpg");

          if (suspensionID !== null && hostControl) {
            await hostControl.resumeHistory(suspensionID, false);
          }
        } catch (innerError) {
          if (suspensionID !== null && hostControl) {
            await hostControl.resumeHistory(suspensionID, false);
          }
          throw innerError;
        }
      },
      { commandName: "Capture Erase Inputs" },
    );

    const [image, mask] = await Promise.all([
      readFileAsBase64(imageFile, "image/jpeg"),
      readFileAsBase64(maskFile, "image/png"),
    ]);

    return { image, mask, region, stencilLayerId };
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
 * into a hidden stencil layer (kept around for the backfill mask, since the
 * red layer must be deleted immediately), then delegate to
 * `captureFromStencilLayer` for the actual image/mask export.
 */
export async function captureEraseInputs(
  redLayerId: number,
  eraseId: string,
): Promise<CaptureEraseResult> {
  const doc = app.activeDocument;
  if (!doc) throw new Error("No active document");

  const redLayer = doc.layers.find((l) => l.id === redLayerId);
  if (!redLayer) throw new Error("Erase mask layer not found");
  if (redLayer.bounds.width <= 0 || redLayer.bounds.height <= 0) {
    throw new Error("erase_no_paint");
  }

  let stencilLayerId = -1;
  await core.executeAsModal(
    async () => {
      const stencil = await redLayer.duplicate();
      if (!stencil) throw new Error("Failed to snapshot erase mask");
      stencil.name = `__erase_stencil_${eraseId}__`;
      stencil.visible = false;
      stencilLayerId = stencil.id;
      await redLayer.delete();
    },
    { commandName: "Confirm Erase Mask" },
  );

  try {
    return await captureFromStencilLayer(stencilLayerId);
  } catch (error) {
    await deleteLayerIfExists(stencilLayerId, doc.id).catch(() => undefined);
    throw error;
  }
}

/**
 * Confirm step (existing-selection path): builds the stencil straight from
 * the document's current selection — no red layer, no drawing mode at all.
 */
export async function captureEraseInputsFromSelection(
  eraseId: string,
): Promise<CaptureEraseResult> {
  const documentId = app.activeDocument?.id;
  const stencilLayerId = await createStencilFromSelection(eraseId);
  try {
    return await captureFromStencilLayer(stencilLayerId);
  } catch (error) {
    await deleteLayerIfExists(stencilLayerId, documentId).catch(() => undefined);
    throw error;
  }
}
