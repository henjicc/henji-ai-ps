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
import {
  downloadLayerFile,
  downloadLayerStackFiles,
  isAllowedLayerImageUrl,
} from "./layer-stack-files";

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

  it("decodes base64 data: URLs directly to a temp file without calling fetch", async () => {
    const rawBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
    const b64 = Buffer.from(rawBytes).toString("base64");
    mocks.createFile.mockResolvedValue({
      write: mocks.write,
      delete: mocks.deleteFile,
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await downloadLayerFile(
      `data:image/png;base64,${b64}`,
      "png",
      () => false,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(new Uint8Array(mocks.write.mock.calls[0][0])).toEqual(rawBytes);

    await downloadLayerFile(
      `data:application/octet-stream;base64,${b64}`,
      "png",
      () => false,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(new Uint8Array(mocks.write.mock.calls[1][0])).toEqual(rawBytes);
  });

  it("rejects malformed or non-base64 data: URLs", async () => {
    await expect(
      downloadLayerFile("data:image/png,raw-not-base64", "png", () => false),
    ).rejects.toThrow("Invalid layer image URL");
    await expect(
      downloadLayerFile("data:image/png;base64,", "png", () => false),
    ).rejects.toThrow("Empty layer image");
  });

  it("rejects http:// URLs unless explicitly allowed by origin policy", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      downloadLayerFile(
        "http://127.0.0.1:8188/view?filename=out.png",
        "png",
        () => false,
      ),
    ).rejects.toThrow("Invalid layer image URL");

    await expect(
      downloadLayerFile(
        "http://127.0.0.1:8188/view?filename=out.png",
        "png",
        () => false,
        { allowedHttpOrigins: ["http://127.0.0.1:9999"] },
      ),
    ).rejects.toThrow("Invalid layer image URL");

    // Prefix spoofing and scheme downgrade must be blocked.
    expect(
      isAllowedLayerImageUrl("http://127.0.0.1:8188@evil.test/a.png", [
        "http://127.0.0.1:8188",
      ]),
    ).toBe(false);
    expect(
      isAllowedLayerImageUrl("http://127.0.0.1.evil.test:8188/a.png", [
        "http://127.0.0.1:8188",
      ]),
    ).toBe(false);
    expect(
      isAllowedLayerImageUrl("http://comfy.local/a.png", [
        "https://comfy.local",
      ]),
    ).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows http:// URLs matching an explicitly allowed ComfyUI origin", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    mocks.createFile.mockResolvedValue({
      write: mocks.write,
      delete: mocks.deleteFile,
    });
    const fetchMock = vi.fn(async () => new Response(bytes));
    vi.stubGlobal("fetch", fetchMock);

    await downloadLayerFile(
      "http://127.0.0.1:8188/view?filename=out.png",
      "png",
      () => false,
      { allowedHttpOrigins: ["http://127.0.0.1:8188/"] },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(mocks.write.mock.calls[0][0])).toEqual(bytes);
  });

  it("keeps blob: URLs working alongside allowedHttpOrigins", async () => {
    const bytes = new Uint8Array([9, 8, 7]);
    mocks.createFile.mockResolvedValue({
      write: mocks.write,
      delete: mocks.deleteFile,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(bytes)),
    );

    await downloadLayerFile("blob:https://plugin.local/123", "png", () => false);
    expect(new Uint8Array(mocks.write.mock.calls[0][0])).toEqual(bytes);
  });

  it("cleans up previously downloaded files when downloadLayerStackFiles fails mid-batch", async () => {
    const file1 = { write: mocks.write, delete: vi.fn() };
    mocks.createFile.mockResolvedValueOnce(file1);
    const bytes = new Uint8Array([10, 20, 30]);
    const b64 = Buffer.from(bytes).toString("base64");

    await expect(
      downloadLayerStackFiles(
        [
          { url: `data:image/png;base64,${b64}`, extension: "png" },
          { url: "http://blocked.local/layer2.png", extension: "png" },
        ],
        () => false,
      ),
    ).rejects.toThrow("Invalid layer image URL");

    expect(file1.delete).toHaveBeenCalledOnce();
  });

  it("overrides .png extension hint with magic-byte extension and rejects all-zero payloads", async () => {
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ]);
    mocks.createFile.mockResolvedValue({
      write: mocks.write,
      delete: mocks.deleteFile,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(webp, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      ),
    );
    await downloadLayerFile("https://result.test/out.png", "png", () => false);
    expect(mocks.createFile).toHaveBeenCalledWith(
      expect.stringMatching(/\.webp$/),
      { overwrite: false },
    );

    mocks.createFile.mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array(64), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      ),
    );
    await expect(
      downloadLayerFile("https://result.test/zeros.png", "png", () => false),
    ).rejects.toThrow(/all-zero/i);
    expect(mocks.createFile).not.toHaveBeenCalled();
  });
});
