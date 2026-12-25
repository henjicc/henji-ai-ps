import { describe, expect, it } from "vitest";
import { computeReferenceResizeTarget } from "./reference-image-resize";

describe("computeReferenceResizeTarget", () => {
  it("keeps compact reference images untouched without re-encoding", () => {
    expect(computeReferenceResizeTarget(1280, 720, 420_000)).toEqual({
      width: 1280,
      height: 720,
      shouldReencode: false,
    });
  });

  it("downscales oversized images proportionally to maxEdge 2048", () => {
    expect(computeReferenceResizeTarget(4096, 2048, 1_000_000)).toEqual({
      width: 2048,
      height: 1024,
      shouldReencode: true,
    });
    expect(computeReferenceResizeTarget(1500, 3000, 900_000)).toEqual({
      width: 1024,
      height: 2048,
      shouldReencode: true,
    });
  });

  it("marks bloated within-bound files (> 2.5 MB) for re-encoding at original dimensions", () => {
    expect(computeReferenceResizeTarget(1920, 1080, 6 * 1024 * 1024)).toEqual({
      width: 1920,
      height: 1080,
      shouldReencode: true,
    });
  });

  it("handles invalid dimensions safely", () => {
    expect(computeReferenceResizeTarget(0, 100, 1024)).toEqual({
      width: 0,
      height: 0,
      shouldReencode: false,
    });
  });
});
