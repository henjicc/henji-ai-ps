import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateBezierDisplacement,
  type LocalDeformationResult,
} from "../../core/registration";

const mocks = vi.hoisted(() => {
  const doc = { id: 7, width: 2000, height: 2000 };
  return {
    doc,
    batchPlay: vi.fn(),
    executeAsModal: vi.fn(async (cb: () => Promise<void>) => cb()),
  };
});

vi.mock("../host", () => ({
  app: {
    documents: [mocks.doc],
    activeDocument: mocks.doc,
  },
  action: { batchPlay: mocks.batchPlay },
  core: { executeAsModal: mocks.executeAsModal },
}));

import { applySmartObjectLocalWarp } from "./local-warp";

function makeDeformationWithSmoothBezier(): LocalDeformationResult {
  const bezierControls = Array.from({ length: 16 }, (_, idx) => {
    const col = idx % 4;
    const row = Math.floor(idx / 4);
    return {
      dx: (col === 1 || col === 2 ? 1.5 : 0) * (row >= 1 && row <= 2 ? 1 : 0.4),
      dy: (row === 1 || row === 2 ? -1.2 : 0) * (col >= 1 && col <= 2 ? 1 : 0.4),
    };
  });
  const points = Array.from({ length: 16 }, (_, idx) => ({
    u: (idx % 4) / 3,
    v: Math.floor(idx / 4) / 3,
    dx: 0,
    dy: 0,
    score: 0.92,
    zeroScore: 0.9,
    texture: 0.1,
    validFraction: 1,
    accepted: true,
  }));
  return {
    success: true,
    columns: 4,
    rows: 4,
    points,
    bezierControls,
    acceptedPoints: 16,
    coverage: 1,
    scoreBefore: 0.9,
    scoreAfter: 0.93,
    scoreGain: 0.03,
    maxDisplacement: 1.5,
    roughness: 0.3,
    removedTranslationX: 0,
    removedTranslationY: 0,
    removedScaleX: 0,
    removedScaleY: 0,
  };
}

describe("applySmartObjectLocalWarp", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("maps selection-space Bezier deformation cleanly onto a cover-scaled Smart Object quad", async () => {
    // Smart Object native mesh is 1000x1000. Selection is 800x600 at (200, 300).
    // Cover-scaled Smart Object spans document X:[200,1000] (w=800), Y:[200,1000] (h=800, 100px overhang top & bottom).
    mocks.batchPlay
      .mockResolvedValueOnce([
        {
          smartObjectMore: {
            transform: [200, 200, 1000, 200, 1000, 1000, 200, 1000],
            warp: {
              _obj: "warp",
              bounds: { left: 0, top: 0, right: 1000, bottom: 1000 },
            },
          },
        },
      ])
      .mockResolvedValueOnce([{}]);

    const deformation = makeDeformationWithSmoothBezier();
    await applySmartObjectLocalWarp(
      42,
      deformation,
      { width: 400, height: 300 },
      7,
      { left: 200, top: 300, right: 1000, bottom: 900, width: 800, height: 600 },
    );

    expect(mocks.batchPlay).toHaveBeenCalledTimes(2);
    const transformCall = mocks.batchPlay.mock.calls[1][0][0] as {
      _obj: string;
      warp: {
        uOrder: number;
        vOrder: number;
        customEnvelopeWarp: {
          meshPoints: Array<{
            horizontal: { _value: number };
            vertical: { _value: number };
          }>;
        };
      };
    };
    expect(transformCall._obj).toBe("transform");
    expect(transformCall.warp.uOrder).toBe(4);
    expect(transformCall.warp.vOrder).toBe(4);
    const meshPoints = transformCall.warp.customEnvelopeWarp.meshPoints;
    expect(meshPoints).toHaveLength(16);

    // Recover applied Bezier control offsets relative to the 4x4 base mesh lattice.
    const appliedControls = meshPoints.map((pt, idx) => {
      const col = idx % 4;
      const row = Math.floor(idx / 4);
      const baseX = (1000 * col) / 3;
      const baseY = (1000 * row) / 3;
      return {
        dx: pt.horizontal._value - baseX,
        dy: pt.vertical._value - baseY,
      };
    });

    // At interior object coordinate (uObj=1/3, vObj=1/3):
    // docX = 200 + 800/3 -> uSel = 1/3; docY = 200 + 800/3 = 466.67 -> vSel = 166.67/600 = 5/18.
    // scaleX = (800/400)*(1000/800) = 2.5; scaleY = (600/300)*(1000/800) = 2.5.
    const expectedDisp = evaluateBezierDisplacement(
      deformation.bezierControls!,
      1 / 3,
      5 / 18,
    );
    const actualMeshDisp = evaluateBezierDisplacement(appliedControls, 1 / 3, 1 / 3);
    expect(actualMeshDisp.dx).toBeCloseTo(expectedDisp.dx * 2.5, 6);
    expect(actualMeshDisp.dy).toBeCloseTo(expectedDisp.dy * 2.5, 6);
  });
});
