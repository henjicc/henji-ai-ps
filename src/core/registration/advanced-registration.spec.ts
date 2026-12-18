import { describe, expect, it } from "vitest";
import { fitPhotometricModel } from "./photometric";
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
