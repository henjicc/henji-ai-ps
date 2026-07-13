import type { PhotometricModel } from "../../core/registration";
import { buildAffineCurvePoints } from "../../core/registration";
import { action, app } from "../host";
import { runInModal } from "../modal";

type BatchPlayCommand = { _obj: string; [key: string]: unknown };

function documentById(documentId: number) {
  return app.documents.find((document) => document.id === documentId) ?? null;
}

function curveAdjustment(
  channel: "composite" | "red" | "green" | "blue",
  gain: number,
  bias: number,
) {
  return {
    _obj: "curvesAdjustment",
    channel: { _ref: "channel", _enum: "channel", _value: channel },
    curve: buildAffineCurvePoints(gain, bias).map((point) => ({
      _obj: "paint",
      horizontal: point.input,
      vertical: point.output,
    })),
  };
}

function adjustmentDescriptors(model: PhotometricModel) {
  if (model.kind === "luminance") {
    return [
      curveAdjustment("composite", model.brightnessGain, model.brightnessBias),
    ];
  }
  return (["red", "green", "blue"] as const).map((channel, index) =>
    curveAdjustment(channel, model.gains[index], model.biases[index]),
  );
}

/** Create a non-destructive Curves adjustment clipped to the generated Smart
 * Object. Curves directly represent the validated affine mapping; Camera Raw
 * sliders would introduce a second, version-dependent approximation. */
export async function applyPhotometricAdjustment(
  layerId: number,
  model: PhotometricModel,
  documentId: number,
  force = false,
): Promise<number | null> {
  if ((!model.accepted && !force) || model.kind === "identity") return null;
  const document = documentById(documentId);
  if (!document) throw new Error("Target document is not open");
  return runInModal("Apply AI Color Alignment", async () => {
    if (app.activeDocument?.id !== document.id) app.activeDocument = document;
    const commands: BatchPlayCommand[] = [
      {
        _obj: "select",
        _target: [{ _ref: "layer", _id: layerId }],
        makeVisible: false,
        _isCommand: true,
      },
      {
        _obj: "make",
        _target: [{ _ref: "adjustmentLayer" }],
        using: {
          _obj: "adjustmentLayer",
          name: "痕迹AI · 亮度与颜色对齐",
          type: {
            _obj: "curves",
            presetKind: {
              _enum: "presetKindType",
              _value: "presetKindCustom",
            },
            adjustment: adjustmentDescriptors(model),
          },
        },
        _isCommand: true,
      },
      {
        _obj: "groupEvent",
        _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
        _isCommand: true,
      },
    ];
    await action.batchPlay(commands, { synchronousExecution: true });
    const adjustmentLayerId = document.activeLayers[0]?.id ?? null;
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
    return adjustmentLayerId;
  });
}

export async function deletePhotometricAdjustments(
  layerIds: readonly number[],
  documentId: number,
): Promise<void> {
  if (!layerIds.length) return;
  const document = documentById(documentId);
  if (!document) return;
  const existingIds = new Set(document.layers.map((layer) => layer.id));
  const targets = layerIds.filter((layerId) => existingIds.has(layerId));
  if (!targets.length) return;
  await runInModal("Remove Previous AI Color Alignment", async () => {
    if (app.activeDocument?.id !== document.id) app.activeDocument = document;
    await action.batchPlay(
      targets.map((layerId) => ({
        _obj: "delete",
        _target: [{ _ref: "layer", _id: layerId }],
        _isCommand: true,
      })),
      { synchronousExecution: true },
    );
  });
}
