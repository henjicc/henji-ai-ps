import { describe, expect, it } from "vitest";
import {
  resolveScrubFactor,
  resolveScrubPixelsPerStep,
} from "./numberScrub";

describe("numberScrub", () => {
  it("scales pixels-per-step between 2 and 16 according to total step count", () => {
    expect(resolveScrubPixelsPerStep({ min: 1, max: 4, step: 1 })).toBe(16);
    expect(resolveScrubPixelsPerStep({ min: 0, max: 100, step: 1 })).toBeCloseTo(
      2.4,
      4,
    );
    expect(resolveScrubPixelsPerStep({ min: 0, max: 5000, step: 1 })).toBe(2);
    expect(resolveScrubPixelsPerStep({ step: 1 })).toBe(2);
  });

  it("applies Shift fine (0.1x), Alt coarse (10x), and prioritizes Shift", () => {
    expect(resolveScrubFactor({ shiftKey: false, altKey: false })).toBe(1);
    expect(resolveScrubFactor({ shiftKey: true, altKey: false })).toBe(0.1);
    expect(resolveScrubFactor({ shiftKey: false, altKey: true })).toBe(10);
    expect(resolveScrubFactor({ shiftKey: true, altKey: true })).toBe(0.1);
  });
});
