import { describe, expect, it } from "vitest";
import {
  OUTPAINT_PADDING_BLUE,
  OUTPAINT_PADDING_GREEN,
  OUTPAINT_PADDING_MAGENTA,
  OUTPAINT_PADDING_RED,
  buildInwardFeatheredOutpaintMask,
  buildOutpaintPrompt,
  chooseAdaptivePaddingColor,
  chooseLeastPresentVividColor,
  composeOutpaintInputCanvas,
  computeDefaultFeatherWidth,
  computeExpansionFromCropDescriptor,
  computeExpansionFromPreset,
  computeSupersetOutpaintRect,
  fillOutpaintRegionMirrorBlur,
  makeOutpaintRect,
  planOutpaintExecution,
} from "./index";

describe("computeExpansionFromPreset", () => {
  it("expands outward only for aspect-ratio presets without cropping", () => {
    // 1000x1000 -> 16:9 expands width to 1778, keeps height 1000
    const wide = computeExpansionFromPreset(1000, 1000, "16:9", "center");
    expect(wide).toEqual({ top: 0, right: 389, bottom: 0, left: 389 });
    expect(1000 + wide.left + wide.right).toBe(1778);
    expect(1000 + wide.top + wide.bottom).toBe(1000);

    // 1920x1080 -> 4:3 expands height to 1440, keeps width 1920
    const tall = computeExpansionFromPreset(1920, 1080, "4:3", "top");
    expect(tall).toEqual({ top: 0, right: 0, bottom: 360, left: 0 });

    // Matching ratio produces zero expansion
    expect(computeExpansionFromPreset(1920, 1080, "16:9", "center")).toEqual({
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    });
  });

  it("distributes scale presets accurately across nine-grid anchors", () => {
    // 1000x800 * 1.25x => extraW = 250, extraH = 200
    expect(computeExpansionFromPreset(1000, 800, "1.25x", "center")).toEqual({
      top: 100,
      right: 125,
      bottom: 100,
      left: 125,
    });
    expect(computeExpansionFromPreset(1000, 800, "1.25x", "top-left")).toEqual({
      top: 0,
      right: 250,
      bottom: 200,
      left: 0,
    });
    expect(
      computeExpansionFromPreset(1000, 800, "1.25x", "bottom-right"),
    ).toEqual({
      top: 200,
      right: 0,
      bottom: 0,
      left: 250,
    });
    expect(computeExpansionFromPreset(1000, 800, "1.5x", "left")).toEqual({
      top: 200,
      right: 500,
      bottom: 200,
      left: 0,
    });
    expect(computeExpansionFromPreset(1001, 1000, "2x", "center")).toEqual({
      top: 500,
      right: 501,
      bottom: 500,
      left: 500,
    });
  });
});

describe("computeExpansionFromCropDescriptor", () => {
  it("converts distanceUnit at 300 DPI and pixelsUnit accurately", () => {
    // At 300 DPI: 72 pt = 300 px, 36 pt = 150 px.
    // Source 1200x900 (288pt x 216pt). Expand left 300px, top 150px, right 300px, bottom 150px.
    const distResult = computeExpansionFromCropDescriptor(
      1200,
      900,
      300,
      {
        left: { _unit: "distanceUnit", _value: -72 },
        top: { _unit: "distanceUnit", _value: -36 },
        right: { _unit: "distanceUnit", _value: 288 + 72 },
        bottom: { _unit: "distanceUnit", _value: 216 + 36 },
      },
      0,
    );
    expect(distResult.ok).toBe(true);
    if (distResult.ok) {
      expect(distResult.expansion).toEqual({
        top: 150,
        right: 300,
        bottom: 150,
        left: 300,
      });
      expect(distResult.targetWidth).toBe(1800);
      expect(distResult.targetHeight).toBe(1200);
      expect(distResult.originalRectInTarget).toEqual(
        makeOutpaintRect(300, 150, 1500, 1050),
      );
      expect(distResult.hasCrop).toBe(false);
    }

    const pxResult = computeExpansionFromCropDescriptor(1000, 800, 72, {
      left: { _unit: "pixelsUnit", _value: 0 },
      top: { _unit: "pixelsUnit", _value: -120 },
      right: { _unit: "pixelsUnit", _value: 1400 },
      bottom: 800,
    });
    expect(pxResult.ok).toBe(true);
    if (pxResult.ok) {
      expect(pxResult.expansion).toEqual({
        top: 120,
        right: 400,
        bottom: 0,
        left: 0,
      });
      expect(pxResult.originalRectInTarget).toEqual(
        makeOutpaintRect(0, 120, 1000, 920),
      );
    }
  });

  it("rejects rotated crops and non-expanding crops, and maps mixed expand+crop rects", () => {
    expect(
      computeExpansionFromCropDescriptor(
        1000,
        1000,
        72,
        { left: -100, top: 0, right: 1100, bottom: 1000 },
        0.5,
      ),
    ).toEqual({ ok: false, reason: "rotated_crop_unsupported" });

    // Pure inward crop (no expansion on any side)
    expect(
      computeExpansionFromCropDescriptor(
        1000,
        1000,
        72,
        { left: 50, top: 50, right: 900, bottom: 900 },
        0.005,
      ),
    ).toEqual({ ok: false, reason: "no_expansion" });

    // Mixed: crop 100px off left while expanding 250px on right
    const mixed = computeExpansionFromCropDescriptor(1000, 800, 72, {
      left: 100,
      top: 0,
      right: 1250,
      bottom: 800,
    });
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.expansion).toEqual({ top: 0, right: 250, bottom: 0, left: 0 });
      expect(mixed.targetWidth).toBe(1150);
      expect(mixed.targetHeight).toBe(800);
      expect(mixed.keptSourceRect).toEqual(makeOutpaintRect(100, 0, 1000, 800));
      expect(mixed.originalRectInTarget).toEqual(
        makeOutpaintRect(0, 0, 900, 800),
      );
      expect(mixed.hasCrop).toBe(true);
    }
  });
});

describe("planOutpaintExecution", () => {
  it("selects whole for forced whole, small auto images, and 3/4-edge auto expansions", () => {
    const smallAuto = planOutpaintExecution({
      origW: 1200,
      origH: 1000,
      expansion: { top: 0, right: 400, bottom: 0, left: 0 },
      mode: "auto",
      modelMaxEdge: 1024,
    });
    expect(smallAuto.effectiveMode).toBe("whole");
    expect(smallAuto.totalCalls).toBe(1);
    expect(smallAuto.stages).toHaveLength(1);
    expect(smallAuto.stages[0][0].includeFullCanvasRef).toBe(false);

    const fourEdgeAuto = planOutpaintExecution({
      origW: 3000,
      origH: 2000,
      expansion: { top: 400, right: 400, bottom: 400, left: 400 },
      mode: "auto",
      modelMaxEdge: 1024,
    });
    expect(fourEdgeAuto.effectiveMode).toBe("whole");
    expect(fourEdgeAuto.totalCalls).toBe(1);

    const forcedWhole = planOutpaintExecution({
      origW: 4000,
      origH: 2000,
      expansion: { top: 0, right: 600, bottom: 0, left: 0 },
      mode: "whole",
      modelMaxEdge: 1024,
    });
    expect(forcedWhole.effectiveMode).toBe("whole");
    expect(forcedWhole.totalCalls).toBe(1);
  });

  it("plans single-stage parallel strips for 1 edge and 2 opposite edges", () => {
    const oneEdge = planOutpaintExecution({
      origW: 4000,
      origH: 2400,
      expansion: { top: 0, right: 800, bottom: 0, left: 0 },
      mode: "auto",
      modelMaxEdge: 1024,
    });
    expect(oneEdge.effectiveMode).toBe("strip");
    expect(oneEdge.stages).toHaveLength(1);
    expect(oneEdge.stages[0]).toHaveLength(1);
    const job = oneEdge.stages[0][0];
    expect(job.stageIndex).toBe(0);
    expect(job.edges).toEqual(["right"]);
    expect(job.includeFullCanvasRef).toBe(true);
    expect(job.region.right).toBe(4800);
    expect(job.region.width).toBe(800 + Math.round(800 * 1.35));
    expect(job.validOrigRect).toEqual(
      makeOutpaintRect(0, 0, Math.round(800 * 1.35), 2400),
    );
    expect(job.validOrigRect.width / job.region.width).toBeGreaterThanOrEqual(0.5);

    const twoOpposite = planOutpaintExecution({
      origW: 3000,
      origH: 2000,
      expansion: { top: 0, right: 500, bottom: 0, left: 500 },
      mode: "auto",
      modelMaxEdge: 1024,
    });
    expect(twoOpposite.effectiveMode).toBe("strip");
    expect(twoOpposite.stages).toHaveLength(1);
    expect(twoOpposite.stages[0]).toHaveLength(2);
    expect(twoOpposite.stages[0].every((j) => j.stageIndex === 0)).toBe(true);
    expect(twoOpposite.stages[0].map((j) => j.edges)).toEqual([
      ["left"],
      ["right"],
    ]);
  });

  it("enforces two serial stages for L-shape (auto) and 4-edge (strip) to absorb corners cleanly", () => {
    const lShape = planOutpaintExecution({
      origW: 3000,
      origH: 2000,
      expansion: { top: 0, right: 600, bottom: 500, left: 0 },
      mode: "auto",
      modelMaxEdge: 1024,
    });
    expect(lShape.effectiveMode).toBe("strip");
    expect(lShape.stages).toHaveLength(2);
    // Stage 0: right edge locked to original height [0, 2000]
    for (const j of lShape.stages[0]) {
      expect(j.stageIndex).toBe(0);
      expect(j.edges).toEqual(["right"]);
      expect(j.region.top).toBe(0);
      expect(j.region.bottom).toBe(2000);
    }
    // Stage 1: bottom edge spans full new target width [0, 3600], absorbing bottom-right corner
    expect(lShape.stages[1][0].stageIndex).toBe(1);
    expect(lShape.stages[1][0].edges).toEqual(["bottom"]);
    expect(lShape.stages[1][0].region.left).toBe(0);
    expect(lShape.stages[1][0].region.right).toBe(3600);
    expect(lShape.stages[1][0].validOrigRect.width).toBe(3600);

    const fourEdgeStrip = planOutpaintExecution({
      origW: 3000,
      origH: 2400,
      expansion: { top: 400, right: 500, bottom: 400, left: 500 },
      mode: "strip",
      modelMaxEdge: 1024,
    });
    expect(fourEdgeStrip.effectiveMode).toBe("strip");
    expect(fourEdgeStrip.stages).toHaveLength(2);
    // Stage 0 horizontal strips stay strictly inside [origTop, origBottom] = [400, 2800]
    expect(fourEdgeStrip.stages[0].every((j) => j.stageIndex === 0)).toBe(true);
    for (const j of fourEdgeStrip.stages[0]) {
      expect(j.region.top).toBeGreaterThanOrEqual(400);
      expect(j.region.bottom).toBeLessThanOrEqual(2800);
    }
    // Stage 1 vertical strips collectively span [0, targetWidth = 4000]
    const topJobs = fourEdgeStrip.stages[1].filter((j) => j.edges[0] === "top");
    const botJobs = fourEdgeStrip.stages[1].filter(
      (j) => j.edges[0] === "bottom",
    );
    expect(topJobs.length).toBeGreaterThan(0);
    expect(botJobs.length).toBeGreaterThan(0);
    expect(topJobs[0].region.left).toBe(0);
    expect(topJobs[topJobs.length - 1].region.right).toBe(4000);
    expect(botJobs[0].region.left).toBe(0);
    expect(botJobs[botJobs.length - 1].region.right).toBe(4000);
  });

  it("subdivides ultra-tall and ultra-wide strips into overlapping segments within model aspect ratio bounds", () => {
    const minRatio = 0.45;
    const maxRatio = 2.25;

    // 1600x6000 right-expanded by 400: even with full origW=1600 context, 2000/6000=0.333 < 0.45
    const tallPlan = planOutpaintExecution({
      origW: 1600,
      origH: 6000,
      expansion: { top: 0, right: 400, bottom: 0, left: 0 },
      mode: "auto",
      modelMaxEdge: 1024,
      modelMinRatio: minRatio,
      modelMaxRatio: maxRatio,
    });
    expect(tallPlan.effectiveMode).toBe("strip");
    expect(tallPlan.stages).toHaveLength(1);
    const tallJobs = tallPlan.stages[0];
    expect(tallJobs.length).toBeGreaterThanOrEqual(2);
    expect(tallJobs[0].region.top).toBe(0);
    expect(tallJobs[tallJobs.length - 1].region.bottom).toBe(6000);

    for (let i = 0; i < tallJobs.length; i += 1) {
      const { width, height } = tallJobs[i].region;
      const ratio = width / height;
      expect(ratio).toBeGreaterThanOrEqual(minRatio);
      expect(ratio).toBeLessThanOrEqual(maxRatio);
      if (i > 0) {
        const overlap = tallJobs[i - 1].region.bottom - tallJobs[i].region.top;
        expect(overlap / height).toBeGreaterThanOrEqual(0.17);
      }
    }

    // 6000x1600 top-expanded by 400: 6000/2000 = 3.0 > 2.25 -> splits horizontally
    const widePlan = planOutpaintExecution({
      origW: 6000,
      origH: 1600,
      expansion: { top: 400, right: 0, bottom: 0, left: 0 },
      mode: "auto",
      modelMaxEdge: 1024,
      modelMinRatio: minRatio,
      modelMaxRatio: maxRatio,
    });
    const wideJobs = widePlan.stages[0];
    expect(wideJobs.length).toBeGreaterThanOrEqual(2);
    expect(wideJobs[0].region.left).toBe(0);
    expect(wideJobs[wideJobs.length - 1].region.right).toBe(6000);
    for (let i = 0; i < wideJobs.length; i += 1) {
      const { width, height } = wideJobs[i].region;
      const ratio = width / height;
      expect(ratio).toBeGreaterThanOrEqual(minRatio);
      expect(ratio).toBeLessThanOrEqual(maxRatio);
      if (i > 0) {
        const overlap = wideJobs[i - 1].region.right - wideJobs[i].region.left;
        expect(overlap / width).toBeGreaterThanOrEqual(0.17);
      }
    }
  });

  it("guarantees at least 50% original context in strip mode whenever source dimensions allow", () => {
    // Wide landscape strip where maxRatio pressure tries to trim context down to minCtx
    const wideTrimmed = planOutpaintExecution({
      origW: 3000,
      origH: 800,
      expansion: { top: 0, right: 900, bottom: 0, left: 0 },
      mode: "strip",
      modelMaxEdge: 1024,
      modelMinRatio: 0.45,
      modelMaxRatio: 1.5,
    });
    expect(wideTrimmed.effectiveMode).toBe("strip");
    for (const job of wideTrimmed.stages[0]) {
      expect(job.validOrigRect.width / job.region.width).toBeGreaterThanOrEqual(0.5);
    }

    // Dual opposite horizontal strips (like 3146x5327 target with left/right expansion)
    const dualPortrait = planOutpaintExecution({
      origW: 1546,
      origH: 5327,
      expansion: { top: 0, right: 800, bottom: 0, left: 800 },
      mode: "auto",
      modelMaxEdge: 1024,
      modelMinRatio: 0.45,
      modelMaxRatio: 2.25,
    });
    expect(dualPortrait.effectiveMode).toBe("strip");
    for (const job of dualPortrait.stages[0]) {
      expect(job.validOrigRect.width / job.region.width).toBeGreaterThanOrEqual(0.5);
    }
  });

  it("gracefully collapses strip mode to whole when a single strip already covers the full target canvas", () => {
    const plan = planOutpaintExecution({
      origW: 300,
      origH: 400,
      expansion: { top: 0, right: 400, bottom: 0, left: 0 },
      mode: "strip",
      modelMaxEdge: 1024,
    });
    expect(plan.effectiveMode).toBe("whole");
    expect(plan.totalCalls).toBe(1);
    expect(plan.stages[0][0].includeFullCanvasRef).toBe(false);
  });
});

describe("chooseAdaptivePaddingColor & composeOutpaintInputCanvas", () => {
  function fillSolidRgba(
    width: number,
    height: number,
    rgbaColor: readonly [number, number, number, number],
  ): Uint8Array {
    const buf = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      buf[i * 4] = rgbaColor[0];
      buf[i * 4 + 1] = rgbaColor[1];
      buf[i * 4 + 2] = rgbaColor[2];
      buf[i * 4 + 3] = rgbaColor[3];
    }
    return buf;
  }

  it("picks green for neutral borders and switches to magenta when >= 12% of border pixels are bright green", () => {
    const neutral = fillSolidRgba(40, 40, [80, 100, 140, 255]);
    expect(chooseAdaptivePaddingColor(neutral, 40, 40)).toEqual(
      OUTPAINT_PADDING_GREEN,
    );

    // Bright green foliage along entire top 4px border (~25% of all 4px border pixels)
    const greenTop = new Uint8Array(neutral);
    for (let y = 0; y < 4; y += 1) {
      for (let x = 0; x < 40; x += 1) {
        const off = (y * 40 + x) * 4;
        greenTop[off] = 40;
        greenTop[off + 1] = 210;
        greenTop[off + 2] = 50;
      }
    }
    expect(chooseAdaptivePaddingColor(greenTop, 40, 40)).toEqual(
      OUTPAINT_PADDING_MAGENTA,
    );
  });

  it("composes padded RGBA, ComfyUI 2px-inset mask, and registration 3px-inset validMask without mutating input", () => {
    const width = 30;
    const height = 20;
    const src = fillSolidRgba(width, height, [120, 130, 140, 255]);
    const validRect = makeOutpaintRect(0, 0, 20, 20); // right expansion [20..30)

    const composed = composeOutpaintInputCanvas({
      regionRgba: src,
      regionW: width,
      regionH: height,
      validRectInRegion: validRect,
      padRgb: OUTPAINT_PADDING_GREEN.rgb,
    });

    // Source buffer untouched
    expect(src[(5 * width + 25) * 4 + 1]).toBe(130);

    // Inside validRect preserves original pixels; outside is opaque green
    const inOff = (10 * width + 10) * 4;
    expect(Array.from(composed.rgba.subarray(inOff, inOff + 4))).toEqual([
      120, 130, 140, 255,
    ]);
    const outOff = (10 * width + 25) * 4;
    expect(Array.from(composed.rgba.subarray(outOff, outOff + 4))).toEqual([
      0, 255, 0, 255,
    ]);

    // ComfyUI mask: expansion [20..30) and 2px inward seam [18..20) = 255; unexpanded left/top/bottom stay 0
    expect(composed.comfyMask[10 * width + 0]).toBe(0);
    expect(composed.comfyMask[0 * width + 5]).toBe(0);
    expect(composed.comfyMask[19 * width + 5]).toBe(0);
    expect(composed.comfyMask[10 * width + 17]).toBe(0);
    expect(composed.comfyMask[10 * width + 18]).toBe(255);
    expect(composed.comfyMask[10 * width + 19]).toBe(255);
    expect(composed.comfyMask[10 * width + 20]).toBe(255);

    // Registration validMask: 3px inward guard along expanded right edge -> [0..17) = 255, [17..30) = 0
    expect(composed.validMask[10 * width + 0]).toBe(255);
    expect(composed.validMask[10 * width + 16]).toBe(255);
    expect(composed.validMask[10 * width + 17]).toBe(0);
    expect(composed.validMask[10 * width + 19]).toBe(0);
    expect(composed.validMask[10 * width + 20]).toBe(0);
    expect(composed.registrationFrame.validMask).toBe(composed.validMask);
    expect(composed.registrationFrame.data).toBe(composed.rgba);
  });
});

describe("buildInwardFeatheredOutpaintMask", () => {
  it("keeps expansion 255, unexpanded edges 0, interior core 0, and cosine-feathers only expanded edges inward", () => {
    const width = 150;
    const height = 100;
    const validRect = makeOutpaintRect(0, 0, 100, 100); // only right side [100..150) is expanded
    const featherPx = 20;

    const mask = buildInwardFeatheredOutpaintMask({
      width,
      height,
      validRect,
      featherPx,
    });

    const at = (x: number, y: number) => mask[y * width + x];

    // 1. Entire expansion region [100..150) is strictly 255
    for (let y = 0; y < height; y += 1) {
      for (let x = 100; x < width; x += 1) {
        expect(at(x, y)).toBe(255);
      }
    }

    // 2. Unexpanded canvas borders (left x=0, top y=0, bottom y=99) inside core are strictly 0 (no bogus inward feather)
    for (let y = 0; y < height; y += 1) {
      expect(at(0, y)).toBe(0);
      expect(at(5, y)).toBe(0);
    }
    for (let x = 0; x < 80; x += 1) {
      expect(at(x, 0)).toBe(0);
      expect(at(x, height - 1)).toBe(0);
    }

    // 3. Core interior [0..80) is strictly 0
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < 80; x += 1) {
        expect(at(x, y)).toBe(0);
      }
    }

    // 4. Expanded right edge inward band [80..100): exact raised-cosine falloff from d=0 (x=99) to d=20 (x=79)
    expect(at(99, 50)).toBe(255); // d = 0
    expect(at(89, 50)).toBe(
      Math.round(255 * 0.5 * (1 + Math.cos((Math.PI * 10) / 20))),
    ); // d = 10 -> 128
    expect(at(79, 50)).toBe(0); // d = 20 -> 0
    // Strictly monotonic decreasing moving inward from x=99 -> x=79
    for (let x = 98; x >= 79; x -= 1) {
      expect(at(x, 50)).toBeLessThanOrEqual(at(x + 1, 50));
    }
  });

  it("handles four-sided expansion with default clamped feather width", () => {
    expect(computeDefaultFeatherWidth(100, 100)).toBe(16);
    expect(computeDefaultFeatherWidth(1000, 1000)).toBe(45);
    expect(computeDefaultFeatherWidth(4000, 4000)).toBe(72);
    expect(computeDefaultFeatherWidth(24, 24)).toBe(6);

    const width = 120;
    const height = 120;
    const validRect = makeOutpaintRect(20, 20, 100, 100);
    const mask = buildInwardFeatheredOutpaintMask({
      width,
      height,
      validRect,
      featherPx: 10,
    });
    const at = (x: number, y: number) => mask[y * width + x];

    // Corners in expansion area are strictly 255
    expect(at(0, 0)).toBe(255);
    expect(at(119, 119)).toBe(255);
    // All four boundary edges of validRect start at 255 (d=0)
    expect(at(20, 60)).toBe(255);
    expect(at(99, 60)).toBe(255);
    expect(at(60, 20)).toBe(255);
    expect(at(60, 99)).toBe(255);
    // Interior core [30..90) x [30..90) is strictly 0
    expect(at(30, 30)).toBe(0);
    expect(at(60, 60)).toBe(0);
    expect(at(89, 89)).toBe(0);
  });
});

describe("buildOutpaintPrompt", () => {
  it("builds structured prompts referencing the padding color, edges, strip constraint, and user guidance", () => {
    const enStrip = buildOutpaintPrompt({
      padColor: OUTPAINT_PADDING_GREEN,
      edges: ["right"],
      isStrip: true,
      userPrompt: "continue the sandy beach and ocean horizon",
    });
    expect(enStrip).toContain("bright solid green");
    expect(enStrip).toContain("right");
    expect(enStrip).toContain("local edge crop");
    expect(enStrip).toContain("continue the sandy beach and ocean horizon");

    const zhWhole = buildOutpaintPrompt({
      padColor: OUTPAINT_PADDING_MAGENTA,
      edges: ["top", "bottom"],
      isStrip: false,
      userPrompt: "自然延展蓝天白云与草地前景",
    });
    expect(zhWhole).toContain("纯品红色");
    expect(zhWhole).toContain("上方、下方");
    expect(zhWhole).toContain("自然延展蓝天白云与草地前景");
    expect(zhWhole).not.toContain("局部边缘切片");

    const comfyPrompt = buildOutpaintPrompt({
      fillMode: "mirror-blur",
      edges: ["right"],
      isStrip: false,
      userPrompt: "continue cedar forest",
      language: "en",
    });
    expect(comfyPrompt).toMatch(/blurred mirrored/i);
    expect(comfyPrompt).not.toMatch(/bright solid (green|red|magenta|blue|cyan|yellow)/i);
    expect(comfyPrompt).toContain("continue cedar forest");
  });
});

describe("computeSupersetOutpaintRect", () => {
  it("expands non-standard regions into a minimal superset matching exact discrete R_api", () => {
    // 1000x700 (ratio 1.4286): closer in log space to 3:2 (1.5) than 4:3 (1.3333)
    const region = makeOutpaintRect(0, 0, 1000, 700);
    const validOrigRect = makeOutpaintRect(100, 50, 900, 650);
    const res = computeSupersetOutpaintRect({
      region,
      validOrigRect,
      supportedRatios: ["1:1", "4:3", "3:2", "16:9", "9:16"],
      outerBleedRatio: 0,
    });

    expect(res.apiRatioLabel).toBe("3:2");
    expect(res.padded).toBe(true);
    expect(res.sendRect.width).toBe(1050);
    expect(res.sendRect.height).toBe(700);
    // sendRect strictly contains region
    expect(res.sendRect.left).toBeLessThanOrEqual(region.left);
    expect(res.sendRect.top).toBeLessThanOrEqual(region.top);
    expect(res.sendRect.right).toBeGreaterThanOrEqual(region.right);
    expect(res.sendRect.bottom).toBeGreaterThanOrEqual(region.bottom);
    expect(res.sendRect.width / res.sendRect.height).toBeCloseTo(1.5, 4);
    expect(res.regionOffsetInSend).toEqual({ x: 25, y: 0 });
    expect(res.validOrigRectInSend).toEqual(makeOutpaintRect(125, 50, 925, 650));
  });

  it("uses logarithmic ratio distance so portrait images do not erroneously pick ultra-narrow ratios", () => {
    // 580x1000 (ratio 0.58): linear diff picks 9:21 (|0.4286-0.58|=0.151 < |0.75-0.58|=0.170),
    // whereas log distance correctly picks 3:4 (|ln(0.75/0.58)|=0.257 < |ln(0.4286/0.58)|=0.303)
    // which wastes strictly less extra padding area (29.3% vs 35.3%).
    const res = computeSupersetOutpaintRect({
      region: makeOutpaintRect(0, 0, 580, 1000),
      validOrigRect: makeOutpaintRect(40, 100, 540, 900),
      supportedRatios: ["9:21", "3:4"],
      outerBleedRatio: 0,
    });
    expect(res.apiRatioLabel).toBe("3:4");
    expect(res.sendRect.width).toBe(750);
    expect(res.sendRect.height).toBe(1000);
    expect(res.regionOffsetInSend).toEqual({ x: 85, y: 0 });
  });

  it("applies default 4% outer bleed and routes extra discrete-ratio padding strictly to active outer edges", () => {
    // Left strip: only left edge is expanded; right edge is deep inside original image.
    const leftRegion = makeOutpaintRect(0, 0, 1000, 2000);
    const leftValid = makeOutpaintRect(400, 0, 1000, 2000);
    const leftRes = computeSupersetOutpaintRect({
      region: leftRegion,
      validOrigRect: leftValid,
      supportedRatios: ["9:16", "3:4"],
    });
    expect(leftRes.apiRatioLabel).toBe("9:16");
    // 4% bleed (40px) + discrete-ratio extra width must ALL land on the left outer side; right edge stays flush!
    expect(leftRes.sendRect.left).toBeLessThanOrEqual(-40);
    expect(leftRes.sendRect.right).toBe(leftRegion.right);
    expect(leftRes.regionOffsetInSend.x).toBe(leftRes.sendRect.width - leftRegion.width);
    expect(leftRes.validOrigRectInSend.right).toBe(leftRes.sendRect.width);

    // Right strip with explicit activeEdges: all bleed & extra ratio width land strictly on the right outer side.
    const rightRegion = makeOutpaintRect(1000, 0, 2000, 2000);
    const rightValid = makeOutpaintRect(0, 0, 600, 2000);
    const rightRes = computeSupersetOutpaintRect({
      region: rightRegion,
      validOrigRect: rightValid,
      activeEdges: ["right"],
      supportedRatios: ["9:16", "3:4"],
    });
    expect(rightRes.apiRatioLabel).toBe("9:16");
    expect(rightRes.sendRect.left).toBe(rightRegion.left);
    expect(rightRes.sendRect.right).toBeGreaterThanOrEqual(rightRegion.right + 40);
    expect(rightRes.regionOffsetInSend.x).toBe(0);
    expect(rightRes.validOrigRectInSend.left).toBe(0);
  });

  it("returns unpadded region cleanly when no discrete ratios and zero bleed are provided", () => {
    const region = makeOutpaintRect(10, 20, 610, 420);
    const validOrigRect = makeOutpaintRect(0, 0, 500, 400);
    const res = computeSupersetOutpaintRect({
      region,
      validOrigRect,
      supportedRatios: null,
      outerBleedRatio: 0,
    });
    expect(res.apiRatioLabel).toBeNull();
    expect(res.padded).toBe(false);
    expect(res.sendRect).toEqual(region);
    expect(res.regionOffsetInSend).toEqual({ x: 0, y: 0 });
    expect(res.validOrigRectInSend).toEqual(validOrigRect);
  });
});

describe("chooseLeastPresentVividColor & fillOutpaintRegionMirrorBlur", () => {
  function fillRgba(
    width: number,
    height: number,
    fn: (x: number, y: number) => readonly [number, number, number, number],
  ): Uint8Array {
    const buf = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const [r, g, b, a] = fn(x, y);
        const off = (y * width + x) * 4;
        buf[off] = r;
        buf[off + 1] = g;
        buf[off + 2] = b;
        buf[off + 3] = a;
      }
    }
    return buf;
  }

  it("picks red/magenta for blue-sky + dark-building scenes, avoids dark green grass, and avoids red flowers", () => {
    // Blue sky top half + neutral dark gray building bottom half
    const blueSky = fillRgba(80, 80, (_x, y) =>
      y < 45 ? [110, 175, 240, 255] : [42, 44, 46, 255],
    );
    const skyColor = chooseLeastPresentVividColor(
      blueSky,
      80,
      80,
      makeOutpaintRect(0, 0, 80, 80),
    );
    expect([OUTPAINT_PADDING_RED, OUTPAINT_PADDING_MAGENTA]).toContainEqual(
      skyColor,
    );

    // Dark green grass (low-value chromatic green [28, 72, 22]) must be detected and avoided
    const darkGrass = fillRgba(80, 80, () => [28, 72, 22, 255]);
    const grassColor = chooseLeastPresentVividColor(
      darkGrass,
      80,
      80,
      makeOutpaintRect(0, 0, 80, 80),
    );
    expect(grassColor).not.toEqual(OUTPAINT_PADDING_GREEN);
    expect([
      OUTPAINT_PADDING_RED,
      OUTPAINT_PADDING_BLUE,
      OUTPAINT_PADDING_MAGENTA,
    ]).toContainEqual(grassColor);

    // Red flowers scene must avoid red
    const redFlowers = fillRgba(80, 80, () => [225, 28, 35, 255]);
    const flowerColor = chooseLeastPresentVividColor(
      redFlowers,
      80,
      80,
      makeOutpaintRect(0, 0, 80, 80),
    );
    expect(flowerColor).not.toEqual(OUTPAINT_PADDING_RED);
  });

  it("mirror-blur fills expanded area smoothly with zero core pixel mutation and zero black blocks", () => {
    const w = 120;
    const h = 80;
    const validRect = makeOutpaintRect(20, 10, 100, 70);
    const src = fillRgba(w, h, (x, y) => {
      if (
        x >= validRect.left &&
        x < validRect.right &&
        y >= validRect.top &&
        y < validRect.bottom
      ) {
        return [
          120 + ((x - validRect.left) % 40),
          95 + ((y - validRect.top) % 30),
          160,
          255,
        ];
      }
      return [0, 0, 0, 0];
    });
    const srcSnapshot = new Uint8Array(src);

    const filled = fillOutpaintRegionMirrorBlur(src, w, h, validRect);

    // Source input buffer was not mutated
    expect(src).toEqual(srcSnapshot);

    // Every pixel inside validRect is bit-exact preserved
    let coreMismatchCount = 0;
    for (let y = validRect.top; y < validRect.bottom; y += 1) {
      for (let x = validRect.left; x < validRect.right; x += 1) {
        const off = (y * w + x) * 4;
        if (
          filled[off] !== srcSnapshot[off] ||
          filled[off + 1] !== srcSnapshot[off + 1] ||
          filled[off + 2] !== srcSnapshot[off + 2] ||
          filled[off + 3] !== srcSnapshot[off + 3]
        ) {
          coreMismatchCount += 1;
        }
      }
    }
    expect(coreMismatchCount).toBe(0);

    // Expanded pixels are opaque, smoothly tinted near source luminance, with zero black blocks
    let outerInvalidCount = 0;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        if (
          x >= validRect.left &&
          x < validRect.right &&
          y >= validRect.top &&
          y < validRect.bottom
        ) {
          continue;
        }
        const off = (y * w + x) * 4;
        if (
          filled[off + 3] !== 255 ||
          filled[off] <= 80 ||
          filled[off + 1] <= 60 ||
          filled[off + 2] <= 120
        ) {
          outerInvalidCount += 1;
        }
      }
    }
    expect(outerInvalidCount).toBe(0);
  });

  it("feathers overlapping multi-segment strip edges smoothly from 0 to 255 without hard cut seams", () => {
    const tallPlan = planOutpaintExecution({
      origW: 1600,
      origH: 6000,
      expansion: { top: 0, right: 400, bottom: 0, left: 0 },
      mode: "auto",
      modelMaxEdge: 1024,
      modelMinRatio: 0.45,
      modelMaxRatio: 2.25,
    });
    const jobs = tallPlan.stages[0];
    expect(jobs.length).toBeGreaterThanOrEqual(2);
    expect(jobs[0].overlapFeather).toBeUndefined();
    expect(jobs[1].overlapFeather?.top).toBeGreaterThan(0);

    const width = 120;
    const height = 100;
    const validRect = makeOutpaintRect(0, 0, 80, 100);
    const mask = buildInwardFeatheredOutpaintMask({
      width,
      height,
      validRect,
      featherPx: 10,
      overlapEdges: { top: 30 },
    });
    const at = (x: number, y: number) => mask[y * width + x];

    // Inside expanded right strip (x=100): smooth raised-cosine ramp 0 -> 255 over y in [0..30]
    expect(at(100, 0)).toBe(0);
    expect(at(100, 15)).toBe(
      Math.round(255 * 0.5 * (1 - Math.cos((Math.PI * 15) / 30))),
    );
    expect(at(100, 30)).toBe(255);
    // Raised-cosine starts & ends gently (slope=0 at endpoints), avoiding linear Mach-band kinks
    expect(at(100, 3)).toBeLessThan(Math.round((255 * 3) / 30));
    expect(at(100, 27)).toBeGreaterThan(Math.round((255 * 27) / 30));
    for (let y = 1; y <= 30; y += 1) {
      expect(at(100, y)).toBeGreaterThanOrEqual(at(100, y - 1));
    }
    // Original interior core stays strictly 0 everywhere
    expect(at(20, 0)).toBe(0);
    expect(at(20, 15)).toBe(0);
    expect(at(20, 50)).toBe(0);
  });
});
