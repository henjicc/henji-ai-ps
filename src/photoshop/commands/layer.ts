import { app, core, action, fs, formats } from "../host";
import { base64ToArrayBuffer } from "../../shared/utils";
import { getLayerColor } from "../../infrastructure/storage";
import type { SelectionBounds } from "../queries/selection";

type PsDoc = NonNullable<typeof app.activeDocument>;
type LayerBoundsLike = {
  bounds: { left: number; right: number; top: number; bottom: number };
};
type Region = Pick<SelectionBounds, "left" | "top" | "width" | "height">;
export type MaskMode = "selection" | "hidden" | "none";

function getDocumentById(documentId?: number): PsDoc | null {
  if (!documentId) return app.activeDocument || null;
  return app.documents.find((doc) => doc.id === documentId) || null;
}

type BatchPlayCommand = { _obj: string; [k: string]: unknown };

// Erase masks come from a freehand painted shape (not a placed image's own
// rectangular bounds), so the mask source is expanded outward by a small
// fraction of its own size before feathering — see `applyRevealMaskFromLayer`.
const ERASE_MASK_EXPAND_RATIO = 0.08;
const ERASE_MASK_EXPAND_MIN = 4;
const ERASE_MASK_EXPAND_MAX = 50;

/** "Make reveal-selection mask" + optional feather, assuming the desired
 *  selection is already active. Shared tail for `applySelectionMask`
 *  (selection contracted first, softening a clean rectangle) and the erase
 *  reveal mask (selection expanded first instead, see below). */
function buildMaskAndFeatherCommands(featherRadius?: number): BatchPlayCommand[] {
  const commands: BatchPlayCommand[] = [
    {
      _obj: "make",
      new: { _class: "channel" },
      at: { _ref: "channel", _enum: "channel", _value: "mask" },
      using: { _enum: "userMaskEnabled", _value: "revealSelection" },
      _isCommand: true,
    },
  ];

  if (featherRadius && featherRadius > 0) {
    commands.push({
      _obj: "set",
      _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
      to: {
        _obj: "layer",
        userMaskFeather: { _unit: "pixelsUnit", _value: featherRadius },
      },
      _isCommand: true,
    });
  }

  return commands;
}

async function applySelectionMask(featherRadius?: number): Promise<void> {
  const commands: BatchPlayCommand[] = [
    {
      _obj: "set",
      _target: [{ _ref: "channel", _property: "selection" }],
      to: { _ref: "channel", _enum: "channel", _value: "transparencyEnum" },
      _isCommand: true,
    },
  ];

  if (featherRadius && featherRadius > 0) {
    commands.push({
      _obj: "contract",
      by: { _unit: "pixelsUnit", _value: featherRadius * 2 },
      selectionModifyEffectAtCanvasBounds: false,
      _isCommand: true,
    });
  }

  commands.push(...buildMaskAndFeatherCommands(featherRadius));

  await action.batchPlay(commands, { synchronousExecution: true });
}

/** Reveal-selection mask sourced from a *different* layer's painted shape
 *  (the erase stencil), instead of the placed layer's own transparency.
 *  Expands the selection outward a little before feathering — unlike
 *  `applySelectionMask`'s contract — so the erase result fully covers what
 *  the user painted instead of leaving a sliver of unprocessed pixels right
 *  at the brush edge; the feather then softens the outer boundary. Deletes
 *  the source layer afterward — its only purpose is supplying this mask. */
async function applyRevealMaskFromLayer(
  doc: PsDoc,
  sourceLayerId: number,
  featherRadius?: number,
): Promise<void> {
  const sourceLayer = doc.layers.find((l) => l.id === sourceLayerId);
  if (!sourceLayer) {
    console.warn(
      `[Layer] Reveal-source layer ${sourceLayerId} not found, skipping mask`,
    );
    return;
  }

  await doc.selection.load(sourceLayer);

  const bounds = sourceLayer.bounds;
  const strokeSize = Math.max(bounds.width, bounds.height);
  const expandPixels = Math.min(
    ERASE_MASK_EXPAND_MAX,
    Math.max(ERASE_MASK_EXPAND_MIN, Math.round(strokeSize * ERASE_MASK_EXPAND_RATIO)),
  );
  await doc.selection.expand(expandPixels, false);

  await action.batchPlay(buildMaskAndFeatherCommands(featherRadius), {
    synchronousExecution: true,
  });
  sourceLayer.delete();
}

async function activateBrushWithWhiteForeground(): Promise<void> {
  await action.batchPlay(
    [
      {
        _obj: "set",
        _target: [{ _ref: "application", _property: "foregroundColor" }],
        to: { _obj: "RGBColor", red: 255, grain: 255, blue: 255 },
        _isCommand: true,
      },
      {
        _obj: "select",
        _target: [{ _ref: "paintbrushTool" }],
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );
}

async function applyHiddenMask(): Promise<void> {
  await action.batchPlay(
    [
      {
        _obj: "make",
        new: { _class: "channel" },
        at: { _ref: "channel", _enum: "channel", _value: "mask" },
        using: { _enum: "userMaskEnabled", _value: "hideAll" },
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );

  await activateBrushWithWhiteForeground();
}

/** Center a layer within a region using its (post-scale) bounds. */
async function centerLayerToRegion(
  layer: LayerBoundsLike,
  region: Region,
): Promise<void> {
  const layerBounds = layer.bounds;
  const layerWidth = layerBounds.right - layerBounds.left;
  const layerHeight = layerBounds.bottom - layerBounds.top;

  const regionCenterX = region.left + region.width / 2;
  const regionCenterY = region.top + region.height / 2;

  const layerCenterX = layerBounds.left + layerWidth / 2;
  const layerCenterY = layerBounds.top + layerHeight / 2;

  const offsetX = regionCenterX - layerCenterX;
  const offsetY = regionCenterY - layerCenterY;

  console.log(
    `[Layer] Centering: offset (${offsetX.toFixed(2)}, ${offsetY.toFixed(2)})`,
  );

  await action.batchPlay(
    [
      {
        _obj: "move",
        _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
        to: {
          _obj: "offset",
          horizontal: { _unit: "pixelsUnit", _value: offsetX },
          vertical: { _unit: "pixelsUnit", _value: offsetY },
        },
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );
}

/** Scale a layer to cover a region, then center it. */
async function resizeLayerToRegion(
  layer: LayerBoundsLike,
  region: Region,
): Promise<void> {
  const layerBounds = layer.bounds;
  const layerWidth = layerBounds.right - layerBounds.left;
  const layerHeight = layerBounds.bottom - layerBounds.top;

  console.log(
    `[Layer] Region: ${region.width}x${region.height}, Layer: ${layerWidth}x${layerHeight}`,
  );

  const regionRatio = region.width / region.height;
  const layerRatio = layerWidth / layerHeight;

  let scale: number;
  if (regionRatio > layerRatio) {
    scale = (region.width / layerWidth) * 100;
  } else {
    scale = (region.height / layerHeight) * 100;
  }

  console.log(`[Layer] Scaling by: ${scale.toFixed(2)}%`);

  await action.batchPlay(
    [
      {
        _obj: "transform",
        _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
        freeTransformCenterState: {
          _enum: "quadCenterState",
          _value: "QCSAverage",
        },
        width: { _unit: "percentUnit", _value: scale },
        height: { _unit: "percentUnit", _value: scale },
        interfaceIconFrameDimmed: {
          _enum: "interpolationType",
          _value: "bicubicSmoother",
        },
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );

  await centerLayerToRegion(layer, region);
}

/**
 * Place a generated image as a new layer, scaled/centered into the selection.
 * Returns the created layer id (or null).
 */
export async function placeImageToSelection(
  imageUrl: string,
  selectionBounds: Region | null,
  layerName?: string,
  featherRadius?: number,
  targetDocumentId?: number,
  maskMode: MaskMode = "selection",
  /** When set, overrides `maskMode`: reveal-mask sourced from this layer's
   *  painted shape (the erase stencil) instead of the placed layer itself. */
  revealFromLayerId?: number | null,
): Promise<number | null> {
  if (!imageUrl) {
    throw new Error("placeImageToSelection received undefined imageUrl");
  }
  console.log(
    "placeImageToSelection called with:",
    typeof imageUrl,
    String(imageUrl).substring(0, 50) + "...",
  );

  const tempFolder = await fs.getTemporaryFolder();
  const tempFileName = `gen_${Date.now()}.png`;
  const tempFile = await tempFolder.createFile(tempFileName, {
    overwrite: true,
  });
  let createdLayerId: number | null = null;

  try {
    if (imageUrl.startsWith("http")) {
      const response = await fetch(imageUrl);
      const buffer = await response.arrayBuffer();
      await tempFile.write(buffer, { format: formats.binary });
    } else {
      let b64 = imageUrl;
      if (imageUrl.startsWith("data:")) {
        b64 = imageUrl.split(",")[1];
      }
      const buffer = base64ToArrayBuffer(b64);
      await tempFile.write(buffer, { format: formats.binary });
    }

    await core.executeAsModal(
      async (executionContext) => {
        const doc = getDocumentById(targetDocumentId);
        if (!doc) throw new Error("No active document");
        if (app.activeDocument?.id !== doc.id) {
          app.activeDocument = doc;
        }

        // The runtime suspendHistory/resumeHistory API takes a numeric id and a
        // commit flag; the bundled types model it differently, so use a cast.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const hostControl = executionContext?.hostControl as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let suspensionID: any = null;
        if (hostControl) {
          suspensionID = await hostControl.suspendHistory({
            documentID: doc.id,
            name: "Place Generated Image",
          });
        }

        try {
          const fileToken = fs.createSessionToken(tempFile);

          await action.batchPlay(
            [
              {
                _obj: "placeEvent",
                null: { _path: fileToken, _kind: "local" },
                freeTransformCenterState: {
                  _enum: "quadCenterState",
                  _value: "QCSAverage",
                },
                _isCommand: true,
              },
            ],
            { synchronousExecution: true },
          );

          const newLayer = doc.activeLayers[0];
          if (!newLayer) {
            throw new Error("Failed to get the newly created layer");
          }

          const finalName = layerName
            ? layerName.substring(0, 600).trim()
            : `AI_Gen_${Date.now()}`;
          newLayer.name = finalName;
          console.log(`[Layer] Created layer: ${newLayer.name}`);
          createdLayerId = newLayer.id;

          const layerColor = getLayerColor();
          if (layerColor && layerColor !== "none") {
            await action.batchPlay(
              [
                {
                  _obj: "set",
                  _target: [
                    { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
                  ],
                  to: {
                    _obj: "layer",
                    color: { _enum: "color", _value: layerColor },
                  },
                  _isCommand: true,
                },
              ],
              { synchronousExecution: true },
            );
            console.log(`[Layer] Set color: ${layerColor}`);
          }

          if (selectionBounds) {
            await resizeLayerToRegion(newLayer, selectionBounds);
          }

          if (revealFromLayerId != null) {
            await applyRevealMaskFromLayer(doc, revealFromLayerId, featherRadius);
          } else if (maskMode === "selection") {
            await applySelectionMask(featherRadius);
          } else if (maskMode === "hidden") {
            await applyHiddenMask();
          }

          if (suspensionID !== null && hostControl) {
            await hostControl.resumeHistory(suspensionID, true);
          }
        } catch (innerError) {
          if (suspensionID !== null && hostControl) {
            await hostControl.resumeHistory(suspensionID, false);
          }
          throw innerError;
        }
      },
      { commandName: "Place Generated Image" },
    );
  } finally {
    try {
      await tempFile.delete();
    } catch (e) {
      console.warn("Could not delete temp file:", e);
    }
    // Preserves original behavior: returns the layer id from finally.
    // eslint-disable-next-line no-unsafe-finally
    return createdLayerId;
  }
}

/**
 * Replace an existing layer's content with a new image (creates new, deletes old).
 */
export async function replaceLayerContent(
  layerId: number,
  imageUrl: string,
  selectionBounds: Region | null,
  layerName?: string,
  featherRadius?: number,
  targetDocumentId?: number,
  maskMode: MaskMode = "selection",
): Promise<number | null> {
  const doc = getDocumentById(targetDocumentId);
  if (!doc) {
    console.warn("[replaceLayerContent] No active document");
    return null;
  }

  if (app.activeDocument?.id !== doc.id) {
    app.activeDocument = doc;
  }

  const oldLayer = doc.layers.find((l) => l.id === layerId);
  if (!oldLayer) {
    console.warn(
      `[replaceLayerContent] Layer with ID ${layerId} not found, creating new layer`,
    );
    return await placeImageToSelection(
      imageUrl,
      selectionBounds,
      layerName,
      featherRadius,
      targetDocumentId,
      maskMode,
    );
  }

  console.log(
    `[replaceLayerContent] Replacing layer: ${oldLayer.name} (ID: ${layerId})`,
  );

  const newLayerId = await placeImageToSelection(
    imageUrl,
    selectionBounds,
    layerName,
    featherRadius,
    targetDocumentId,
    maskMode,
  );

  try {
    await core.executeAsModal(
      async () => {
        const layerToDelete = doc.layers.find((l) => l.id === layerId);
        if (layerToDelete) {
          await layerToDelete.delete();
          console.log(`[replaceLayerContent] Deleted old layer ID: ${layerId}`);
        }
      },
      { commandName: "Delete Old Layer" },
    );
  } catch (e) {
    console.warn("[replaceLayerContent] Could not delete old layer:", e);
  }

  return newLayerId;
}

/** Whether a layer with the given id exists in the (target) document. */
export function layerExists(layerId: number, targetDocumentId?: number): boolean {
  const doc = getDocumentById(targetDocumentId);
  if (!doc || !layerId) return false;
  return doc.layers.some((l) => l.id === layerId);
}
