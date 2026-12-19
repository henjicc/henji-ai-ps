import { describe, expect, it } from "vitest";
import {
  appendFullCanvasContextPrompt,
  drawSelectionHighlightBox,
  isPartialSelectionBounds,
} from "./full-canvas-reference";

describe("isPartialSelectionBounds", () => {
  it("returns true for partial local crops and false for full-canvas or near-full selections", () => {
    const doc = { width: 2000, height: 1000 };
    expect(
      isPartialSelectionBounds(
        { left: 200, top: 100, right: 800, bottom: 700, width: 600, height: 600 },
        doc,
      ),
    ).toBe(true);
    expect(
      isPartialSelectionBounds(
        { left: 0, top: 0, right: 2000, bottom: 1000, width: 2000, height: 1000 },
        doc,
      ),
    ).toBe(false);
    // 98% area selection (e.g. slight inset around full canvas) should not attach duplicate
    expect(
      isPartialSelectionBounds(
        { left: 10, top: 5, right: 1990, bottom: 995, width: 1980, height: 990 },
        doc,
      ),
    ).toBe(false);
    expect(isPartialSelectionBounds(null, doc)).toBe(false);
    expect(isPartialSelectionBounds({ left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }, { width: 0, height: 100 })).toBe(false);
  });
});

describe("drawSelectionHighlightBox", () => {
  it("draws a vivid red border around the scaled selection without mutating the source buffer", () => {
    const width = 100;
    const height = 100;
    const source = new Uint8Array(width * height * 3).fill(120);
    const out = drawSelectionHighlightBox(
      source,
      width,
      height,
      3,
      { left: 200, top: 300, right: 600, bottom: 700, width: 400, height: 400 },
      { width: 1000, height: 1000 },
    );

    // Input buffer remains untouched
    expect(source[0]).toBe(120);

    const pixelAt = (x: number, y: number) => {
      const idx = (y * width + x) * 3;
      return [out[idx], out[idx + 1], out[idx + 2]];
    };

    // Outside box remains grey
    expect(pixelAt(10, 10)).toEqual([120, 120, 120]);
    // Inside interior remains grey (not filled solid)
    expect(pixelAt(40, 50)).toEqual([120, 120, 120]);
    // Top-left corner (20, 30) and bottom-right corner (59, 69) are red
    expect(pixelAt(20, 30)).toEqual([255, 28, 28]);
    expect(pixelAt(59, 69)).toEqual([255, 28, 28]);
    // Left and right vertical edges are red
    expect(pixelAt(20, 50)).toEqual([255, 28, 28]);
    expect(pixelAt(59, 50)).toEqual([255, 28, 28]);
  });

  it("sets alpha to 255 along the box when drawing on RGBA buffers", () => {
    const width = 40;
    const height = 40;
    const source = new Uint8Array(width * height * 4);
    const out = drawSelectionHighlightBox(
      source,
      width,
      height,
      4,
      { left: 10, top: 10, right: 30, bottom: 30, width: 20, height: 20 },
      { width: 40, height: 40 },
    );
    const idx = (10 * width + 10) * 4;
    expect([out[idx], out[idx + 1], out[idx + 2], out[idx + 3]]).toEqual([
      255, 28, 28, 255,
    ]);
  });
});

describe("appendFullCanvasContextPrompt", () => {
  it("appends Chinese framing constraint for Chinese prompts with exact image index", () => {
    const out = appendFullCanvasContextPrompt("把手里换成一只红苹果", 3);
    expect(out.startsWith("把手里换成一只红苹果\n")).toBe(true);
    expect(out).toContain("图3");
    expect(out).toContain("红框");
    expect(out).toContain("图1");
    expect(out).toContain("切勿缩放视野");
  });

  it("appends English framing constraint for English prompts or English-only models", () => {
    const enOut = appendFullCanvasContextPrompt("Replace cup with a red apple", 2);
    expect(enOut).toContain("Image 2");
    expect(enOut).toContain("red box");
    expect(enOut).toContain("Image 1");
    expect(enOut).toContain("do not zoom out");

    const forcedEn = appendFullCanvasContextPrompt("换成红苹果", 2, {
      forceEnglish: true,
    });
    expect(forcedEn).toContain("Image 2");
    expect(forcedEn).not.toContain("全局参考说明");
  });

  it("handles empty prompts cleanly without a leading newline", () => {
    const out = appendFullCanvasContextPrompt("   ", 2, { uiLanguage: "zh" });
    expect(out.startsWith("[全局参考说明")).toBe(true);
  });
});
