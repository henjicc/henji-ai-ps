import { describe, expect, it } from "vitest";
import {
  computeAspectRatioDimensions,
  computeNextArtboardPlacement,
  EDIT_RATIO_SAME,
  formatNextArtboardName,
  formatRatioTag,
  isCrossAspectRatio,
  parseAspectRatioValue,
  resolveCreateOutputDestination,
  type ArtboardBounds,
} from "./artboard";

describe("artboard pure helpers", () => {
  it("parses and formats aspect ratios cleanly", () => {
    expect(parseAspectRatioValue("16:9")).toBeCloseTo(16 / 9, 4);
    expect(parseAspectRatioValue("9x16")).toBeCloseTo(9 / 16, 4);
    expect(parseAspectRatioValue("19.5:9")).toBeCloseTo(19.5 / 9, 4);
    expect(parseAspectRatioValue(EDIT_RATIO_SAME)).toBeNull();
    expect(parseAspectRatioValue("auto")).toBeNull();
    expect(parseAspectRatioValue("invalid")).toBeNull();

    expect(formatRatioTag("16:9")).toBe("16x9");
    expect(formatRatioTag("same")).toBe("");
  });

  it("detects cross-aspect-ratio edits with 5% tolerance", () => {
    expect(isCrossAspectRatio(EDIT_RATIO_SAME, 1000, 1000)).toBe(false);
    expect(isCrossAspectRatio("16:9", 1920, 1080)).toBe(false);
    expect(isCrossAspectRatio("16:9", 1900, 1080)).toBe(false);
    expect(isCrossAspectRatio("9:16", 1920, 1080)).toBe(true);
    expect(isCrossAspectRatio("1:1", 1920, 1080)).toBe(true);
  });

  it("routes canvas-attached output destination smartly while honoring manual overrides", () => {
    // Same ratio defaults to current artboard/canvas.
    expect(
      resolveCreateOutputDestination({
        attachCanvas: true,
        selectedRatio: EDIT_RATIO_SAME,
        sourceWidth: 1024,
        sourceHeight: 1024,
      }),
    ).toBe("current");

    // Matching explicit ratio defaults to current.
    expect(
      resolveCreateOutputDestination({
        attachCanvas: true,
        selectedRatio: "16:9",
        sourceWidth: 1920,
        sourceHeight: 1080,
      }),
    ).toBe("current");

    // Cross-ratio auto-switches to new-artboard.
    expect(
      resolveCreateOutputDestination({
        attachCanvas: true,
        selectedRatio: "9:16",
        sourceWidth: 1920,
        sourceHeight: 1080,
      }),
    ).toBe("new-artboard");

    // Manual override always wins.
    expect(
      resolveCreateOutputDestination({
        attachCanvas: true,
        selectedRatio: EDIT_RATIO_SAME,
        sourceWidth: 1024,
        sourceHeight: 1024,
        manualOverride: "new-artboard",
      }),
    ).toBe("new-artboard");
    expect(
      resolveCreateOutputDestination({
        attachCanvas: true,
        selectedRatio: "9:16",
        sourceWidth: 1920,
        sourceHeight: 1080,
        manualOverride: "current",
      }),
    ).toBe("current");
  });

  it("routes detached (pure generate) output destination based on selection & ratio", () => {
    expect(
      resolveCreateOutputDestination({
        attachCanvas: false,
        followSelection: true,
        hasSelection: false,
        selectedRatio: "16:9",
      }),
    ).toBe("current");

    // Explicit ratio with NO active marquee defaults to new-artboard.
    expect(
      resolveCreateOutputDestination({
        attachCanvas: false,
        followSelection: false,
        hasSelection: false,
        selectedRatio: "16:9",
      }),
    ).toBe("new-artboard");

    // Auto / unspecified ratio without selection falls back to current.
    expect(
      resolveCreateOutputDestination({
        attachCanvas: false,
        followSelection: false,
        hasSelection: false,
        selectedRatio: EDIT_RATIO_SAME,
      }),
    ).toBe("current");

    // Explicit ratio WITH matching active marquee defaults to current.
    expect(
      resolveCreateOutputDestination({
        attachCanvas: false,
        followSelection: false,
        hasSelection: true,
        selectedRatio: "16:9",
        sourceWidth: 1920,
        sourceHeight: 1080,
      }),
    ).toBe("current");

    // Explicit mismatched fixed ratio WITH active marquee switches to new-artboard.
    expect(
      resolveCreateOutputDestination({
        attachCanvas: false,
        followSelection: false,
        hasSelection: true,
        selectedRatio: "9:16",
        sourceWidth: 1920,
        sourceHeight: 1080,
      }),
    ).toBe("new-artboard");

    // Manual override wins.
    expect(
      resolveCreateOutputDestination({
        attachCanvas: false,
        followSelection: false,
        hasSelection: true,
        selectedRatio: "16:9",
        manualOverride: "new-artboard",
      }),
    ).toBe("new-artboard");
  });

  it("always targets a new document when none is open and honors it as a manual choice", () => {
    expect(
      resolveCreateOutputDestination({
        attachCanvas: false,
        hasDocument: false,
        manualOverride: "current",
      }),
    ).toBe("new-document");
    expect(
      resolveCreateOutputDestination({
        attachCanvas: true,
        hasDocument: true,
        manualOverride: "new-document",
      }),
    ).toBe("new-document");
  });

  it("arranges new artboards in non-negative 4-per-row grids with PSD warning detection", () => {
    const first = computeNextArtboardPlacement([], 1000, 1000);
    expect(first.bounds).toEqual({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 1000,
      width: 1000,
      height: 1000,
    });
    expect(first.exceedsPsdWarning).toBe(false);

    // 4 artboards in row 1 -> 5th wraps to row 2 at x = 0, y = maxBottom + 100.
    const row1: ArtboardBounds[] = [];
    for (let i = 0; i < 4; i += 1) {
      const placed = computeNextArtboardPlacement(row1, 1000, 1000);
      row1.push(placed.bounds);
    }
    expect(row1[3].left).toBe(3300);
    expect(row1[3].top).toBe(0);

    const fifth = computeNextArtboardPlacement(row1, 1000, 1200);
    expect(fifth.bounds.left).toBe(0);
    expect(fifth.bounds.top).toBe(1100);
    expect(fifth.bounds.left).toBeGreaterThanOrEqual(0);
    expect(fifth.bounds.top).toBeGreaterThanOrEqual(0);

    // Exceeding 12 artboards triggers PSD/PSB warning.
    const twelve: ArtboardBounds[] = [];
    for (let i = 0; i < 12; i += 1) {
      twelve.push(computeNextArtboardPlacement(twelve, 1000, 1000).bounds);
    }
    const thirteenth = computeNextArtboardPlacement(twelve, 1000, 1000);
    expect(thirteenth.exceedsPsdWarning).toBe(true);
  });

  it("generates collision-free artboard names and aspect-preserving dimensions", () => {
    expect(
      formatNextArtboardName({
        baseName: "主视觉.psd",
        ratioLabel: "9:16",
        existingNames: ["画板 1"],
      }),
    ).toBe("主视觉_9x16");

    expect(
      formatNextArtboardName({
        baseName: "主视觉",
        ratioLabel: "9:16",
        existingNames: ["主视觉_9x16", "主视觉_9x16_2"],
      }),
    ).toBe("主视觉_9x16_3");

    const dims = computeAspectRatioDimensions("16:9", 1024, 1024);
    expect(dims).not.toBeNull();
    expect(dims!.width % 8).toBe(0);
    expect(dims!.height % 8).toBe(0);
    expect(dims!.width / dims!.height).toBeCloseTo(16 / 9, 1);

    // Non-extension dots in prompts must NOT be truncated, and `follow` ratio tags stay blank.
    expect(
      formatNextArtboardName({
        baseName: "v2.5 海报设计",
        ratioLabel: "follow",
        existingNames: [],
      }),
    ).toBe("v2.5 海报设计");
    expect(formatRatioTag("follow")).toBe("");
    expect(formatRatioTag("__follow__")).toBe("");
  });

  it("handles negative-coordinate existing artboards cleanly without inverted rects or missed PSD span", () => {
    const negArtboard: ArtboardBounds = {
      left: -2000,
      top: -1500,
      right: -1000,
      bottom: -500,
      width: 1000,
      height: 1000,
    };
    const placed = computeNextArtboardPlacement([negArtboard], 1000, 1000);
    expect(placed.bounds.left).toBeGreaterThanOrEqual(0);
    expect(placed.bounds.top).toBeGreaterThanOrEqual(0);
    expect(placed.bounds.right).toBe(placed.bounds.left + 1000);
    expect(placed.bounds.bottom).toBe(placed.bounds.top + 1000);

    // Wide negative-to-positive span (> 25,000 px) must trigger PSD warning.
    const farNeg: ArtboardBounds = {
      left: -25_000,
      top: 0,
      right: -24_000,
      bottom: 1000,
      width: 1000,
      height: 1000,
    };
    const wide = computeNextArtboardPlacement([farNeg], 1000, 1000);
    expect(wide.exceedsPsdWarning).toBe(true);
  });
});
