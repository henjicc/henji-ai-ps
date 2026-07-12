import { describe, expect, it } from "vitest";
import { buildAffineCurvePoints } from "./photometric-curves";

describe("photometric Photoshop curves", () => {
  it("keeps the identity endpoints and midpoint", () => {
    expect(buildAffineCurvePoints(1, 0)).toContainEqual({
      input: 128,
      output: 128,
    });
  });

  it("adds a knee when an affine correction clips shadows", () => {
    const points = buildAffineCurvePoints(1.2, -12);
    expect(points).toContainEqual({ input: 10, output: 0 });
    expect(points).toContainEqual({ input: 128, output: 142 });
    expect(points.at(-1)).toEqual({ input: 255, output: 255 });
  });
});
