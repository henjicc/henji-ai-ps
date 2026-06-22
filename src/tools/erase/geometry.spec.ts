import { describe, it, expect } from "vitest";
import { computeExpandedRegion, mergeRects } from "./geometry";

describe("mergeRects", () => {
  it("merges a single rect unchanged", () => {
    const r = mergeRects([{ left: 10, top: 20, width: 30, height: 40 }]);
    expect(r).toEqual({ left: 10, top: 20, width: 30, height: 40 });
  });

  it("merges two disjoint rects into their bounding box", () => {
    const r = mergeRects([
      { left: 0, top: 0, width: 10, height: 10 },
      { left: 100, top: 100, width: 10, height: 10 },
    ]);
    expect(r).toEqual({ left: 0, top: 0, width: 110, height: 110 });
  });
});

describe("computeExpandedRegion", () => {
  const docSize = { width: 2000, height: 2000 };

  it("expands a small centered box outward with margin", () => {
    const bbox = { left: 900, top: 900, width: 200, height: 200 };
    const region = computeExpandedRegion(bbox, docSize);

    expect(region.left).toBeLessThan(bbox.left);
    expect(region.top).toBeLessThan(bbox.top);
    expect(region.width).toBeGreaterThan(bbox.width);
    expect(region.height).toBeGreaterThan(bbox.height);
    // Fully contains the original bbox.
    expect(region.left).toBeLessThanOrEqual(bbox.left);
    expect(region.top).toBeLessThanOrEqual(bbox.top);
    expect(region.left + region.width).toBeGreaterThanOrEqual(
      bbox.left + bbox.width,
    );
    expect(region.top + region.height).toBeGreaterThanOrEqual(
      bbox.top + bbox.height,
    );
  });

  it("keeps the margin-expanded box's natural ratio when no presets are given", () => {
    const bbox = { left: 900, top: 950, width: 100, height: 50 };
    const region = computeExpandedRegion(bbox, docSize);
    // Margin is uniform on all sides, so the natural (wider-than-tall) shape
    // of the bbox should be preserved, not forced to match anything else.
    expect(region.width).toBeGreaterThan(region.height);
  });

  it("snaps to the closest ratio preset when presets are supplied", () => {
    const bbox = { left: 900, top: 950, width: 300, height: 40 };
    const region = computeExpandedRegion(bbox, docSize, {
      ratioPresets: ["1:1", "16:9"],
    });
    const regionRatio = region.width / region.height;
    // bbox (+margin) lands much closer to 16:9 than to 1:1 — should snap there.
    expect(Math.abs(regionRatio - 16 / 9)).toBeLessThan(0.05);
  });

  it("clamps to document bounds near an edge instead of going negative", () => {
    const bbox = { left: 0, top: 0, width: 50, height: 50 };
    const region = computeExpandedRegion(bbox, docSize);
    expect(region.left).toBeGreaterThanOrEqual(0);
    expect(region.top).toBeGreaterThanOrEqual(0);
    expect(region.left + region.width).toBeLessThanOrEqual(docSize.width);
    expect(region.top + region.height).toBeLessThanOrEqual(docSize.height);
  });

  it("merges two disjoint painted blocks into one expanded region containing both", () => {
    const blockA = { left: 100, top: 100, width: 50, height: 50 };
    const blockB = { left: 800, top: 120, width: 50, height: 50 };
    const bbox = mergeRects([blockA, blockB]);
    const region = computeExpandedRegion(bbox, docSize);

    expect(region.left).toBeLessThanOrEqual(blockA.left);
    expect(region.top).toBeLessThanOrEqual(blockA.top);
    expect(region.left + region.width).toBeGreaterThanOrEqual(
      blockB.left + blockB.width,
    );
  });

  it("caps an oversized region to the document size", () => {
    const bbox = { left: 0, top: 0, width: 1900, height: 1900 };
    const region = computeExpandedRegion(bbox, docSize);
    expect(region.width).toBeLessThanOrEqual(docSize.width);
    expect(region.height).toBeLessThanOrEqual(docSize.height);
    expect(region.left).toBeGreaterThanOrEqual(0);
    expect(region.top).toBeGreaterThanOrEqual(0);
  });

  it("snaps left/top/width/height to multiples of 8 where possible", () => {
    const bbox = { left: 903, top: 911, width: 207, height: 193 };
    const region = computeExpandedRegion(bbox, docSize);
    expect(region.left % 8).toBe(0);
    expect(region.top % 8).toBe(0);
  });
});
