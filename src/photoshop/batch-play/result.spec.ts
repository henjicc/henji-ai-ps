import { describe, expect, it } from "vitest";
import {
  assertBatchPlaySucceeded,
  getBatchPlayDescriptorError,
} from "./result";

describe("batchPlay result validation", () => {
  it("extracts error messages case-insensitively", () => {
    expect(
      getBatchPlayDescriptorError({ _obj: "error", message: "  Cannot place  " }),
    ).toBe("Cannot place");
    expect(
      getBatchPlayDescriptorError({ _obj: "Error", message: "" }, "Fallback"),
    ).toBe("Fallback");
    expect(getBatchPlayDescriptorError({ _obj: "placeEvent" })).toBeNull();
    expect(getBatchPlayDescriptorError(null)).toBeNull();
  });

  it("throws when batchPlay returns an error descriptor anywhere in the array", () => {
    expect(() =>
      assertBatchPlaySucceeded([{ _obj: "error", message: "Command rejected" }]),
    ).toThrow("Command rejected");

    expect(() =>
      assertBatchPlaySucceeded([{}, { _obj: "Error", message: "Mask failed" }]),
    ).toThrow("Mask failed");
  });

  it("throws on empty, nullish, invalid-item, or short descriptor arrays", () => {
    expect(() => assertBatchPlaySucceeded([])).toThrow(/empty batchPlay result/);
    expect(() => assertBatchPlaySucceeded(null)).toThrow(/empty batchPlay result/);
    expect(() => assertBatchPlaySucceeded(undefined)).toThrow(
      /empty batchPlay result/,
    );
    expect(() => assertBatchPlaySucceeded([null])).toThrow(
      /invalid batchPlay descriptor/,
    );
    expect(() =>
      assertBatchPlaySucceeded([{}], {
        expectedCount: 2,
        fallbackMessage: "Transform failed",
      }),
    ).toThrow(/expected at least 2/);
  });

  it("returns valid descriptor arrays unchanged", () => {
    const valid = [{ _obj: "placeEvent" }, {}] as const;
    expect(assertBatchPlaySucceeded(valid, { expectedCount: 2 })).toBe(valid);
  });
});
