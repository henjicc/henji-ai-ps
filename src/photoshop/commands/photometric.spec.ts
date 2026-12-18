import { describe, expect, it, vi } from "vitest";
import type { PhotometricModel } from "../../core/registration";

const mocks = vi.hoisted(() => {
  const document = { id: 7 };
  return {
    document,
    batchPlay: vi.fn().mockResolvedValue([{}, {}]),
  };
});

vi.mock("../host", () => ({
  app: {
    documents: [mocks.document],
    activeDocument: mocks.document,
  },
  action: { batchPlay: mocks.batchPlay },
}));

import { applyPhotometricAdjustment } from "./photometric";

const rgbModel: PhotometricModel = {
  kind: "rgb",
  accepted: true,
  gains: [1.02, 1, 0.98],
  biases: [1, 0, -1],
  brightnessGain: 1,
  brightnessBias: 0,
  saturationScale: 1,
  rmse: 1,
  baselineRmse: 2,
  validationImprovement: 0.5,
  outlierFraction: 0,
  excludedFraction: 0,
  validationSamples: 100,
  iterations: 1,
  samples: 100,
};

describe("photometric Smart Filter command", () => {
  it("applies curves directly to the selected Smart Object synchronously", async () => {
    mocks.batchPlay.mockResolvedValueOnce([{}, {}]);
    await expect(applyPhotometricAdjustment(42, rgbModel, 7)).resolves.toBe(
      true,
    );

    const [commands, options] = mocks.batchPlay.mock.calls[0];
    expect(commands).toEqual([
      expect.objectContaining({
        _obj: "select",
        _target: [{ _ref: "layer", _id: 42 }],
        _isCommand: true,
      }),
      expect.objectContaining({
        _obj: "curves",
        presetKind: {
          _enum: "presetKindType",
          _value: "presetKindCustom",
        },
        adjustment: [
          expect.objectContaining({
            channel: expect.objectContaining({ _value: "red" }),
          }),
          expect.objectContaining({
            channel: expect.objectContaining({ _value: "green" }),
          }),
          expect.objectContaining({
            channel: expect.objectContaining({ _value: "blue" }),
          }),
        ],
        _isCommand: true,
        _options: { dialogOptions: "dontDisplay" },
      }),
    ]);
    expect(commands[1]).not.toHaveProperty("transferFunction");
    expect(options).toEqual({ synchronousExecution: true });
  });

  it("throws when Photoshop returns an error descriptor instead of silently succeeding", async () => {
    mocks.batchPlay.mockResolvedValueOnce([
      {},
      { _obj: "error", message: "The command Curves is not currently available." },
    ]);

    await expect(applyPhotometricAdjustment(42, rgbModel, 7)).rejects.toThrow(
      "The command Curves is not currently available.",
    );
  });
});
