import { describe, expect, it } from "vitest";
import { layerPlacement } from "./layer-stack";
import type { StackLayer } from "./types/layer-stack";

const source = {
  width: 4000,
  height: 2000,
  inputWidth: 2000,
  inputHeight: 1000,
};
const layer: StackLayer = {
  version: 1,
  sourceOutputIndex: 1,
  zIndex: 1,
  role: "content",
  url: "https://example.test/layer.png",
  width: 1200,
  height: 600,
  format: "png",
  boundingBox: {
    normalized: [250, 100, 750, 600],
    absolute: [500, 100, 1500, 600],
  },
};
describe("layer placement", () => {
  it("maps normalized boxes to the original document, independent of result raster size", () => {
    expect(
      layerPlacement(
        { ...layer, boundingBox: { normalized: [250, 100, 750, 600] } },
        source,
      ),
    ).toEqual({
      left: 1000,
      top: 200,
      width: 2000,
      height: 1000,
    });
  });
  it("maps absolute boxes through the submitted image dimensions", () => {
    expect(
      layerPlacement(
        { ...layer, boundingBox: { absolute: [500, 100, 1500, 600] } },
        source,
      ),
    ).toEqual({ left: 1000, top: 200, width: 2000, height: 1000 });
  });
  it("fills the original document with the base and rejects missing content coordinates", () => {
    expect(layerPlacement({ ...layer, role: "base" }, source)).toEqual({
      left: 0,
      top: 0,
      width: 4000,
      height: 2000,
    });
    expect(() =>
      layerPlacement({ ...layer, boundingBox: undefined }, source),
    ).toThrow("coordinates");
  });
});
