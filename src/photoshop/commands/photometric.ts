import type {
  PhotometricColorMatrix,
  PhotometricModel,
} from "../../core/registration";
import {
  buildModelChannelCurvePoints,
  type CurvePoint,
} from "../../core/registration";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import { action, app } from "../host";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";

type BatchPlayCommand = { _obj: string; [key: string]: unknown };

function documentById(documentId: number) {
  return app.documents.find((document) => document.id === documentId) ?? null;
}

function roundPercent(value: number): number {
  return Math.round(value * 10) / 10;
}

function curveAdjustment(
  channel: "composite" | "red" | "green" | "blue",
  points: readonly CurvePoint[],
) {
  return {
    _obj: "curvesAdjustment",
    channel: { _ref: "channel", _enum: "channel", _value: channel },
    curve: points.map((point) => ({
      _obj: "paint",
      horizontal: point.input,
      vertical: point.output,
    })),
  };
}

function adjustmentDescriptors(model: PhotometricModel) {
  if (model.kind === "luminance") {
    return [
      curveAdjustment("composite", buildModelChannelCurvePoints(model, 0)),
    ];
  }
  return (["red", "green", "blue"] as const).map((channel, index) =>
    curveAdjustment(
      channel,
      buildModelChannelCurvePoints(model, index as 0 | 1 | 2),
    ),
  );
}

function channelMatrixRowDescriptor(
  row: readonly [number, number, number],
  offset255: number,
) {
  // Photoshop ActionManager maps 4-char key 'Grn ' to "grain" (see RGBColor).
  return {
    _obj: "channelMatrix",
    red: { _unit: "percentUnit", _value: roundPercent(row[0] * 100) },
    grain: { _unit: "percentUnit", _value: roundPercent(row[1] * 100) },
    blue: { _unit: "percentUnit", _value: roundPercent(row[2] * 100) },
    constant: {
      _unit: "percentUnit",
      _value: roundPercent((offset255 / 255) * 100),
    },
  };
}

function buildChannelMixerCommand(
  matrix: PhotometricColorMatrix,
): BatchPlayCommand {
  return {
    _obj: "channelMixer",
    presetKind: {
      _enum: "presetKindType",
      _value: "presetKindCustom",
    },
    red: channelMatrixRowDescriptor(matrix.rows[0], matrix.offsets[0]),
    grain: channelMatrixRowDescriptor(matrix.rows[1], matrix.offsets[1]),
    blue: channelMatrixRowDescriptor(matrix.rows[2], matrix.offsets[2]),
    _isCommand: true,
    _options: { dialogOptions: "dontDisplay" },
  };
}

/** Apply validated non-linear Curves (and optional 3x3 Channel Mixer matrix)
 * directly to the generated Smart Object as editable Smart Filters.
 * Called inside the placement modal/history suspension. */
export async function applyPhotometricAdjustment(
  layerId: number,
  model: PhotometricModel,
  documentId: number,
  force = false,
): Promise<boolean> {
  const hasCurve = model.kind !== "identity";
  const hasMatrix = Boolean(model.colorMatrix);
  if ((!model.accepted && !force) || (!hasCurve && !hasMatrix)) return false;
  const document = documentById(documentId);
  if (!document) throw new Error("Target document is not open");
  const docMode = String((document as unknown as { mode?: unknown }).mode ?? "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  const isRgbDoc = !docMode || docMode.includes("rgb");
  // RGB Curves ("red"/"green"/"blue") and RGB Channel Mixer are rejected by Photoshop on
  // CMYK / Grayscale documents; skip non-RGB color adjustments gracefully instead of throwing.
  if (!isRgbDoc) {
    if (model.kind !== "luminance") {
      return false;
    }
  }
  if (app.activeDocument?.id !== document.id) app.activeDocument = document;

  const selectCommand: BatchPlayCommand = {
    _obj: "select",
    _target: [{ _ref: "layer", _id: layerId }],
    makeVisible: false,
    _isCommand: true,
  };

  let applied = false;
  if (hasCurve) {
    const curveCommands: BatchPlayCommand[] = [
      selectCommand,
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
    try {
      const curveResults = await action.batchPlay(curveCommands, {
        synchronousExecution: true,
      });
      assertBatchPlaySucceeded(curveResults, {
        expectedCount: curveCommands.length,
        fallbackMessage: "Failed to apply photometric curves smart filter",
      });
      recordDiagnostic("color", "ps_curves", {
        applied: true,
        kind: model.kind,
      });
      applied = true;
    } catch (error) {
      recordDiagnostic("color", "ps_curves_error", {
        kind: model.kind,
        error,
      });
      throw error;
    }
  }

  if (model.colorMatrix && isRgbDoc) {
    const mixerCommands: BatchPlayCommand[] = [
      selectCommand,
      buildChannelMixerCommand(model.colorMatrix),
    ];
    try {
      const mixerResults = await action.batchPlay(mixerCommands, {
        synchronousExecution: true,
      });
      assertBatchPlaySucceeded(mixerResults, {
        expectedCount: mixerCommands.length,
        fallbackMessage:
          "Failed to apply photometric channel mixer smart filter",
      });
      recordDiagnostic("color", "ps_channel_mixer", { applied: true });
      applied = true;
    } catch (error) {
      recordDiagnostic("color", "ps_channel_mixer_error", {
        keptCurves: applied,
        error,
      });
      if (!applied) throw error;
      console.warn(
        "[Registration] Channel Mixer smart filter unavailable; keeping Curves:",
        error,
      );
    }
  }

  return applied;
}
