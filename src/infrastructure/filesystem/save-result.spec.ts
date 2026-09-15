import { afterEach, describe, expect, it, vi } from "vitest";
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
      vi.fn(async () => new Response(new Uint8Array([137, 80, 78, 71]))),
    );
    files.pick.mockResolvedValue(null);
    await expect(
      saveResultImage("https://image.test/output.png", "result"),
    ).resolves.toBe(false);
    expect(files.write).not.toHaveBeenCalled();
  });
});
