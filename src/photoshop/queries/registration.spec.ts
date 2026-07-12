import { describe, expect, it } from "vitest";
import {
  restoreTrimmedFrame,
  type TrimmedPixelFrame,
} from "../../core/registration";

const requested = {
  left: 0,
  top: 0,
  right: 100,
  bottom: 100,
  width: 100,
  height: 100,
};

function makeRead(level: number): TrimmedPixelFrame {
  const divisor = 2 ** level;
  return {
    frame: {
      width: 2,
      height: 2,
      components: 1,
      data: new Uint8Array([11, 22, 33, 44]),
    },
    sourceBounds: {
      left: 20 / divisor,
      top: 30 / divisor,
      right: 40 / divisor,
      bottom: 50 / divisor,
    },
    level,
  };
}

describe("registration pixel frame restoration", () => {
  it.each([0, 1, 2])(
    "restores a level-%i trimmed layer into document coordinates",
    (level) => {
      const result = restoreTrimmedFrame(makeRead(level), requested, 10, 10);
      expect(result.width).toBe(10);
      expect(result.height).toBe(10);
      expect(result.data[3 * 10 + 2]).toBe(11);
      expect(result.data[3 * 10 + 3]).toBe(22);
      expect(result.data[4 * 10 + 2]).toBe(33);
      expect(result.data[4 * 10 + 3]).toBe(44);
      expect(result.data[0]).toBe(0);
      expect(result.data[9 * 10 + 9]).toBe(0);
      expect(result.validMask?.[3 * 10 + 2]).toBe(255);
      expect(result.validMask?.[0]).toBe(0);
    },
  );
});
