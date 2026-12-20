import { describe, expect, it } from "vitest";
import {
  fitFastAffinePhotometric,
  fitPhotometricModel,
  prepareSmoothedFrame,
} from "./photometric";
import {
  applyCompiledPhotometric,
  compilePhotometricTransform,
} from "./photometric-curves";
import {
  applySpatialFieldToPixels,
  fitSpatialColorField,
} from "./spatial-harmonization";
import {
  refineResidualTranslation,
  refineSimilarityTransform,
} from "./refine-similarity";
import {
  registrationPlacement,
  scaleTransformCoordinates,
  transformPoint,
} from "./transform";
import type { RegistrationFrame, SimilarityTransform } from "./types";

function centeredTransform(
  width: number,
  height: number,
  scale: number,
  angleDegrees: number,
  dx: number,
  dy: number,
): SimilarityTransform {
  const angle = (angleDegrees * Math.PI) / 180;
  const a = scale * Math.cos(angle);
  const b = scale * Math.sin(angle);
  const cx = width / 2;
  const cy = height / 2;
  return {
    a,
    b,
    tx: cx + dx - a * cx + b * cy,
    ty: cy + dy - b * cx - a * cy,
  };
}

function texture(width: number, height: number): RegistrationFrame {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const base =
        110 +
        45 * Math.sin(x * 0.17) +
        35 * Math.cos(y * 0.21) +
        28 * Math.sin((x + y) * 0.11) +
        (Math.abs(y - x * 0.43 - 17) < 2 ? 65 : 0);
      const offset = (y * width + x) * 3;
      data[offset] = Math.max(0, Math.min(255, base));
      data[offset + 1] = Math.max(0, Math.min(255, base * 0.82 + x * 0.2));
      data[offset + 2] = Math.max(0, Math.min(255, base * 0.68 + y * 0.28));
    }
  }
  return { width, height, components: 3, data };
}

function bilinearChannel(
  frame: RegistrationFrame,
  x: number,
  y: number,
  channel: number,
): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  if (x0 < 0 || y0 < 0 || x0 + 1 >= frame.width || y0 + 1 >= frame.height) {
    return 0;
  }
  const fx = x - x0;
  const fy = y - y0;
  const at = (px: number, py: number) =>
    frame.data[(py * frame.width + px) * frame.components + channel];
  const top = at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx;
  const bottom = at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx;
  return top * (1 - fy) + bottom * fy;
}

function warpedMoving(
  reference: RegistrationFrame,
  transform: SimilarityTransform,
  applyPhotometricChange = true,
  applyLocalEdit = true,
): RegistrationFrame {
  const data = new Uint8Array(reference.data.length);
  for (let y = 0; y < reference.height; y++) {
    for (let x = 0; x < reference.width; x++) {
      const referenceX = transform.a * x - transform.b * y + transform.tx;
      const referenceY = transform.b * x + transform.a * y + transform.ty;
      const offset = (y * reference.width + x) * 3;
      for (let channel = 0; channel < 3; channel++) {
        const value = bilinearChannel(
          reference,
          referenceX,
          referenceY,
          channel,
        );
        data[offset + channel] = Math.max(
          0,
          Math.min(255, applyPhotometricChange ? value * 0.78 + 24 : value),
        );
      }
    }
  }
  // Local edit: direct refinement must downweight this block.
  if (applyLocalEdit) {
    for (let y = 55; y < 105; y++) {
      for (let x = 125; x < 195; x++) {
        const offset = (y * reference.width + x) * 3;
        data[offset] = 240;
        data[offset + 1] = (x * 3 + y * 5) & 255;
        data[offset + 2] = 35;
      }
    }
  }
  return { ...reference, data };
}

function transformError(
  actual: SimilarityTransform,
  expected: SimilarityTransform,
  width: number,
  height: number,
): number {
  const points = [
    [width * 0.2, height * 0.2],
    [width * 0.8, height * 0.2],
    [width * 0.2, height * 0.8],
    [width * 0.8, height * 0.8],
    [width * 0.5, height * 0.5],
  ];
  return (
    points.reduce((sum, [x, y]) => {
      const ax = actual.a * x - actual.b * y + actual.tx;
      const ay = actual.b * x + actual.a * y + actual.ty;
      const ex = expected.a * x - expected.b * y + expected.tx;
      const ey = expected.b * x + expected.a * y + expected.ty;
      return sum + Math.hypot(ax - ex, ay - ey);
    }, 0) / points.length
  );
}

describe("advanced registration refinement", () => {
  it("improves a near-correct transform under color change and local editing", () => {
    const width = 260;
    const height = 180;
    const reference = texture(width, height);
    const expected = centeredTransform(width, height, 0.996, 0, 0.65, -0.45);
    const moving = warpedMoving(reference, expected);
    const initial = centeredTransform(width, height, 0.998, 0.3, 1.35, -0.95);
    const result = refineSimilarityTransform(reference, moving, initial);
    expect(result.scoreAfter).toBeGreaterThan(result.scoreBefore);
    expect(result.transform.b).toBe(0);
    expect(result.transform.c).toBe(0);
    expect(
      transformError(result.transform, expected, width, height),
    ).toBeLessThan(transformError(initial, expected, width, height));
  });

  it("converges rapidly via joint Gauss-Newton refinement on coupled anisotropic scale and sub-pixel shift", () => {
    const width = 260;
    const height = 180;
    const reference = texture(width, height);
    const scaleX = 1.006;
    const scaleY = 0.994;
    const cx = width / 2;
    const cy = height / 2;
    const expected: SimilarityTransform = {
      a: scaleX,
      b: 0,
      c: 0,
      d: scaleY,
      tx: cx + 0.85 - scaleX * cx,
      ty: cy - 0.65 - scaleY * cy,
    };
    const movingData = new Uint8Array(reference.data.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const rx = expected.a * x + expected.tx;
        const ry = expected.d! * y + expected.ty;
        const off = (y * width + x) * 3;
        for (let ch = 0; ch < 3; ch++) {
          const v = bilinearChannel(reference, rx, ry, ch);
          movingData[off + ch] = Math.max(0, Math.min(255, Math.round(v * 0.9 + 12)));
        }
      }
    }
    const moving: RegistrationFrame = { ...reference, data: movingData };
    const initial: SimilarityTransform = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

    const result = refineSimilarityTransform(
      reference,
      moving,
      initial,
      true,
    );

    expect(result.converged).toBe(true);
    expect(result.iterations).toBeLessThan(45);
    expect(result.scoreAfter).toBeGreaterThan(result.scoreBefore);
    expect(result.transform.a).toBeCloseTo(scaleX, 2);
    expect(result.transform.d ?? result.transform.a).toBeCloseTo(scaleY, 2);
  });

  it("recovers only residual translation after the main transform", () => {
    const width = 260;
    const height = 180;
    const reference = texture(width, height);
    const expected = centeredTransform(width, height, 1, 0, 0.4, -0.3);
    const moving = warpedMoving(reference, expected, false, false);

    const result = refineResidualTranslation(reference, moving);

    expect(result.scoreAfter).toBeGreaterThan(result.scoreBefore);
    expect(result.transform.a).toBe(1);
    expect(result.transform.b).toBe(0);
    expect(Math.hypot(result.transform.tx, result.transform.ty)).toBeGreaterThan(
      0.05,
    );
    expect(Math.hypot(result.transform.tx, result.transform.ty)).toBeLessThanOrEqual(
      3,
    );
  });

  it("recovers robust per-channel gain and bias while ignoring a changed block", () => {
    const width = 120;
    const height = 90;
    const moving = texture(width, height);
    const gains = [1.08, 0.91, 1.04];
    const biases = [7, 11, -3];
    const referenceData = new Uint8Array(moving.data.length);
    for (let i = 0; i < moving.data.length; i += 3) {
      for (let channel = 0; channel < 3; channel++) {
        referenceData[i + channel] = Math.max(
          0,
          Math.min(
            255,
            moving.data[i + channel] * gains[channel] + biases[channel],
          ),
        );
      }
    }
    for (let y = 25; y < 58; y++) {
      for (let x = 72; x < 108; x++) {
        const offset = (y * width + x) * 3;
        referenceData[offset] = 10;
        referenceData[offset + 1] = 245;
        referenceData[offset + 2] = 80;
      }
    }
    const reference = { ...moving, data: referenceData };
    const model = fitPhotometricModel(reference, moving, {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });
    expect(model).not.toBeNull();
    model!.gains.forEach((gain, channel) => {
      expect(gain).toBeCloseTo(gains[channel], 1);
    });
    model!.biases.forEach((bias, channel) => {
      expect(bias).toBeCloseTo(biases[channel], 0);
    });
    expect(model!.rmse).toBeLessThan(6);
    expect(model!.accepted).toBe(true);
    expect(model!.excludedFraction).toBeGreaterThan(0.05);
    expect(model!.rmse).toBeLessThan(model!.baselineRmse);
  });

  it("accepts a consistent global color shift even when a local edit covers over half the selection", () => {
    const width = 160;
    const height = 120;
    const moving = texture(width, height);
    const gains = [1.07, 0.93, 1.05];
    const biases = [6, 9, -4];
    const referenceData = new Uint8Array(moving.data.length);
    for (let i = 0; i < moving.data.length; i += 3) {
      for (let channel = 0; channel < 3; channel++) {
        referenceData[i + channel] = Math.max(
          0,
          Math.min(
            255,
            moving.data[i + channel] * gains[channel] + biases[channel],
          ),
        );
      }
    }
    // Replace a ~50% central region with completely new edited content.
    for (let y = 18; y < 102; y++) {
      for (let x = 22; x < 138; x++) {
        const offset = (y * width + x) * 3;
        referenceData[offset] = 15;
        referenceData[offset + 1] = 240;
        referenceData[offset + 2] = 65;
      }
    }
    const reference = { ...moving, data: referenceData };
    const model = fitPhotometricModel(reference, moving, {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });
    expect(model).not.toBeNull();
    expect(model!.excludedFraction).toBeGreaterThan(0.45);
    expect(model!.excludedFraction).toBeLessThan(0.68);
    expect(model!.accepted).toBe(true);
    model!.gains.forEach((gain, channel) => {
      expect(gain).toBeCloseTo(gains[channel], 1);
    });
  });

  it("does not let scattered single-cell texture jitter inflate excludedFraction into false rejection", () => {
    const width = 200;
    const height = 160;
    const moving = texture(width, height);
    const gains = [0.97, 0.98, 1.04];
    const biases = [-4, -5, -2];
    const referenceData = new Uint8Array(moving.data.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const offset = (y * width + x) * 3;
        // Simulate ~12% scattered single-cell resampling/VAE texture jitter on fine edges
        // (step=2 grid cells hit sparsely across the image).
        const cellHash =
          ((Math.floor(x / 2) * 73856093) ^ (Math.floor(y / 2) * 19349663)) >>>
          0;
        const jitter = cellHash % 9 === 0 ? 14 : 0;
        for (let channel = 0; channel < 3; channel++) {
          referenceData[offset + channel] = Math.max(
            0,
            Math.min(
              255,
              Math.round(
                moving.data[offset + channel] * gains[channel] +
                  biases[channel] +
                  jitter,
              ),
            ),
          );
        }
      }
    }
    // Add a genuine ~12% local edit block.
    for (let y = 50; y < 105; y++) {
      for (let x = 70; x < 140; x++) {
        const offset = (y * width + x) * 3;
        referenceData[offset] = 235;
        referenceData[offset + 1] = 25;
        referenceData[offset + 2] = 40;
      }
    }
    const model = fitPhotometricModel(
      { ...moving, data: referenceData },
      moving,
      { a: 1, b: 0, tx: 0, ty: 0 },
    );
    expect(model).not.toBeNull();
    expect(model!.accepted).toBe(true);
    expect(model!.excludedFraction).toBeLessThan(0.45);
    expect(model!.rmse).toBeLessThan(model!.baselineRmse);
  });

  it("rejects color matching when over 75% of the selection was completely replaced", () => {
    const width = 160;
    const height = 120;
    const moving = texture(width, height);
    const referenceData = new Uint8Array(moving.data.length);
    for (let i = 0; i < moving.data.length; i += 3) {
      referenceData[i] = Math.min(255, moving.data[i] * 1.07 + 6);
      referenceData[i + 1] = Math.min(255, moving.data[i + 1] * 0.93 + 9);
      referenceData[i + 2] = Math.min(255, moving.data[i + 2] * 1.05 - 4);
    }
    // Replace ~80% of the frame with completely unrelated content.
    for (let y = 6; y < 114; y++) {
      for (let x = 8; x < 152; x++) {
        const offset = (y * width + x) * 3;
        referenceData[offset] = 20;
        referenceData[offset + 1] = 230;
        referenceData[offset + 2] = 75;
      }
    }
    const model = fitPhotometricModel(
      { ...moving, data: referenceData },
      moving,
      { a: 1, b: 0, tx: 0, ty: 0 },
    );
    expect(model).not.toBeNull();
    expect(model!.accepted).toBe(false);
  });

  it("does not invent a global correction from a local black-to-white edit", () => {
    const width = 140;
    const height = 100;
    const reference = texture(width, height);
    const movingData = new Uint8Array(reference.data);
    for (let y = 24; y < 68; y++) {
      for (let x = 84; x < 126; x++) {
        const offset = (y * width + x) * 3;
        reference.data[offset] = 20;
        reference.data[offset + 1] = 18;
        reference.data[offset + 2] = 16;
        movingData[offset] = 235;
        movingData[offset + 1] = 232;
        movingData[offset + 2] = 228;
      }
    }
    const moving = { ...reference, data: movingData };
    const model = fitPhotometricModel(reference, moving, {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });
    expect(model).not.toBeNull();
    expect(model!.excludedFraction).toBeGreaterThan(0.08);
    expect(model!.accepted).toBe(false);
    expect(model!.rejectionReason).toBe("validation improvement is too small");
    model!.gains.forEach((gain) => expect(gain).toBeCloseTo(1, 2));
    model!.biases.forEach((bias) => expect(bias).toBeCloseTo(0, 1));
  });

  it("rejects a mapping that saturates the correction safety limits", () => {
    const moving = texture(120, 90);
    const referenceData = new Uint8Array(moving.data.length);
    for (let index = 0; index < moving.data.length; index++) {
      referenceData[index] = Math.max(
        2,
        Math.min(253, moving.data[index] * 0.4 + 80),
      );
    }
    const model = fitPhotometricModel(
      { ...moving, data: referenceData },
      moving,
      { a: 1, b: 0, tx: 0, ty: 0 },
    );
    expect(model).not.toBeNull();
    expect(model!.accepted).toBe(false);
    expect(model!.rejectionReason).toBe("correction reached safety limits");
  });

  it("falls back to the safe linear model instead of rejecting when a curve candidate hits CURVE_MAX_DEVIATION", () => {
    const width = 180;
    const height = 140;
    const movingData = new Uint8Array(width * height * 3);
    const referenceData = new Uint8Array(width * height * 3);
    // Safe linear shift (gain ~ 1.12, bias ~ +10) plus a smooth localized highlight
    // lift around input=160 (+28) so one curve knot clamps at CURVE_MAX_DEVIATION (52),
    // while the best-fit affine model remains well within gain/bias safety limits.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 3;
        const baseR = Math.round(20 + (x / (width - 1)) * 175);
        const baseG = Math.round(20 + (y / (height - 1)) * 175);
        const baseB = Math.round(20 + ((x + y) / (width + height - 2)) * 175);
        movingData[off] = baseR;
        movingData[off + 1] = baseG;
        movingData[off + 2] = baseB;

        const rBump = 28 * Math.exp(-(((baseR - 160) / 36) ** 2));
        referenceData[off] = Math.min(252, Math.round(baseR * 1.12 + 10 + rBump));
        referenceData[off + 1] = Math.min(252, Math.round(baseG * 1.06 + 8));
        referenceData[off + 2] = Math.min(252, Math.round(baseB * 1.04 + 6));
      }
    }
    const moving: RegistrationFrame = {
      width,
      height,
      components: 3,
      data: movingData,
    };
    const reference: RegistrationFrame = {
      width,
      height,
      components: 3,
      data: referenceData,
    };

    const model = fitPhotometricModel(reference, moving, {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });
    expect(model).not.toBeNull();
    expect(model!.rejectionReason).toBeUndefined();
    expect(model!.accepted).toBe(true);
    expect(model!.kind === "rgb" || model!.kind === "luminance").toBe(true);
    expect(model!.rmse).toBeLessThan(model!.baselineRmse);
  });

  it("fits a non-linear monotone tone curve when shadow/midtone/highlight shifts cannot be explained by a line", () => {
    const width = 180;
    const height = 140;
    const moving = texture(width, height);
    const referenceData = new Uint8Array(moving.data.length);
    // Nonlinear gamma + S-curve tone drift (different per channel: warm highlights, lifted shadows).
    const curveFn = (v: number, gamma: number, lift: number, sAmp: number) => {
      const t = v / 255;
      const curved = Math.pow(t, gamma) + sAmp * Math.sin(Math.PI * 2 * t);
      return Math.max(0, Math.min(255, Math.round(curved * (255 - lift) + lift)));
    };
    for (let i = 0; i < moving.data.length; i += 3) {
      referenceData[i] = curveFn(moving.data[i], 0.82, 12, 0.055);
      referenceData[i + 1] = curveFn(moving.data[i + 1], 0.92, 8, -0.045);
      referenceData[i + 2] = curveFn(moving.data[i + 2], 1.14, 16, 0.04);
    }
    // Add a 15% local edit block that must be ignored by the curve fit.
    for (let y = 40; y < 95; y++) {
      for (let x = 60; x < 125; x++) {
        const offset = (y * width + x) * 3;
        referenceData[offset] = 240;
        referenceData[offset + 1] = 20;
        referenceData[offset + 2] = 35;
      }
    }
    const model = fitPhotometricModel(
      { ...moving, data: referenceData },
      moving,
      { a: 1, b: 0, tx: 0, ty: 0 },
    );
    expect(model).not.toBeNull();
    expect(model!.accepted).toBe(true);
    expect(model!.kind).toBe("curve");
    expect(model!.channelCurves).toHaveLength(3);
    expect(model!.channelCurves![0].length).toBeGreaterThanOrEqual(5);
    expect(model!.rmse).toBeLessThan(2.5);
    expect(model!.rmse).toBeLessThan(model!.baselineRmse * 0.25);
  });

  it("fits a 3x3 cross-channel color matrix to recover saturation loss and hue cross-talk", () => {
    const width = 180;
    const height = 140;
    // Build a richly colored synthetic frame with independent R, G, B variations
    // so cross-channel mixing is uniquely identifiable.
    const movingData = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const offset = (y * width + x) * 3;
        movingData[offset] = Math.round(
          128 + 62 * Math.sin(x * 0.13 + y * 0.05) + 25 * Math.cos(y * 0.19),
        );
        movingData[offset + 1] = Math.round(
          128 + 60 * Math.cos(x * 0.07 - y * 0.15) + 22 * Math.sin(x * 0.21),
        );
        movingData[offset + 2] = Math.round(
          128 + 58 * Math.sin(x * 0.11 - y * 0.11) + 28 * Math.cos(x * 0.04 + y * 0.17),
        );
      }
    }
    const moving: RegistrationFrame = {
      width,
      height,
      components: 3,
      data: movingData,
    };
    // True reference = moving with +18% saturation boost & subtle R/G hue rotation.
    const trueRows: [
      [number, number, number],
      [number, number, number],
      [number, number, number],
    ] = [
      [1.14, -0.1, -0.04],
      [-0.06, 1.13, -0.07],
      [-0.05, -0.09, 1.14],
    ];
    const referenceData = new Uint8Array(movingData.length);
    for (let i = 0; i < movingData.length; i += 3) {
      const r = movingData[i];
      const g = movingData[i + 1];
      const b = movingData[i + 2];
      for (let c = 0; c < 3; c++) {
        const v =
          trueRows[c][0] * r + trueRows[c][1] * g + trueRows[c][2] * b;
        referenceData[i + c] = Math.max(0, Math.min(255, Math.round(v)));
      }
    }
    const model = fitPhotometricModel(
      { ...moving, data: referenceData },
      moving,
      { a: 1, b: 0, tx: 0, ty: 0 },
    );
    expect(model).not.toBeNull();
    expect(model!.accepted).toBe(true);
    expect(model!.colorMatrix).toBeDefined();
    expect(model!.rmse).toBeLessThan(2.5);
    expect(model!.oklabRmse!).toBeLessThan(model!.baselineOklabRmse! * 0.3);
  });

  it("harmonizes a spatially varying illumination gradient across seams without leaking a central edit", () => {
    const width = 180;
    const height = 140;
    const reference = texture(width, height);
    const movingData = new Uint8Array(reference.data.length);
    // Apply a global shift (+5) PLUS a smooth spatial lighting gradient
    // (-10 on the left to +10 on the right, +6 top to -6 bottom).
    for (let y = 0; y < height; y++) {
      const ny = y / (height - 1) - 0.5;
      for (let x = 0; x < width; x++) {
        const nx = x / (width - 1) - 0.5;
        const offset = (y * width + x) * 3;
        const driftR = 5 - nx * 20 + ny * 12;
        const driftG = 4 - nx * 18 + ny * 10;
        const driftB = 3 - nx * 16 + ny * 8;
        movingData[offset] = Math.max(
          0,
          Math.min(255, Math.round(reference.data[offset] - driftR)),
        );
        movingData[offset + 1] = Math.max(
          0,
          Math.min(255, Math.round(reference.data[offset + 1] - driftG)),
        );
        movingData[offset + 2] = Math.max(
          0,
          Math.min(255, Math.round(reference.data[offset + 2] - driftB)),
        );
      }
    }
    // Central edited object (must NOT distort the spatial illumination field).
    for (let y = 45; y < 95; y++) {
      for (let x = 60; x < 120; x++) {
        const offset = (y * width + x) * 3;
        movingData[offset] = 240;
        movingData[offset + 1] = 20;
        movingData[offset + 2] = 35;
      }
    }
    const moving: RegistrationFrame = { ...reference, data: movingData };
    const globalModel = fitPhotometricModel(reference, moving, {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });
    const spatial = fitSpatialColorField(reference, moving, globalModel);
    expect(spatial).not.toBeNull();
    expect(spatial!.accepted).toBe(true);
    expect(spatial!.seamRmse).toBeLessThan(spatial!.baselineSeamRmse * 0.45);
    expect(spatial!.rmse).toBeLessThan(spatial!.baselineRmse * 0.45);

    // Verify Stage 3a pre-compensation + Stage 1/2 Smart Filter round-trip matches reference!
    const harmonized = new Uint8Array(moving.data);
    applySpatialFieldToPixels(
      harmonized,
      width,
      height,
      3,
      spatial!,
      globalModel,
    );
    const compiled = globalModel?.accepted
      ? compilePhotometricTransform(globalModel)
      : null;
    let seamSqAfter = 0;
    let seamCount = 0;
    for (let y = 4; y < height - 4; y += 2) {
      for (let x = 4; x < width - 4; x += 2) {
        if (x >= 18 && x < width - 18 && y >= 18 && y < height - 18) continue;
        const off = (y * width + x) * 3;
        const rendered = compiled
          ? applyCompiledPhotometric(
              compiled,
              harmonized[off],
              harmonized[off + 1],
              harmonized[off + 2],
            )
          : [harmonized[off], harmonized[off + 1], harmonized[off + 2]];
        for (let c = 0; c < 3; c++) {
          const e = reference.data[off + c] - rendered[c];
          seamSqAfter += e * e;
        }
        seamCount += 3;
      }
    }
    expect(Math.sqrt(seamSqAfter / seamCount)).toBeLessThan(2.8);
  });

  it("rejects spatial harmonization when there is no spatial lighting drift", () => {
    const reference = texture(160, 120);
    const spatial = fitSpatialColorField(reference, reference, null);
    expect(spatial).not.toBeNull();
    expect(spatial!.accepted).toBe(false);
  });

  it("produces identical results when sharing precomputed PreparedSmoothedFramePair across global and spatial fits", () => {
    const width = 160;
    const height = 120;
    const reference = texture(width, height);
    const movingData = new Uint8Array(reference.data.length);
    for (let y = 0; y < height; y++) {
      const ny = y / (height - 1) - 0.5;
      for (let x = 0; x < width; x++) {
        const nx = x / (width - 1) - 0.5;
        const off = (y * width + x) * 3;
        movingData[off] = Math.max(0, Math.min(255, Math.round(reference.data[off] * 0.94 - 4 + nx * 16)));
        movingData[off + 1] = Math.max(0, Math.min(255, Math.round(reference.data[off + 1] * 0.96 - 3 + ny * 12)));
        movingData[off + 2] = Math.max(0, Math.min(255, Math.round(reference.data[off + 2] * 0.95 - 2 - nx * 14)));
      }
    }
    const moving: RegistrationFrame = { ...reference, data: movingData };
    const id = { a: 1, b: 0, tx: 0, ty: 0 };
    const prepared = {
      refPrepared: prepareSmoothedFrame(reference),
      movPrepared: prepareSmoothedFrame(moving),
    };

    const unsharedGlobal = fitPhotometricModel(reference, moving, id, "auto");
    const sharedGlobal = fitPhotometricModel(reference, moving, id, "auto", prepared);
    expect(sharedGlobal).toEqual(unsharedGlobal);

    const unsharedSpatial = fitSpatialColorField(reference, moving, unsharedGlobal);
    const sharedSpatial = fitSpatialColorField(reference, moving, sharedGlobal, prepared);
    expect(sharedSpatial).toEqual(unsharedSpatial);

    const fastAffine = fitFastAffinePhotometric(reference, moving, { transform: id });
    expect(fastAffine).not.toBeNull();
    expect(fastAffine!.accepted).toBe(true);
    expect(fastAffine!.gains[0]).toBeCloseTo(1 / 0.94, 1);
  });

  it("keeps transform geometry exact across feature and refinement resolutions", () => {
    const transform: SimilarityTransform = {
      a: 1.01,
      b: 0.02,
      c: -0.019,
      d: 0.99,
      tx: 3.25,
      ty: -2.5,
    };
    const featureScale = 0.625;
    const featureTransform = scaleTransformCoordinates(transform, featureScale);
    const roundTrip = scaleTransformCoordinates(
      featureTransform,
      1 / featureScale,
    );
    const movingPoint = { x: 143.2, y: 87.6 };
    const referencePoint = transformPoint(
      transform,
      movingPoint.x,
      movingPoint.y,
    );
    const toFeature = (value: number) => featureScale * (value + 0.5) - 0.5;
    const featurePoint = transformPoint(
      featureTransform,
      toFeature(movingPoint.x),
      toFeature(movingPoint.y),
    );
    expect(featurePoint.x).toBeCloseTo(toFeature(referencePoint.x), 10);
    expect(featurePoint.y).toBeCloseTo(toFeature(referencePoint.y), 10);
    expect(roundTrip.tx).toBeCloseTo(transform.tx, 10);
    expect(roundTrip.ty).toBeCloseTo(transform.ty, 10);
  });

  it("converts a non-uniform transform around the pixel-center midpoint", () => {
    const angle = 0.02;
    const scaleX = 1.01;
    const scaleY = 0.99;
    const transform: SimilarityTransform = {
      a: Math.cos(angle) * scaleX,
      b: Math.sin(angle) * scaleX,
      c: -Math.sin(angle) * scaleY,
      d: Math.cos(angle) * scaleY,
      tx: 0.3,
      ty: -0.6,
    };
    const placement = registrationPlacement(
      transform,
      { width: 640, height: 480 },
      { width: 1840, height: 1380 },
    );
    const centerX = 319.5;
    const centerY = 239.5;
    const expectedX =
      (transform.a * centerX +
        transform.c! * centerY +
        transform.tx -
        centerX) *
      (1840 / 640);
    const expectedY =
      (transform.b * centerX +
        transform.d! * centerY +
        transform.ty -
        centerY) *
      (1380 / 480);
    expect(placement.offsetX).toBeCloseTo(expectedX, 10);
    expect(placement.offsetY).toBeCloseTo(expectedY, 10);
    expect(placement.scaleX).toBeCloseTo(scaleX, 10);
    expect(placement.scaleY).toBeCloseTo(scaleY, 10);
  });
});
