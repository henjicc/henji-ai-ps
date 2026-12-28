import type { ChangeMaskResult } from "../../core/registration";
import type { SelectionBounds } from "../queries/selection";
import { action, app, core, imaging } from "../host";

function upscaleMask(
  source: ChangeMaskResult,
  targetWidth: number,
  targetHeight: number,
): Uint8Array {
  const nativeUpscale = (
    globalThis as {
      __NATIVE__?: {
        upscaleMask?: (
          m: Uint8Array,
          sw: number,
          sh: number,
          dw: number,
          dh: number,
        ) => Uint8Array | null;
      };
    }
  ).__NATIVE__?.upscaleMask;
  if (typeof nativeUpscale === "function") {
    const fast = nativeUpscale(
      source.data,
      source.width,
      source.height,
      targetWidth,
      targetHeight,
    );
    if (fast && fast.byteLength === targetWidth * targetHeight) {
      return fast;
    }
  }
  const output = new Uint8Array(targetWidth * targetHeight);
  for (let y = 0; y < targetHeight; y++) {
    const sourceY =
      targetHeight === 1 ? 0 : (y * (source.height - 1)) / (targetHeight - 1);
    const y0 = Math.floor(sourceY);
    const y1 = Math.min(source.height - 1, y0 + 1);
    const fy = sourceY - y0;
    for (let x = 0; x < targetWidth; x++) {
      const sourceX =
        targetWidth === 1 ? 0 : (x * (source.width - 1)) / (targetWidth - 1);
      const x0 = Math.floor(sourceX);
      const x1 = Math.min(source.width - 1, x0 + 1);
      const fx = sourceX - x0;
      const top =
        source.data[y0 * source.width + x0] * (1 - fx) +
        source.data[y0 * source.width + x1] * fx;
      const bottom =
        source.data[y1 * source.width + x0] * (1 - fx) +
        source.data[y1 * source.width + x1] * fx;
      output[y * targetWidth + x] = Math.round(top * (1 - fy) + bottom * fy);
    }
  }
  return output;
}

async function selectLayer(layerId: number): Promise<void> {
  await action.batchPlay(
    [
      {
        _obj: "select",
        _target: [{ _ref: "layer", _id: layerId }],
        makeVisible: false,
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );
}

/** Replace the target layer's user mask with an upscaled grayscale change map. */
export async function applyAutomaticChangeMask(
  layerId: number,
  region: SelectionBounds,
  mask: ChangeMaskResult,
  targetDocumentId: number,
  featherRadius = 0,
): Promise<void> {
  const doc = app.documents.find(
    (candidate) => candidate.id === targetDocumentId,
  );
  if (!doc) throw new Error("Target document is not open");
  if (!mask.diagnostics.reliable) {
    throw new Error(
      `Automatic mask is not reliable: ${mask.diagnostics.fallbackReason ?? "unknown"}`,
    );
  }
  const width = Math.max(1, Math.round(region.width));
  const height = Math.max(1, Math.round(region.height));
  const pixels = upscaleMask(mask, width, height);
  const imageData = await imaging.createImageDataFromBuffer(pixels, {
    width,
    height,
    components: 1,
    chunky: false,
    colorSpace: "Grayscale",
    colorProfile: "Gray Gamma 2.2",
  });
  try {
    await core.executeAsModal(
      async () => {
        if (app.activeDocument?.id !== doc.id) app.activeDocument = doc;
        await selectLayer(layerId);
        const descriptor = await action.batchPlay(
          [
            {
              _obj: "get",
              _target: [{ _ref: "layer", _id: layerId }],
              _options: { dialogOptions: "dontDisplay" },
            },
          ],
          { synchronousExecution: true },
        );
        if (descriptor?.[0]?.hasUserMask) {
          await action.batchPlay(
            [
              {
                _obj: "delete",
                _target: [
                  { _ref: "channel", _enum: "channel", _value: "mask" },
                ],
                apply: false,
                _isCommand: true,
              },
            ],
            { synchronousExecution: true },
          );
        }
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
        await imaging.putLayerMask({
          documentID: doc.id,
          layerID: layerId,
          kind: "user",
          imageData,
          replace: false,
          targetBounds: {
            left: Math.round(region.left),
            top: Math.round(region.top),
            width,
            height,
          },
          commandName: "Apply Automatic Change Mask",
        });
        if (featherRadius > 0) {
          await action.batchPlay(
            [
              {
                _obj: "set",
                _target: [
                  { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
                ],
                to: {
                  _obj: "layer",
                  userMaskFeather: {
                    _unit: "pixelsUnit",
                    _value: featherRadius,
                  },
                },
                _isCommand: true,
              },
            ],
            { synchronousExecution: true },
          );
        }
        // Clear marching ants consistently once the automatic change mask is placed on current canvas.
        await action
          .batchPlay(
            [
              {
                _obj: "set",
                _target: [{ _ref: "channel", _property: "selection" }],
                to: { _enum: "ordinal", _value: "none" },
                _isCommand: true,
              },
            ],
            { synchronousExecution: true },
          )
          .catch(() => {});
      },
      { commandName: "Apply Automatic Change Mask" },
    );
  } finally {
    await imageData.dispose();
  }
}
