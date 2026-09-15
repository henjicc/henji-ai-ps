import { afterEach, describe, expect, it, vi } from "vitest";
import { readImageBytes } from "./read-image";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("bounded image download", () => {
  it("times out while reading the body, not just waiting for headers", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        headers: new Headers(),
        arrayBuffer: () => new Promise(() => {}),
      })),
    );
    const pending = expect(
      readImageBytes("https://image.test", { timeoutMs: 200 }),
    ).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(200);
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });
  it("rejects oversized headers before allocating the response body", async () => {
    const arrayBuffer = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        headers: new Headers({ "content-length": "1000" }),
        arrayBuffer,
      })),
    );
    await expect(
      readImageBytes("https://image.test", { maxBytes: 10 }),
    ).rejects.toThrow("size limit");
    expect(arrayBuffer).not.toHaveBeenCalled();
  });
  it("enforces the byte limit when content-length is absent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array(20))),
    );
    await expect(
      readImageBytes("https://image.test", { maxBytes: 10 }),
    ).rejects.toThrow("Invalid image size");
  });
});
