import { afterEach, describe, expect, it, vi } from "vitest";
import { encodePng } from "../comfyui/png-encoder";
const files = vi.hoisted(() => ({ pick: vi.fn(), write: vi.fn() }));
vi.mock("../../globals", () => ({
  uxp: {
    storage: {
      formats: { binary: "binary" },
      localFileSystem: { getFileForSaving: files.pick },
    },
  },
}));
import { saveResultImage } from "./save-result";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("saving generated images", () => {
  it("preserves bytes and suggests their actual encoding", async () => {
    const bytes = new Uint8Array([255, 216, 255, 224, 1]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(bytes)),
    );
    files.pick.mockResolvedValue({ write: files.write });
    await expect(
      saveResultImage("https://image.test/output.png", "result"),
    ).resolves.toBe(true);
    expect(files.pick).toHaveBeenCalledWith("result.jpg", { types: ["jpg"] });
    expect(new Uint8Array(files.write.mock.calls[0][0])).toEqual(bytes);
  });
  it("does not write a file if the user dismisses the save dialog", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])),
      ),
    );
    files.pick.mockResolvedValue(null);
    await expect(
      saveResultImage("https://image.test/output.png", "result"),
    ).resolves.toBe(false);
    expect(files.write).not.toHaveBeenCalled();
  });

  it("sanitizes and saves SVG outputs with a .svg extension", async () => {
    const rawSvg =
      '<svg viewBox="0 0 64 64" onload="alert(1)"><script>x()</script><circle cx="32" cy="32" r="20"/></svg>';
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`;
    files.pick.mockResolvedValue({ write: files.write });
    await expect(saveResultImage(dataUrl, "vector-logo")).resolves.toBe(true);
    expect(files.pick).toHaveBeenCalledWith("vector-logo.svg", {
      types: ["svg"],
    });
    const written = new TextDecoder().decode(
      new Uint8Array(files.write.mock.calls[0][0]),
    );
    expect(written).not.toContain("<script");
    expect(written).not.toContain("onload");
    expect(written).toContain("<circle");
  });

  it("blocks file://, untrusted http://, and unsafe 3xx redirects when saving results", async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      saveResultImage("file:///C:/Windows/win.ini", "secret"),
    ).rejects.toThrow(/Unsupported image source URL/);
    await expect(
      saveResultImage("http://169.254.169.254/latest/meta-data", "ssrf"),
    ).rejects.toThrow(/Unsupported image source URL/);
    expect(fetchMock).not.toHaveBeenCalled();

    // Allow explicitly configured ComfyUI http:// origin
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(pngBytes)),
    );
    files.pick.mockResolvedValue({ write: files.write });
    await expect(
      saveResultImage("http://127.0.0.1:8188/view?filename=a.png", "comfy", {
        allowedHttpOrigins: ["http://127.0.0.1:8188"],
      }),
    ).resolves.toBe(true);

    // Reject 3xx redirect to untrusted origin
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const res = new Response(pngBytes);
        Object.defineProperty(res, "url", {
          value: "http://169.254.169.254/redirected.png",
        });
        return res;
      }),
    );
    await expect(
      saveResultImage("https://image.test/redirect.png", "redir", {
        allowedHttpOrigins: [],
      }),
    ).rejects.toThrow(/Unsupported image source URL/);
  });

  it("saves PNG streamed as raw ArrayBuffer chunks without triggering Unsupported image encoding", async () => {
    const png = encodePng(new Uint8Array([255, 0, 0, 0, 255, 0]), 2, 1, 3);
    const split = 20;
    const chunks = [
      png.slice(0, split).buffer,
      png.slice(split).buffer,
    ];
    let idx = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        url: "https://cdn.example/provider-output.png",
        headers: new Headers({ "content-type": "image/png" }),
        body: {
          getReader: () => ({
            read: async () =>
              idx < chunks.length
                ? { done: false, value: chunks[idx++] }
                : { done: true, value: undefined },
            cancel: async () => undefined,
            releaseLock: () => undefined,
          }),
        },
      })),
    );
    files.pick.mockResolvedValue({ write: files.write });

    await expect(
      saveResultImage("https://cdn.example/provider-output.png", "saved"),
    ).resolves.toBe(true);
    expect(files.pick).toHaveBeenCalledWith("saved.png", { types: ["png"] });
    const written = new Uint8Array(files.write.mock.calls[0][0]);
    expect(Array.from(written.subarray(0, 8))).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    expect(written).toEqual(png);
  });
});
