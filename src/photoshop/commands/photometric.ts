import type { PhotometricModel } from "../../core/registration";
import { buildAffineCurvePoints } from "../../core/registration";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import { action, app } from "../host";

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

/** Apply the validated affine curve directly to the generated Smart Object.
 * Photoshop records the `curves` action on a Smart Object as an editable Smart
 * Filter, so the correction stays attached to (and is removed with) that
 * generated layer. This command is called from the placement modal. */
export async function applyPhotometricAdjustment(
  layerId: number,
  model: PhotometricModel,
  documentId: number,
  force = false,
): Promise<boolean> {
  if ((!model.accepted && !force) || model.kind === "identity") return false;
  const document = documentById(documentId);
  if (!document) throw new Error("Target document is not open");
  if (app.activeDocument?.id !== document.id) app.activeDocument = document;

  const commands: BatchPlayCommand[] = [
    {
      _obj: "select",
      _target: [{ _ref: "layer", _id: layerId }],
      makeVisible: false,
      _isCommand: true,
    },
    {
      _obj: "curves",
      presetKind: {
        _enum: "presetKindType",
        _value: "presetKindCustom",
      },
      adjustment: adjustmentDescriptors(model),
      _isCommand: true,
      _options: { dialogOptions: "dontDisplay" },
    },
  ];
  const results = await action.batchPlay(commands, {
    synchronousExecution: true,
  });
  assertBatchPlaySucceeded(results, {
    expectedCount: commands.length,
    fallbackMessage: "Failed to apply photometric curves smart filter",
  });
  return true;
}
