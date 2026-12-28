import { describe, expect, it } from "vitest";
import {
  applyCompiledPhotometric,
  buildAffineCurvePoints,
  compilePhotometricTransform,
  oklabDiffFromRgbInto,
  rgbToOklabInto,
} from "./photometric-curves";
import { fitPhotometricModel } from "./photometric";
import {
  applySpatialFieldToPixels,
  fitSpatialColorField,
} from "./spatial-harmonization";
import type { RegistrationFrame } from "./types";

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

describe("photometric Photoshop curves", () => {
  it("keeps the identity endpoints and midpoint", () => {
    expect(buildAffineCurvePoints(1, 0)).toContainEqual({
      input: 128,
      output: 128,
    });
  });

  it("adds a knee when an affine correction clips shadows", () => {
    const points = buildAffineCurvePoints(1.2, -12);
    expect(points).toContainEqual({ input: 10, output: 0 });
    expect(points).toContainEqual({ input: 128, output: 142 });
    expect(points.at(-1)).toEqual({ input: 255, output: 255 });
  });

  it("corrects an 85% bright blue sky cast without turning 15% dark gray buildings greenish-yellow", () => {
    const width = 240;
    const height = 180;
    const horizonY = Math.round(height * 0.85); // 153: top 85% sky, bottom 15% dark building
    const refData = new Uint8Array(width * height * 3);
    const movData = new Uint8Array(width * height * 3);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 3;
        if (y < horizonY) {
          // Smooth bright blue sky with soft cloud brightness variation (L ~ 170..215).
          const vGrad = y / horizonY;
          const cloud =
            16 * Math.sin(x * 0.045) * Math.cos(y * 0.035) +
            8 * Math.sin((x + y) * 0.02);
          const rr = clampByte(118 + vGrad * 28 + cloud);
          const rg = clampByte(172 + vGrad * 22 + cloud * 0.85);
          const rb = clampByte(224 + vGrad * 14 + cloud * 0.5);
          refData[off] = rr;
          refData[off + 1] = rg;
          refData[off + 2] = rb;

          // Sky-only warm/cyan-deficient cast whose internal slope would extrapolate
          // gain_B > 1 and bias_B << 0 into shadows if fitted with an unguarded RGB line.
          const skyFactor = clampByte(rb) > 232 ? 0.45 : 1.0;
          movData[off] = clampByte(rr + 8 * skyFactor);
          movData[off + 1] = clampByte(rg + 5 * skyFactor);
          movData[off + 2] = clampByte(rb - 24 * skyFactor);
        } else {
          // Textured neutral dark-gray architectural facade (L ~ 45..70, high gradient).
          const windowGrid =
            (x % 12 < 5 && (y - horizonY) % 8 < 4 ? -10 : 8) +
            4 * Math.sin(x * 0.7) * Math.cos(y * 0.6);
          const gray = clampByte(58 + windowGrid);
          refData[off] = gray;
          refData[off + 1] = gray;
          refData[off + 2] = gray;
          // Unbiased neutral dark building in the generated image.
          movData[off] = gray;
          movData[off + 1] = gray;
          movData[off + 2] = gray;
        }
      }
    }

    const reference: RegistrationFrame = {
      width,
      height,
      components: 3,
      data: refData,
    };
    const moving: RegistrationFrame = {
      width,
      height,
      components: 3,
      data: movData,
    };

    const model = fitPhotometricModel(reference, moving, {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });
    expect(model).not.toBeNull();
    expect(model!.accepted).toBe(true);

    const compiled = compilePhotometricTransform(model);
    expect(compiled).not.toBeNull();

    let skyBeforeSq = 0;
    let skyAfterSq = 0;
    let skyCount = 0;
    let shadowAfterSq = 0;
    let shadowAbsRB = 0;
    let shadowAbsGB = 0;
    let shadowSumDa = 0;
    let shadowSumDb = 0;
    let shadowCount = 0;
    const refLab = new Float64Array(3);
    const diffLab = new Float64Array(3);

    for (let y = 2; y < height - 2; y++) {
      for (let x = 2; x < width - 2; x++) {
        const off = (y * width + x) * 3;
        const rr = refData[off];
        const rg = refData[off + 1];
        const rb = refData[off + 2];
        const mr = movData[off];
        const mg = movData[off + 1];
        const mb = movData[off + 2];
        const [pr, pg, pb] = applyCompiledPhotometric(compiled!, mr, mg, mb);

        if (y < horizonY - 4) {
          skyBeforeSq +=
            ((rr - mr) ** 2 + (rg - mg) ** 2 + (rb - mb) ** 2) / 3;
          skyAfterSq +=
            ((rr - pr) ** 2 + (rg - pg) ** 2 + (rb - pb) ** 2) / 3;
          skyCount++;
        } else if (y >= horizonY + 3) {
          shadowAfterSq +=
            ((rr - pr) ** 2 + (rg - pg) ** 2 + (rb - pb) ** 2) / 3;
          shadowAbsRB += Math.abs(pr - pb);
          shadowAbsGB += Math.abs(pg - pb);
          rgbToOklabInto(rr, rg, rb, refLab, 0);
          oklabDiffFromRgbInto(
            refLab[0],
            refLab[1],
            refLab[2],
            pr,
            pg,
            pb,
            diffLab,
          );
          shadowSumDa += diffLab[1];
          shadowSumDb += diffLab[2];
          shadowCount++;
        }
      }
    }

    const skyRmseBefore = Math.sqrt(skyBeforeSq / skyCount);
    const skyRmseAfter = Math.sqrt(skyAfterSq / skyCount);
    const shadowRmseAfter = Math.sqrt(shadowAfterSq / shadowCount);
    const meanShadowRB = shadowAbsRB / shadowCount;
    const meanShadowGB = shadowAbsGB / shadowCount;
    const shadowChromaBias = Math.hypot(
      shadowSumDa / shadowCount,
      shadowSumDb / shadowCount,
    );

    expect(skyRmseAfter).toBeLessThan(skyRmseBefore * 0.45);
    expect(shadowRmseAfter).toBeLessThan(3.5);
    expect(meanShadowRB).toBeLessThan(2.5);
    expect(meanShadowGB).toBeLessThan(2.5);
    expect(shadowChromaBias).toBeLessThan(0.7);
  });

  it("prevents bright-sky spatial residuals from bleeding across a skyline into dark neutral buildings", () => {
    const width = 240;
    const height = 180;
    const horizonY = Math.round(height * 0.8); // 144: bright sky above, dark building below
    const refData = new Uint8Array(width * height * 3);
    const movData = new Uint8Array(width * height * 3);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 3;
        const nx = x / (width - 1) - 0.5;
        if (y < horizonY) {
          // Bright blue sky (L ~ 195) with strong left-to-right spatial cast.
          const rr = clampByte(135 + 10 * Math.sin(x * 0.03));
          const rg = clampByte(188 + 8 * Math.cos(y * 0.04));
          const rb = clampByte(232 + 6 * Math.sin((x + y) * 0.02));
          refData[off] = rr;
          refData[off + 1] = rg;
          refData[off + 2] = rb;

          // Strong chromatic spatial drift right down to the skyline boundary.
          const driftR = 14 * (nx * 2);
          const driftG = 12 * (nx * 2);
          const driftB = -16 * (nx * 2);
          movData[off] = clampByte(rr - driftR);
          movData[off + 1] = clampByte(rg - driftG);
          movData[off + 2] = clampByte(rb - driftB);
        } else {
          // Dark neutral gray building (L ~ 55) with zero spatial drift.
          const detail = (x % 10 < 4 && (y - horizonY) % 6 < 3 ? -8 : 7);
          const gray = clampByte(56 + detail);
          refData[off] = gray;
          refData[off + 1] = gray;
          refData[off + 2] = gray;
          movData[off] = gray;
          movData[off + 1] = gray;
          movData[off + 2] = gray;
        }
      }
    }

    const reference: RegistrationFrame = {
      width,
      height,
      components: 3,
      data: refData,
    };
    const moving: RegistrationFrame = {
      width,
      height,
      components: 3,
      data: movData,
    };

    const spatial = fitSpatialColorField(reference, moving, null);
    expect(spatial).not.toBeNull();
    expect(spatial!.rejectionReason).toBeUndefined();
    expect(spatial!.accepted).toBe(true);
    expect(spatial!.rmse).toBeLessThan(spatial!.baselineRmse * 0.5);

    const out = new Uint8Array(movData);
    applySpatialFieldToPixels(out, width, height, 3, spatial!, null);

    let skyBeforeSq = 0;
    let skyAfterSq = 0;
    let skyCount = 0;
    let buildingAfterSq = 0;
    let buildingAbsRB = 0;
    let buildingAbsGB = 0;
    let buildingSumDa = 0;
    let buildingSumDb = 0;
    let buildingCount = 0;
    const refLab = new Float64Array(3);
    const diffLab = new Float64Array(3);

    for (let y = 2; y < height - 2; y++) {
      for (let x = 2; x < width - 2; x++) {
        const off = (y * width + x) * 3;
        const rr = refData[off];
        const rg = refData[off + 1];
        const rb = refData[off + 2];
        const pr = out[off];
        const pg = out[off + 1];
        const pb = out[off + 2];
        if (y < horizonY - 6) {
          skyBeforeSq +=
            ((rr - movData[off]) ** 2 +
              (rg - movData[off + 1]) ** 2 +
              (rb - movData[off + 2]) ** 2) /
            3;
          skyAfterSq +=
            ((rr - pr) ** 2 + (rg - pg) ** 2 + (rb - pb) ** 2) / 3;
          skyCount++;
        } else if (y >= horizonY + 2) {
          buildingAfterSq +=
            ((rr - pr) ** 2 + (rg - pg) ** 2 + (rb - pb) ** 2) / 3;
          buildingAbsRB += Math.abs(pr - pb);
          buildingAbsGB += Math.abs(pg - pb);
          rgbToOklabInto(rr, rg, rb, refLab, 0);
          oklabDiffFromRgbInto(
            refLab[0],
            refLab[1],
            refLab[2],
            pr,
            pg,
            pb,
            diffLab,
          );
          buildingSumDa += diffLab[1];
          buildingSumDb += diffLab[2];
          buildingCount++;
        }
      }
    }

    expect(Math.sqrt(skyAfterSq / skyCount)).toBeLessThan(
      Math.sqrt(skyBeforeSq / skyCount) * 0.45,
    );
    expect(Math.sqrt(buildingAfterSq / buildingCount)).toBeLessThan(2.0);
    expect(buildingAbsRB / buildingCount).toBeLessThan(1.5);
    expect(buildingAbsGB / buildingCount).toBeLessThan(1.5);
    expect(
      Math.hypot(
        buildingSumDa / buildingCount,
        buildingSumDb / buildingCount,
      ),
    ).toBeLessThan(0.6);
  });

  it("adapts sampling density and seam weighting for small-fraction validMask outpaint regions (25% valid area)", () => {
    // 25% valid original region on the right quarter (x in [240..320)) + 75% unrelated outpainted pixels.
    const width = 320;
    const height = 240;
    const seamX = 240; // 80x240 valid area = 25% of 320x240
    const refData = new Uint8Array(width * height * 3);
    const movData = new Uint8Array(width * height * 3);
    const validMask = new Uint8Array(width * height);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const off = idx * 3;
        if (x >= seamX) {
          validMask[idx] = 255;
          // Rich multi-tone gradient inside the 25% valid region.
          const rr = clampByte(70 + ((x - seamX) / 80) * 110 + 14 * Math.sin(y * 0.08));
          const rg = clampByte(65 + (y / height) * 115 + 12 * Math.cos(x * 0.09));
          const rb = clampByte(80 + (((x - seamX) + y) / 320) * 100);
          refData[off] = rr;
          refData[off + 1] = rg;
          refData[off + 2] = rb;

          // Warm + slightly brighter color shift on the AI output (especially pronounced near seamX).
          const nearSeamWeight = x < seamX + 24 ? 1.0 : 0.85;
          movData[off] = clampByte(rr + 18 * nearSeamWeight);
          movData[off + 1] = clampByte(rg - 10 * nearSeamWeight);
          movData[off + 2] = clampByte(rb - 16 * nearSeamWeight);
        } else {
          // Unrelated outpainted pixels outside validMask (must be ignored by photometric fit).
          refData[off] = 0;
          refData[off + 1] = 255;
          refData[off + 2] = 0;
          movData[off] = (x * 7 + y * 3) & 255;
          movData[off + 1] = (x * 3 + y * 11) & 255;
          movData[off + 2] = 190;
        }
      }
    }

    const reference: RegistrationFrame = {
      width,
      height,
      components: 3,
      data: refData,
      validMask,
    };
    const moving: RegistrationFrame = {
      width,
      height,
      components: 3,
      data: movData,
    };

    const model = fitPhotometricModel(reference, moving, {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });
    expect(model).not.toBeNull();
    expect(model!.accepted, JSON.stringify(model)).toBe(true);
    expect(model!.validationSamples).toBeGreaterThanOrEqual(400);
    expect(model!.baselineSeamRmse).toBeGreaterThan(10);
    expect(model!.seamRmse).toBeLessThan(model!.baselineSeamRmse! * 0.35);

    const compiled = compilePhotometricTransform(model);
    expect(compiled).not.toBeNull();
    let seamBeforeSq = 0;
    let seamAfterSq = 0;
    let seamCount = 0;
    for (let y = 4; y < height - 4; y++) {
      for (let x = seamX + 1; x < seamX + 18; x++) {
        const off = (y * width + x) * 3;
        const rr = refData[off];
        const rg = refData[off + 1];
        const rb = refData[off + 2];
        const [pr, pg, pb] = applyCompiledPhotometric(
          compiled!,
          movData[off],
          movData[off + 1],
          movData[off + 2],
        );
        seamBeforeSq +=
          ((rr - movData[off]) ** 2 +
            (rg - movData[off + 1]) ** 2 +
            (rb - movData[off + 2]) ** 2) /
          3;
        seamAfterSq +=
          ((rr - pr) ** 2 + (rg - pg) ** 2 + (rb - pb) ** 2) / 3;
        seamCount++;
      }
    }
    expect(Math.sqrt(seamAfterSq / seamCount)).toBeLessThan(
      Math.sqrt(seamBeforeSq / seamCount) * 0.35,
    );
  });

  it("fits outpaint-mode Stage 3a spatial harmonization on interior validMask and decays smoothly into expanded margins", () => {
    const width = 200;
    const height = 200;
    const refData = new Uint8Array(width * height * 3);
    const movData = new Uint8Array(width * height * 3);
    const validMask = new Uint8Array(width * height);
    // Original image sits in the center [40..160) x [40..160); all 4 outer canvas edges are expanded (validMask = 0).
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const off = idx * 3;
        const inCore = x >= 40 && x < 160 && y >= 40 && y < 160;
        const rr = clampByte(115 + Math.sin(x * 0.08) * 35 + Math.cos(y * 0.06) * 20);
        const rg = clampByte(120 + Math.cos(x * 0.07) * 30 + Math.sin(y * 0.08) * 20);
        const rb = clampByte(125 + Math.sin((x + y) * 0.05) * 30);
        if (inCore) {
          validMask[idx] = 255;
          refData[off] = rr;
          refData[off + 1] = rg;
          refData[off + 2] = rb;
          // Spatially varying warm-left / cool-right drift that a global curve alone cannot remove.
          const u = (x - 100) / 60; // -1 at left seam, +1 at right seam
          movData[off] = clampByte(rr + u * 11);
          movData[off + 1] = clampByte(rg);
          movData[off + 2] = clampByte(rb - u * 11);
        } else {
          refData[off] = 255;
          refData[off + 1] = 0;
          refData[off + 2] = 255;
          movData[off] = rr;
          movData[off + 1] = rg;
          movData[off + 2] = rb;
        }
      }
    }

    const reference: RegistrationFrame = {
      width,
      height,
      components: 3,
      data: refData,
      validMask,
    };
    const moving: RegistrationFrame = {
      width,
      height,
      components: 3,
      data: movData,
    };

    // Standard mode rejects because none of the 4 outer canvas borders are anchored.
    const defaultSpatial = fitSpatialColorField(reference, moving, null);
    expect(defaultSpatial?.accepted ?? false).toBe(false);

    // Outpaint mode anchors on the validMask interior seam and eliminates spatial seam drift.
    const outpaintSpatial = fitSpatialColorField(
      reference,
      moving,
      null,
      undefined,
      { mode: "outpaint" },
    );
    expect(outpaintSpatial).not.toBeNull();
    expect(outpaintSpatial!.accepted, JSON.stringify(outpaintSpatial)).toBe(true);
    expect(outpaintSpatial!.seamRmse).toBeLessThan(
      outpaintSpatial!.baselineSeamRmse * 0.45,
    );

    // Screened decay: far outer margin delta magnitude must be smaller than the seam delta.
    const gw = outpaintSpatial!.gridWidth;
    const gh = outpaintSpatial!.gridHeight;
    const midY = Math.floor(gh / 2);
    const seamLeftCell = Math.floor((42 / width) * gw);
    const farLeftCell = 0;
    const seamMag = Math.abs(outpaintSpatial!.deltas[(midY * gw + seamLeftCell) * 3]);
    const farMag = Math.abs(outpaintSpatial!.deltas[(midY * gw + farLeftCell) * 3]);
    expect(seamMag).toBeGreaterThan(4);
    expect(farMag).toBeLessThan(seamMag);
  });
});
