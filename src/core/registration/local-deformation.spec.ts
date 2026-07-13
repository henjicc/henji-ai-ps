import { describe, expect, it } from "vitest";
import {
  estimateLocalDeformation,
  scaleLocalDeformation,
} from "./local-deformation";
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
});
