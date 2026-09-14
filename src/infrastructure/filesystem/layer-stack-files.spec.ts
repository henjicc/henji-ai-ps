import { afterEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  write: vi.fn(),
  deleteFile: vi.fn(),
  createFile: vi.fn(),
}));
vi.mock("../../globals", () => ({
  uxp: {
    storage: {
      formats: { binary: "binary" },
      localFileSystem: {
        getTemporaryFolder: async () => ({ createFile: mocks.createFile }),
      },
    },
  },
}));
import { downloadLayerFile } from "./layer-stack-files";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
describe("layer downloads", () => {
  it("writes PNG bytes unchanged to preserve alpha", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    mocks.createFile.mockResolvedValue({
      write: mocks.write,
      delete: mocks.deleteFile,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(bytes)),
    );
    await downloadLayerFile(
      "https://result.test/alpha.png",
      "png",
      () => false,
    );
    expect(new Uint8Array(mocks.write.mock.calls[0][0])).toEqual(bytes);
  });
  it("can cancel a stalled download even without AbortController in UXP", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("AbortController", undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    let cancelled = false;
    const pending = downloadLayerFile(
      "https://result.test/alpha.png",
      "png",
      () => cancelled,
    );
    const rejected = expect(pending).rejects.toThrow("Cancelled");
    cancelled = true;
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(mocks.createFile).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("times out stalled downloads and clears its timer", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const pending = downloadLayerFile(
      "https://result.test/alpha.png",
      "png",
      () => false,
    );
    const rejected = expect(pending).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(120000);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });
});
