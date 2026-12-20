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
    ).rejects.toThrow("Image exceeds download size limit");
  });

  it("preserves exact bytes when UXP ReadableStream yields raw ArrayBuffer or DataView chunks", async () => {
    const part1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const part2 = new Uint8Array([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    const part3 = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const rawChunks: unknown[] = [
      part1.buffer.slice(0), // raw ArrayBuffer
      new DataView(part2.buffer.slice(0)), // DataView
      new Uint16Array(part3.buffer.slice(0)), // non-byte TypedArray
    ];
    let idx = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        url: "https://cdn.example/out.png",
        headers: new Headers({ "content-type": "image/png" }),
        body: {
          getReader: () => ({
            read: async () =>
              idx < rawChunks.length
                ? { done: false, value: rawChunks[idx++] }
                : { done: true, value: undefined },
            cancel: async () => undefined,
            releaseLock: () => undefined,
          }),
        },
      })),
    );

    const result = await readImageBytes("https://cdn.example/out.png");
    const out = new Uint8Array(result.data);
    expect(Array.from(out)).toEqual([...part1, ...part2, ...part3]);
  });

  it("copies chunks defensively when a host stream reuses the same Uint8Array backing buffer", async () => {
    const shared = new Uint8Array(4);
    const payloads = [
      [0x89, 0x50, 0x4e, 0x47],
      [0x0d, 0x0a, 0x1a, 0x0a],
    ];
    let step = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        url: "https://cdn.example/reused.png",
        headers: new Headers({ "content-type": "image/png" }),
        body: {
          getReader: () => ({
            read: async () => {
              if (step >= payloads.length) return { done: true, value: undefined };
              shared.set(payloads[step++]);
              return { done: false, value: shared };
            },
            cancel: async () => undefined,
            releaseLock: () => undefined,
          }),
        },
      })),
    );

    const result = await readImageBytes("https://cdn.example/reused.png");
    expect(Array.from(new Uint8Array(result.data))).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
  });

  it("uses response.arrayBuffer() directly when Content-Length is known, bounded, and uncompressed", async () => {
    const expected = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const getReader = vi.fn(() => {
      throw new Error("should not touch getReader on bounded Content-Length response");
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        url: "https://cdn.example/bounded.png",
        headers: new Headers({
          "content-type": "image/png",
          "content-length": String(expected.byteLength),
        }),
        body: { getReader },
        arrayBuffer: async () => expected.buffer.slice(0),
      })),
    );

    const result = await readImageBytes("https://cdn.example/bounded.png");
    expect(getReader).not.toHaveBeenCalled();
    expect(new Uint8Array(result.data)).toEqual(expected);
  });

  it("rejects unexpected non-binary stream chunks instead of silently returning zeroes", async () => {
    let sent = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        url: "https://cdn.example/bad.png",
        headers: new Headers({ "content-type": "image/png" }),
        body: {
          getReader: () => ({
            read: async () => {
              if (sent) return { done: true, value: undefined };
              sent = true;
              return { done: false, value: "not-binary-bytes" };
            },
            cancel: async () => undefined,
            releaseLock: () => undefined,
          }),
        },
      })),
    );

    await expect(readImageBytes("https://cdn.example/bad.png")).rejects.toThrow(
      /non-binary chunk/i,
    );
  });
});
