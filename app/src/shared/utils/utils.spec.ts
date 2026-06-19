import { describe, it, expect } from "vitest";
import { adaptSizeForApi, truncateBase64ForLog } from "./index";

describe("adaptSizeForApi", () => {
  it("snaps dimensions to multiples of 8", () => {
    const r = adaptSizeForApi(1000, 1000);
    expect(r.width % 8).toBe(0);
    expect(r.height % 8).toBe(0);
  });
  it("falls back to 2048x2048 for invalid input", () => {
    expect(adaptSizeForApi(0, 0)).toEqual({
      width: 2048,
      height: 2048,
      needsResize: false,
    });
  });
  it("keeps results within the max pixel budget", () => {
    const r = adaptSizeForApi(8000, 4000);
    expect(r.width * r.height).toBeLessThanOrEqual(16777216 * 1.05);
  });
});

describe("truncateBase64ForLog", () => {
  it("truncates data URLs", () => {
    const big = "data:image/png;base64," + "A".repeat(5000);
    const out = truncateBase64ForLog(big) as string;
    expect(out.length).toBeLessThan(100);
    expect(out).toContain("[Base64");
  });
  it("recurses into nested objects and arrays", () => {
    const input = {
      prompt: "hello",
      images: ["data:image/png;base64," + "B".repeat(3000)],
    };
    const out = truncateBase64ForLog(input) as {
      prompt: string;
      images: string[];
    };
    expect(out.prompt).toBe("hello");
    expect(out.images[0]).toContain("[Base64");
  });
  it("leaves short strings untouched", () => {
    expect(truncateBase64ForLog("16:9")).toBe("16:9");
  });
});
