import { describe, expect, it } from "vitest";
import {
  clampLightboxPan,
  clampLightboxZoom,
  computeFitSize,
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  resolveWheelZoom,
  zoomAroundPoint,
} from "./lightboxTransform";

describe("lightboxTransform", () => {
  it("scales small placeholder thumbnails up to fill stage while preserving aspect ratio", () => {
    const portrait = computeFitSize(75, 112, 320, 600, 12);
    expect(portrait.width).toBe(296);
    expect(portrait.height).toBeCloseTo(442, 0);

    const landscape = computeFitSize(1920, 1080, 320, 600, 12);
    expect(landscape.width).toBe(296);
    expect(landscape.height).toBeCloseTo(167, 0);
  });

  it("keeps pan centered when image fits inside stage and clamps overflow when zoomed", () => {
    expect(clampLightboxPan(120, -80, 200, 200, 320, 500, 1)).toEqual({
      tx: 0,
      ty: 0,
    });

    // At 3x zoom: 600x600 in 320x500 stage -> maxTx = (600-320)/2 + 24 = 164, maxTy = (600-500)/2 + 24 = 74
    expect(clampLightboxPan(999, -999, 200, 200, 320, 500, 3)).toEqual({
      tx: 164,
      ty: -74,
    });
  });

  it("anchors zoom around cursor position and resets pan on zoom-out to fit", () => {
    // Cursor at (+60, -40) from center while zooming 1x -> 3x on a 300x500 fitted image in 320x520 stage
    const zoomed = zoomAroundPoint(
      { zoom: 1, tx: 0, ty: 0 },
      3,
      60,
      -40,
      300,
      500,
      320,
      520,
    );
    expect(zoomed.zoom).toBe(3);
    // Point under cursor shifts opposite to cursor offset to stay pinned under pointer
    expect(zoomed.tx).toBe(-120);
    expect(zoomed.ty).toBe(80);

    const reset = zoomAroundPoint(zoomed, 1, 0, 0, 300, 500, 320, 520);
    expect(reset).toEqual({ zoom: 1, tx: 0, ty: 0 });
  });

  it("clamps zoom bounds cleanly for wheel and direct values", () => {
    expect(clampLightboxZoom(0.01)).toBe(LIGHTBOX_MIN_ZOOM);
    expect(clampLightboxZoom(99)).toBe(LIGHTBOX_MAX_ZOOM);
    expect(resolveWheelZoom(1, -120)).toBeGreaterThan(1);
    expect(resolveWheelZoom(1, 120)).toBeLessThan(1);
  });
});
