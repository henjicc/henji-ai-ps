import { describe, expect, it } from "vitest";
import { resizeRegistrationFrameToMaxEdge } from "./resize-frame";
import type { RegistrationFrame } from "./types";

describe("registration reference resizing", () => {
  const frame: RegistrationFrame = {
    width: 1200,
    height: 800,
    components: 3,
    data: new Uint8Array(1200 * 800 * 3).fill(128),
  };

  it("downsamples to the current quality budget", () => {
    const resized = resizeRegistrationFrameToMaxEdge(frame, 600);
    expect({ width: resized.width, height: resized.height }).toEqual({
      width: 600,
      height: 400,
    });
    expect(resized.data[0]).toBe(128);
  });

  it("does not invent resolution when a task reference is smaller", () => {
    expect(resizeRegistrationFrameToMaxEdge(frame, 1536)).toBe(frame);
  });
});
