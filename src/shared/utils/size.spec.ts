import { describe, it, expect } from "vitest";
import {
  parseRatio,
  findClosestRatio,
  expandToRatio,
  calculateAutoSizeDimensions,
  clampToMaxPixels,
} from "./size";

describe("parseRatio", () => {
  it("parses a valid ratio string", () => {
    expect(parseRatio("16:9")).toEqual({ w: 16, h: 9, ratio: 16 / 9 });
  });
  it("returns null for malformed input", () => {
    expect(parseRatio("16-9")).toBeNull();
    expect(parseRatio("1:0")).toBeNull();
    expect(parseRatio("abc")).toBeNull();
  });
});

describe("findClosestRatio", () => {
  const ratios = ["1:1", "16:9", "9:16", "4:3"];
  it("picks the nearest ratio from a custom list", () => {
    expect(findClosestRatio(1920, 1080, ratios)?.ratioStr).toBe("16:9");
    expect(findClosestRatio(1000, 1000, ratios)?.ratioStr).toBe("1:1");
    expect(findClosestRatio(1080, 1920, ratios)?.ratioStr).toBe("9:16");
  });
});

describe("expandToRatio", () => {
  it("grows height when the source is wider than target", () => {
    expect(expandToRatio(200, 100, 1)).toEqual({ width: 200, height: 200 });
  });
  it("grows width when the source is taller than target", () => {
    expect(expandToRatio(100, 200, 1)).toEqual({ width: 200, height: 200 });
  });
  it("leaves matching ratios unchanged", () => {
    expect(expandToRatio(160, 90, 16 / 9)).toEqual({ width: 160, height: 90 });
  });
});

describe("calculateAutoSizeDimensions", () => {
  it("scales up to ~4MP for 2K mode", () => {
    const r = calculateAutoSizeDimensions(1024, 1024, "2K");
    expect(r.width * r.height).toBeGreaterThanOrEqual(4194304);
  });
  it("scales to ~16MP for 4K mode", () => {
    const r = calculateAutoSizeDimensions(1024, 1024, "4K");
    expect(r.width * r.height).toBeLessThanOrEqual(16777216);
    expect(r.width * r.height).toBeGreaterThan(15000000);
  });
});

describe("clampToMaxPixels", () => {
  it("keeps sizes within budget unchanged", () => {
    expect(clampToMaxPixels(1000, 1000, 16777216)).toEqual({
      width: 1000,
      height: 1000,
    });
  });
  it("shrinks oversized dimensions while keeping ratio", () => {
    const r = clampToMaxPixels(8000, 8000, 16777216);
    expect(r.width * r.height).toBeLessThanOrEqual(16777216);
    expect(r.width).toBe(r.height);
  });
});
