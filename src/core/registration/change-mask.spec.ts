import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHANGE_MASK_OPTIONS,
  createUnchangedRegistrationFrames,
  detectChangeMask,
  resolveChangeMaskGroupRadius,
} from "./change-mask";
import type { RegistrationFrame } from "./types";

function makeFrame(width: number, height: number): RegistrationFrame {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3;
      data[offset] = (x * 7 + y * 3 + ((x * y) % 29)) % 220;
      data[offset + 1] = (x * 2 + y * 9 + ((x + y) % 31)) % 220;
      data[offset + 2] = (x * 5 + y * 4 + ((x * 3 + y) % 37)) % 220;
    }
  }
  return { width, height, components: 3, data };
}

function cloneFrame(frame: RegistrationFrame): RegistrationFrame {
  return { ...frame, data: new Uint8Array(frame.data) };
}

describe("automatic change mask", () => {
  it("scales grouping radius with analysis-frame size", () => {
    expect(
      resolveChangeMaskGroupRadius(480, 640, DEFAULT_CHANGE_MASK_OPTIONS),
    ).toBe(3);
    expect(
      resolveChangeMaskGroupRadius(640, 640, DEFAULT_CHANGE_MASK_OPTIONS),
    ).toBe(4);
    expect(
      resolveChangeMaskGroupRadius(480, 640, {
        ...DEFAULT_CHANGE_MASK_OPTIONS,
        groupRadius: 7,
      }),
    ).toBe(7);
  });

  it("keeps a coherent edited region and rejects unchanged surroundings", () => {
    const reference = makeFrame(120, 90);
    const moving = cloneFrame(reference);
    for (let y = 31; y < 55; y++) {
      for (let x = 44; x < 78; x++) {
        const offset = (y * moving.width + x) * 3;
        moving.data[offset] = 245;
        moving.data[offset + 1] = 30;
        moving.data[offset + 2] = 45;
      }
    }

    const result = detectChangeMask(
      reference,
      moving,
      { a: 1, b: 0, tx: 0, ty: 0 },
      {
        sensitivity: 55,
        groupRadius: 4,
        expandRadius: 2,
        featherRadius: 2,
      },
    );

    expect(result.diagnostics.reliable).toBe(true);
    expect(result.diagnostics.selectedRegions).toBeGreaterThanOrEqual(1);
    expect(result.diagnostics.maskFraction).toBeGreaterThan(0.04);
    expect(result.diagnostics.maskFraction).toBeLessThan(0.2);
    expect(result.data[43 * result.width + 60]).toBeGreaterThan(200);
    expect(result.data[5 * result.width + 5]).toBe(0);
  });

  it("falls back when the two frames have no coherent edit", () => {
    const reference = makeFrame(100, 80);
    const result = detectChangeMask(reference, cloneFrame(reference), {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });

    expect(result.diagnostics.reliable).toBe(false);
    expect(result.diagnostics.fallbackReason).toBe("no-coherent-change-region");
    expect(result.diagnostics.maskPixels).toBe(0);
  });

  it("groups fragmented evidence and fills the enclosed edited region", () => {
    const reference = makeFrame(160, 110);
    const moving = cloneFrame(reference);
    const paint = (x: number, y: number) => {
      const offset = (y * moving.width + x) * 3;
      moving.data[offset] = 250;
      moving.data[offset + 1] = 20;
      moving.data[offset + 2] = 35;
    };
    // A deliberately broken rectangular frame: grouping should reconnect it,
    // then hole filling should reveal its interior as one solid region.
    for (let x = 48; x <= 112; x++) {
      if (x % 9 !== 0) {
        for (let thickness = 0; thickness < 3; thickness++) {
          paint(x, 34 + thickness);
          paint(x, 72 - thickness);
        }
      }
    }
    for (let y = 34; y <= 72; y++) {
      if (y % 8 !== 0) {
        for (let thickness = 0; thickness < 3; thickness++) {
          paint(48 + thickness, y);
          paint(112 - thickness, y);
        }
      }
    }
    // Strong but spatially isolated noise must not become a retained region.
    paint(12, 12);
    paint(138, 94);

    const result = detectChangeMask(
      reference,
      moving,
      { a: 1, b: 0, tx: 0, ty: 0 },
      {
        sensitivity: 55,
        groupRadius: 5,
        expandRadius: 1,
        featherRadius: 1,
      },
    );

    expect(result.diagnostics.reliable).toBe(true);
    expect(result.diagnostics.selectedRegions).toBe(1);
    expect(result.diagnostics.filledHolePixels).toBeGreaterThan(500);
    expect(result.data[53 * result.width + 80]).toBeGreaterThan(200);
    expect(result.data[12 * result.width + 12]).toBe(0);
  });

  it("does not mistake a global brightness shift for a local edit", () => {
    const reference = makeFrame(100, 80);
    const moving = cloneFrame(reference);
    for (let index = 0; index < moving.data.length; index++) {
      moving.data[index] = Math.min(255, moving.data[index] + 12);
    }
    const result = detectChangeMask(reference, moving, {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });

    expect(result.diagnostics.reliable).toBe(false);
    expect(result.diagnostics.maskFraction).toBeLessThan(0.01);
  });

  it("excludes the same edited region from reference and moving coordinates", () => {
    const reference = makeFrame(12, 8);
    const moving = cloneFrame(reference);
    const data = new Uint8Array(12 * 8);
    data[3 * 12 + 5] = 255;
    const mask = detectChangeMask(reference, moving, {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });
    mask.data = data;
    const unchanged = createUnchangedRegistrationFrames(
      reference,
      moving,
      { a: 1, b: 0, tx: 2, ty: 1 },
      mask,
    );

    expect(unchanged.reference.validMask?.[3 * 12 + 5]).toBe(0);
    // Moving (3, 2) maps to reference (5, 3).
    expect(unchanged.moving.validMask?.[2 * 12 + 3]).toBe(0);
    expect(unchanged.moving.validMask?.[2 * 12 + 4]).toBe(255);
  });

  it("downsamples large (>512px) frames to analysisMaxEdge and restores full-resolution mask", () => {
    const width = 768;
    const height = 1024;
    const reference = makeFrame(width, height);
    const shiftX = 6;
    const shiftY = -4;
    const movingData = new Uint8Array(reference.data.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const rx = Math.max(0, Math.min(width - 1, x + shiftX));
        const ry = Math.max(0, Math.min(height - 1, y + shiftY));
        const srcOff = (ry * width + rx) * 3;
        const dstOff = (y * width + x) * 3;
        movingData[dstOff] = reference.data[srcOff];
        movingData[dstOff + 1] = reference.data[srcOff + 1];
        movingData[dstOff + 2] = reference.data[srcOff + 2];
      }
    }
    // Coherent edited block in moving coordinates (~6% of frame area).
    for (let y = 320; y < 560; y++) {
      for (let x = 240; x < 440; x++) {
        const off = (y * width + x) * 3;
        movingData[off] = 245;
        movingData[off + 1] = 25;
        movingData[off + 2] = 40;
      }
    }
    const moving: RegistrationFrame = { ...reference, data: movingData };
    const transform = { a: 1, b: 0, tx: shiftX, ty: shiftY };

    const downsampled = detectChangeMask(reference, moving, transform);
    const fullRes = detectChangeMask(reference, moving, transform, {
      analysisMaxEdge: 0,
    });

    expect(downsampled.width).toBe(width);
    expect(downsampled.height).toBe(height);
    expect(downsampled.data.length).toBe(width * height);
    expect(downsampled.diagnostics.width).toBe(width);
    expect(downsampled.diagnostics.height).toBe(height);
    expect(downsampled.diagnostics.reliable).toBe(true);
    expect(downsampled.diagnostics.selectedRegions).toBeGreaterThanOrEqual(1);
    expect(
      Math.abs(
        downsampled.diagnostics.maskFraction - fullRes.diagnostics.maskFraction,
      ),
    ).toBeLessThan(0.03);
    // Reference center of edited block: (340 + shiftX, 440 + shiftY) = (346, 436).
    expect(downsampled.data[436 * width + 346]).toBeGreaterThan(200);
    expect(downsampled.data[32 * width + 32]).toBe(0);

    const unchanged = createUnchangedRegistrationFrames(
      reference,
      moving,
      transform,
      downsampled,
    );
    expect(unchanged.reference.validMask?.[436 * width + 346]).toBe(0);
    expect(unchanged.reference.validMask?.[32 * width + 32]).toBe(255);
    expect(unchanged.moving.validMask?.[440 * width + 340]).toBe(0);
  });
});
