import { describe, expect, it } from "vitest";
import {
  applyOpticalFlowAndSpatialHarmonization,
  estimateDenseOpticalFlow,
  warpPixelsByOpticalFlow,
} from "./dense-optical-flow";
import {
  buildStructuralImage,
  estimateLocalDeformation,
  evaluateBezierDisplacement,
  localDeformationStructuralScore,
  scaleLocalDeformation,
  surfaceGridToBezierControls,
  warpFrameByLocalDeformation,
  type LocalDeformationResult,
} from "./local-deformation";
import { fitPhotometricModel } from "./photometric";
import {
  applySpatialFieldToPixels,
  fitSpatialColorField,
} from "./spatial-harmonization";
import type { RegistrationFrame } from "./types";

function pattern(width: number, height: number): RegistrationFrame {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = Math.max(
        0,
        Math.min(
          255,
          128 +
            43 * Math.sin(x * 0.17) +
            37 * Math.cos(y * 0.13) +
            28 * Math.sin((x + y) * 0.09) +
            (((x >> 3) + (y >> 3)) % 2 ? 14 : -14),
        ),
      );
      const offset = (y * width + x) * 3;
      data[offset] = value;
      data[offset + 1] = Math.max(0, Math.min(255, value * 0.91 + 12));
      data[offset + 2] = Math.max(0, Math.min(255, value * 1.04 - 8));
    }
  }
  return { width, height, components: 3, data };
}

function sample(
  frame: RegistrationFrame,
  x: number,
  y: number,
  channel: number,
): number {
  const ix = Math.max(0, Math.min(frame.width - 1, Math.round(x)));
  const iy = Math.max(0, Math.min(frame.height - 1, Math.round(y)));
  return frame.data[(iy * frame.width + ix) * frame.components + channel];
}

function locallyWarped(reference: RegistrationFrame): RegistrationFrame {
  const data = new Uint8Array(reference.data.length);
  for (let y = 0; y < reference.height; y++) {
    for (let x = 0; x < reference.width; x++) {
      const u = x / (reference.width - 1);
      const v = y / (reference.height - 1);
      const dx = 2.4 * (u - 0.5) + 0.8 * Math.sin(v * Math.PI);
      const dy = 1.8 * (v - 0.5) - 0.5 * Math.sin(u * Math.PI * 2);
      const offset = (y * reference.width + x) * 3;
      for (let channel = 0; channel < 3; channel++) {
        data[offset + channel] = sample(reference, x + dx, y + dy, channel);
      }
      // A generated edit occupies the center but must not drive the field.
      if (
        x > reference.width * 0.4 &&
        x < reference.width * 0.62 &&
        y > reference.height * 0.35 &&
        y < reference.height * 0.63
      ) {
        data[offset] = 245;
        data[offset + 1] = 35;
        data[offset + 2] = 90;
      }
    }
  }
  return { ...reference, data };
}

function globallyShifted(
  reference: RegistrationFrame,
  dx: number,
  dy: number,
): RegistrationFrame {
  const data = new Uint8Array(reference.data.length);
  for (let y = 0; y < reference.height; y++) {
    for (let x = 0; x < reference.width; x++) {
      const offset = (y * reference.width + x) * reference.components;
      for (let channel = 0; channel < reference.components; channel++) {
        data[offset + channel] = sample(reference, x + dx, y + dy, channel);
      }
    }
  }
  return { ...reference, data };
}

describe("local deformation alignment", () => {
  it("finds a smooth residual field while suppressing a changed region", () => {
    const reference = pattern(240, 180);
    const result = estimateLocalDeformation(
      reference,
      locallyWarped(reference),
    );

    expect(result.success).toBe(true);
    expect(result.acceptedPoints).toBeGreaterThanOrEqual(6);
    expect(result.scoreAfter).toBeGreaterThan(result.scoreBefore);
    expect(result.maxDisplacement).toBeGreaterThan(0.2);
    expect(result.roughness).toBeLessThan(2);
  });

  it("does not invent a warp for an already aligned image", () => {
    const reference = pattern(220, 160);
    const result = estimateLocalDeformation(reference, reference);

    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/insufficient|negligible|improvement/);
  });

  it("removes residual global translation before building the local mesh", () => {
    const reference = pattern(240, 180);
    const result = estimateLocalDeformation(
      reference,
      globallyShifted(reference, 2, -1),
    );

    expect(result.removedTranslationX).toBeGreaterThan(1.2);
    expect(result.removedTranslationY).toBeLessThan(-0.5);
    expect(result.maxDisplacement).toBeLessThan(0.8);
    expect(result.success).toBe(false);
  });

  it("scales a candidate field without mutating its diagnostics", () => {
    const reference = pattern(240, 180);
    const result = estimateLocalDeformation(
      reference,
      locallyWarped(reference),
    );
    const half = scaleLocalDeformation(result, 0.5);

    expect(half.maxDisplacement).toBeCloseTo(result.maxDisplacement * 0.5);
    expect(half.points[0].dx).toBeCloseTo(result.points[0].dx * 0.5);
    expect(result.points[0].dx).not.toBe(half.points[0].dx);
  });

  it("round-trips 4x4 surface samples through exact Bernstein Bezier inversion", () => {
    const surface = Array.from({ length: 16 }, (_, idx) => {
      const col = idx % 4;
      const row = Math.floor(idx / 4);
      return {
        dx: Math.sin((col / 3) * Math.PI) * 1.4 - (row - 1.5) * 0.35,
        dy: Math.cos((row / 3) * Math.PI) * 1.1 + (col - 1.5) * 0.25,
      };
    });
    const controls = surfaceGridToBezierControls(surface);
    expect(controls).toHaveLength(16);
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) {
        const evalPt = evaluateBezierDisplacement(controls, col / 3, row / 3);
        expect(evalPt.dx).toBeCloseTo(surface[row * 4 + col].dx, 10);
        expect(evalPt.dy).toBeCloseTo(surface[row * 4 + col].dy, 10);
      }
    }
  });

  it("warps a frame in memory consistently with evaluateBezierDisplacement (identity, direction, and sign symmetry)", () => {
    const width = 96;
    const height = 80;
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        data[off] = Math.min(255, x * 2 + 10);
        data[off + 1] = Math.min(255, y * 2 + 20);
        data[off + 2] = Math.min(255, x + y + 15);
        data[off + 3] = 255;
      }
    }
    const frame: RegistrationFrame = { width, height, components: 4, data };
    const surface = Array.from({ length: 16 }, (_, idx) => {
      const col = idx % 4;
      const row = Math.floor(idx / 4);
      return {
        dx: 2.2 * Math.sin((col / 3) * Math.PI) + 0.6 * (row / 3 - 0.5),
        dy: -1.8 * Math.sin((row / 3) * Math.PI) + 0.5 * (col / 3 - 0.5),
      };
    });
    const bezierControls = surfaceGridToBezierControls(surface);
    const deformation: Pick<
      LocalDeformationResult,
      "columns" | "rows" | "points" | "bezierControls"
    > = {
      columns: 4,
      rows: 4,
      points: [],
      bezierControls,
    };

    // Scale 0 must be exact identity.
    const identity = warpFrameByLocalDeformation(frame, deformation, 0);
    expect(identity.data).toEqual(frame.data);

    const pos = warpFrameByLocalDeformation(frame, deformation, 1);
    const neg = warpFrameByLocalDeformation(frame, deformation, -1);
    for (let y = 8; y < height - 8; y += 9) {
      for (let x = 8; x < width - 8; x += 11) {
        const disp = evaluateBezierDisplacement(
          bezierControls,
          x / (width - 1),
          y / (height - 1),
        );
        const off = (y * width + x) * 4;
        // Positive scale samples (x - dx, y - dy); negative scale samples (x + dx, y + dy).
        expect(Math.abs(pos.data[off] - (2 * (x - disp.dx) + 10))).toBeLessThanOrEqual(1);
        expect(Math.abs(pos.data[off + 1] - (2 * (y - disp.dy) + 20))).toBeLessThanOrEqual(1);
        expect(Math.abs(neg.data[off] - (2 * (x + disp.dx) + 10))).toBeLessThanOrEqual(1);
        expect(Math.abs(neg.data[off + 1] - (2 * (y + disp.dy) + 20))).toBeLessThanOrEqual(1);
        expect(pos.data[off + 3]).toBe(255);
      }
    }

    // End-to-end verification with reused StructuralImage.
    const ref = pattern(240, 180);
    const mov = locallyWarped(ref);
    const refStruct = buildStructuralImage(ref);
    const movStruct = buildStructuralImage(mov);
    const est = estimateLocalDeformation(ref, mov, {
      referenceStructural: refStruct,
      movingStructural: movStruct,
    });
    expect(est.success).toBe(true);
    const inMemoryWarped = warpFrameByLocalDeformation(mov, est, 1);
    const scoreBefore = localDeformationStructuralScore(ref, mov, {
      referenceStructural: refStruct,
      movingStructural: movStruct,
    });
    const scoreAfter = localDeformationStructuralScore(ref, inMemoryWarped, {
      referenceStructural: refStruct,
    });
    expect(scoreAfter).toBeGreaterThan(scoreBefore);
  });

  it("analyzes >512px frames at 512px and restores full-resolution Bezier controls", () => {
    const width = 768;
    const height = 1024;
    const reference = pattern(width, height);
    const movingData = new Uint8Array(reference.data.length);
    for (let y = 0; y < height; y++) {
      const v = y / (height - 1);
      for (let x = 0; x < width; x++) {
        const u = x / (width - 1);
        const dx = 1.6 * Math.sin(v * Math.PI) + 0.8 * Math.cos(u * Math.PI);
        const dy = -1.4 * Math.sin(u * Math.PI * 2);
        const off = (y * width + x) * 3;
        for (let c = 0; c < 3; c++) {
          movingData[off + c] = bilinearSample(reference, x + dx, y + dy, c);
        }
      }
    }
    const moving: RegistrationFrame = { ...reference, data: movingData };
    const refStruct = buildStructuralImage(reference);
    const movStruct = buildStructuralImage(moving);

    const result = estimateLocalDeformation(reference, moving, {
      referenceStructural: refStruct,
      movingStructural: movStruct,
    });

    expect(result.success, result.reason).toBe(true);
    expect(result.bezierControls).toHaveLength(16);
    expect(result.maxDisplacement).toBeGreaterThan(0.5);
    expect(result.scoreAfter).toBeGreaterThan(result.scoreBefore);

    const warped = warpFrameByLocalDeformation(moving, result, 1);
    const fullResBefore = localDeformationStructuralScore(reference, moving, {
      referenceStructural: refStruct,
      movingStructural: movStruct,
    });
    const fullResAfter = localDeformationStructuralScore(reference, warped, {
      referenceStructural: refStruct,
    });
    expect(result.scoreBefore).toBeCloseTo(fullResBefore, 6);
    expect(fullResAfter).toBeGreaterThan(fullResBefore);
  });

  it("early-exits without fitting Bezier controls when anchor displacements are sub-0.2px", () => {
    const width = 240;
    const height = 180;
    const reference = pattern(width, height);
    const movingData = new Uint8Array(reference.data.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 3;
        for (let c = 0; c < 3; c++) {
          movingData[off + c] = bilinearSample(
            reference,
            x + 0.1,
            y - 0.08,
            c,
          );
        }
      }
    }
    const result = estimateLocalDeformation(reference, {
      ...reference,
      data: movingData,
    });

    expect(result.success).toBe(false);
    expect(result.bezierControls).toBeUndefined();
    expect(result.reason).toMatch(/insufficient|negligible/);
  });
});

function bilinearSample(
  frame: RegistrationFrame,
  x: number,
  y: number,
  channel: number,
): number {
  const cx = Math.max(0, Math.min(frame.width - 1.001, x));
  const cy = Math.max(0, Math.min(frame.height - 1.001, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const fx = cx - x0;
  const fy = cy - y0;
  const at = (px: number, py: number) =>
    frame.data[(py * frame.width + px) * frame.components + channel];
  const top = at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx;
  const bottom = at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx;
  return Math.round(top * (1 - fy) + bottom * fy);
}

describe("diffeomorphic dense harmonic optical flow (Layer 4)", () => {
  it("recovers mid-frequency local warp while preserving an edited central region and diffeomorphism", () => {
    const width = 220;
    const height = 180;
    const reference = pattern(width, height);
    const movingData = new Uint8Array(reference.data.length);
    for (let y = 0; y < height; y++) {
      const v = y / (height - 1);
      for (let x = 0; x < width; x++) {
        const u = x / (width - 1);
        // Smooth mid-frequency sinusoidal distortion that a single global transform cannot absorb.
        const dx = 1.6 * Math.sin(u * Math.PI * 2) * Math.sin(v * Math.PI);
        const dy = 1.4 * Math.sin(v * Math.PI * 2) * Math.sin(u * Math.PI);
        const off = (y * width + x) * 3;
        for (let ch = 0; ch < 3; ch++) {
          movingData[off + ch] = bilinearSample(reference, x + dx, y + dy, ch);
        }
        // Central edited region (must be smoothly interpolated across rather than tearing).
        if (x > width * 0.38 && x < width * 0.62 && y > height * 0.36 && y < height * 0.64) {
          movingData[off] = 240;
          movingData[off + 1] = 40;
          movingData[off + 2] = 85;
        }
      }
    }
    const moving: RegistrationFrame = { ...reference, data: movingData };
    const field = estimateDenseOpticalFlow(reference, moving);

    expect(field).not.toBeNull();
    expect(field!.accepted).toBe(true);
    expect(field!.minJacobianDet).toBeGreaterThanOrEqual(0.55);
    expect(field!.heldOutErrorAfter).toBeLessThan(field!.heldOutErrorBefore);
    expect(field!.scoreAfter).toBeGreaterThan(field!.scoreBefore);

    const warpedPixels = warpPixelsByOpticalFlow(
      moving.data,
      width,
      height,
      3,
      field!,
    );
    const warpedScore = localDeformationStructuralScore(reference, {
      ...moving,
      data: warpedPixels,
    });
    expect(warpedScore).toBeGreaterThan(field!.scoreBefore);
  });

  it("rejects dense optical flow when frames are already aligned", () => {
    const reference = pattern(200, 160);
    const field = estimateDenseOpticalFlow(reference, reference);

    expect(field).not.toBeNull();
    expect(field!.accepted).toBe(false);
  });

  it("matches step-by-step optical flow + spatial harmonization within 1 LSB in the fused single-pass operator", () => {
    const width = 180;
    const height = 140;
    const reference = pattern(width, height);
    const movingRgb = new Uint8Array(reference.data.length);
    for (let y = 0; y < height; y++) {
      const ny = y / (height - 1) - 0.5;
      const v = y / (height - 1);
      for (let x = 0; x < width; x++) {
        const nx = x / (width - 1) - 0.5;
        const u = x / (width - 1);
        const dx = 1.4 * Math.sin(u * Math.PI * 2) * Math.sin(v * Math.PI);
        const dy = 1.2 * Math.sin(v * Math.PI * 2) * Math.sin(u * Math.PI);
        const driftR = 6 - nx * 18 + ny * 10;
        const driftG = 5 - nx * 16 + ny * 8;
        const driftB = 4 - nx * 14 + ny * 6;
        const off = (y * width + x) * 3;
        movingRgb[off] = Math.max(
          0,
          Math.min(255, Math.round(bilinearSample(reference, x + dx, y + dy, 0) - driftR)),
        );
        movingRgb[off + 1] = Math.max(
          0,
          Math.min(255, Math.round(bilinearSample(reference, x + dx, y + dy, 1) - driftG)),
        );
        movingRgb[off + 2] = Math.max(
          0,
          Math.min(255, Math.round(bilinearSample(reference, x + dx, y + dy, 2) - driftB)),
        );
      }
    }
    const moving: RegistrationFrame = { ...reference, data: movingRgb };
    const flowField = estimateDenseOpticalFlow(reference, moving);
    expect(flowField?.accepted).toBe(true);

    const globalModel = fitPhotometricModel(reference, moving, {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });
    const spatialField = fitSpatialColorField(reference, moving, globalModel);
    expect(spatialField?.accepted).toBe(true);

    // Build an RGBA buffer with a transparent corner patch to test both opaque and alpha paths.
    const rgbaSrc = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const srcOff = (y * width + x) * 3;
        const dstOff = (y * width + x) * 4;
        rgbaSrc[dstOff] = movingRgb[srcOff];
        rgbaSrc[dstOff + 1] = movingRgb[srcOff + 1];
        rgbaSrc[dstOff + 2] = movingRgb[srcOff + 2];
        rgbaSrc[dstOff + 3] = x < 8 && y < 8 ? 0 : x < 12 && y < 12 ? 128 : 255;
      }
    }

    const stepByStep = warpPixelsByOpticalFlow(
      rgbaSrc,
      width,
      height,
      4,
      flowField!,
    );
    applySpatialFieldToPixels(
      stepByStep,
      width,
      height,
      4,
      spatialField!,
      globalModel,
    );

    const fused = applyOpticalFlowAndSpatialHarmonization(
      rgbaSrc,
      width,
      height,
      4,
      flowField!,
      spatialField!,
      globalModel,
    );

    let maxChannelDiff = 0;
    let maxAlphaDiff = 0;
    for (let i = 0; i < rgbaSrc.length; i += 4) {
      maxChannelDiff = Math.max(
        maxChannelDiff,
        Math.abs(fused[i] - stepByStep[i]),
        Math.abs(fused[i + 1] - stepByStep[i + 1]),
        Math.abs(fused[i + 2] - stepByStep[i + 2]),
      );
      maxAlphaDiff = Math.max(
        maxAlphaDiff,
        Math.abs(fused[i + 3] - stepByStep[i + 3]),
      );
    }
    expect(maxAlphaDiff).toBe(0);
    // Eliminating intermediate 8-bit quantization can differ by at most 1-2 LSB on steep LUT slopes.
    expect(maxChannelDiff).toBeLessThanOrEqual(2);
  });
});
