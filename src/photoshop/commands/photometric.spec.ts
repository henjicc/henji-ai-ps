import { beforeEach, describe, expect, it, vi } from "vitest";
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
  beforeEach(() => {
    mocks.batchPlay.mockReset();
    mocks.batchPlay.mockResolvedValue([{}, {}]);
  });

  it("applies curves directly to the selected Smart Object synchronously", async () => {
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

  it("applies non-linear multi-knot Curves followed by Channel Mixer when colorMatrix is present", async () => {
    const curveAndMatrixModel: PhotometricModel = {
      ...rgbModel,
      kind: "curve",
      channelCurves: [
        [
          { input: 0, output: 8 },
          { input: 64, output: 74 },
          { input: 128, output: 132 },
          { input: 192, output: 196 },
          { input: 255, output: 250 },
        ],
        [
          { input: 0, output: 4 },
          { input: 128, output: 126 },
          { input: 255, output: 252 },
        ],
        [
          { input: 0, output: 10 },
          { input: 128, output: 138 },
          { input: 255, output: 255 },
        ],
      ],
      colorMatrix: {
        rows: [
          [1.08, -0.05, -0.03],
          [-0.04, 1.07, -0.03],
          [-0.02, -0.06, 1.08],
        ],
        offsets: [1.5, -1.0, 0.5],
      },
    };

    await expect(
      applyPhotometricAdjustment(42, curveAndMatrixModel, 7),
    ).resolves.toBe(true);

    expect(mocks.batchPlay).toHaveBeenCalledTimes(2);
    const [curveCommands] = mocks.batchPlay.mock.calls[0];
    expect(curveCommands[1].adjustment[0].curve).toEqual([
      { _obj: "paint", horizontal: 0, vertical: 8 },
      { _obj: "paint", horizontal: 64, vertical: 74 },
      { _obj: "paint", horizontal: 128, vertical: 132 },
      { _obj: "paint", horizontal: 192, vertical: 196 },
      { _obj: "paint", horizontal: 255, vertical: 250 },
    ]);

    const [mixerCommands, mixerOptions] = mocks.batchPlay.mock.calls[1];
    expect(mixerCommands[1]).toEqual(
      expect.objectContaining({
        _obj: "channelMixer",
        presetKind: {
          _enum: "presetKindType",
          _value: "presetKindCustom",
        },
        red: expect.objectContaining({
          _obj: "channelMatrix",
          red: { _unit: "percentUnit", _value: 108 },
          grain: { _unit: "percentUnit", _value: -5 },
          blue: { _unit: "percentUnit", _value: -3 },
        }),
        grain: expect.objectContaining({
          _obj: "channelMatrix",
          red: { _unit: "percentUnit", _value: -4 },
          grain: { _unit: "percentUnit", _value: 107 },
          blue: { _unit: "percentUnit", _value: -3 },
        }),
        blue: expect.objectContaining({
          _obj: "channelMatrix",
          red: { _unit: "percentUnit", _value: -2 },
          grain: { _unit: "percentUnit", _value: -6 },
          blue: { _unit: "percentUnit", _value: 108 },
        }),
        _isCommand: true,
        _options: { dialogOptions: "dontDisplay" },
      }),
    );
    expect(mixerOptions).toEqual({ synchronousExecution: true });
  });

  it("keeps Curves when Channel Mixer fails on an unsupported color mode", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.batchPlay
      .mockResolvedValueOnce([{}, {}])
      .mockResolvedValueOnce([
        {},
        { _obj: "error", message: "Channel Mixer is not available." },
      ]);

    const modelWithMatrix: PhotometricModel = {
      ...rgbModel,
      colorMatrix: {
        rows: [
          [1.06, -0.04, -0.02],
          [-0.02, 1.05, -0.03],
          [-0.03, -0.03, 1.06],
        ],
        offsets: [0, 0, 0],
      },
    };

    await expect(
      applyPhotometricAdjustment(42, modelWithMatrix, 7),
    ).resolves.toBe(true);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("throws when Photoshop returns an error descriptor for Curves instead of silently succeeding", async () => {
    mocks.batchPlay.mockResolvedValueOnce([
      {},
      { _obj: "error", message: "The command Curves is not currently available." },
    ]);

    await expect(applyPhotometricAdjustment(42, rgbModel, 7)).rejects.toThrow(
      "The command Curves is not currently available.",
    );
  });
});
