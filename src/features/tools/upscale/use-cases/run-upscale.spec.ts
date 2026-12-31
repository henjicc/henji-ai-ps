import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  key: vi.fn(),
  enabled: vi.fn(),
  capture: vi.fn(),
  generate: vi.fn(),
}));
vi.mock("../../../../infrastructure/storage", () => ({
  getApiKey: mocks.key,
  isProviderEnabled: mocks.enabled,
  getProviderConfig: (id: string) => ({ id, name: "fal", userVisible: true }),
  getHiddenModels: () => [],
}));
vi.mock("../../../../infrastructure/ai-sdk/generation-client", () => ({
  getDefaultSdkGenerationBridge: () => ({ generate: mocks.generate }),
}));
vi.mock("../../../../photoshop/queries/upscale-source", () => ({
  captureUpscaleSource: mocks.capture,
}));
vi.mock("../../../../photoshop/commands/upscale-result", () => ({
  placeUpscaleResult: vi.fn(),
}));
vi.mock("../../../../i18n", () => ({ t: (key: string) => key }));
import {
  clearLoadedExtensions,
  hydrateExtensions,
  type ExtensionDesktopBridge,
} from "../../../../infrastructure/extensions/runtime";
import { runUpscale } from "./run-upscale";
const source = { documentId: 12, name: "Source", width: 1000, height: 1000 };
const options = () => ({
  modelId: "fal-ai-seedvr2-image-upscale",
  params: {},
  isCancelled: () => false,
  onStage: vi.fn(),
});

describe("upscale orchestration", () => {
  afterEach(() => {
    clearLoadedExtensions();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enabled.mockReturnValue(true);
    mocks.key.mockResolvedValue("key");
    mocks.capture.mockResolvedValue({
      source,
      image: "data:image/png;base64,AAAA",
    });
    mocks.generate.mockResolvedValue(["https://result.test/upscale.png"]);
  });
  it("keeps the captured source identity and uses only the Fal credential", async () => {
    const input = options();
    expect(await runUpscale(input)).toMatchObject({
      source,
      url: "https://result.test/upscale.png",
    });
    expect(mocks.key).toHaveBeenCalledWith("fal");
    expect(mocks.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        isCancelled: input.isCancelled,
        payload: {
          upscaleParams: {
            falSeedvr2UpscaleFactor: 2,
            falSeedvr2NoiseScale: 0.1,
          },
          _imagesToUpload: ["data:image/png;base64,AAAA"],
        },
      }),
    );
  });
  it("requires credentials before touching the document", async () => {
    mocks.key.mockResolvedValue("");
    await expect(runUpscale(options())).rejects.toThrow("upscale_missing_key");
    expect(mocks.capture).not.toHaveBeenCalled();
  });
  it("does not submit a paid request when cancelled during capture", async () => {
    let cancelled = false;
    mocks.capture.mockImplementationOnce(async () => {
      cancelled = true;
      return { source, image: "png" };
    });
    await expect(
      runUpscale({ ...options(), isCancelled: () => cancelled }),
    ).rejects.toThrow("Cancelled");
    expect(mocks.generate).not.toHaveBeenCalled();
  });
  it("rejects an empty response", async () => {
    mocks.generate.mockResolvedValue([]);
    await expect(runUpscale(options())).rejects.toThrow("upscale_empty_result");
  });

  it("blocks upscale before capture when Fal provider is disabled", async () => {
    mocks.enabled.mockReturnValue(false);
    await expect(runUpscale(options())).rejects.toThrow("error_provider_disabled");
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("re-checks provider availability after capture before uploading or generating", async () => {
    mocks.capture.mockImplementationOnce(async () => {
      mocks.enabled.mockReturnValue(false);
      return { source, image: "data:image/png;base64,AAAA" };
    });
    await expect(runUpscale(options())).rejects.toThrow("error_provider_disabled");
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("forwards the pinned target document across an async credential pause", async () => {
    let releaseKey!: (value: string) => void;
    mocks.key.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          releaseKey = resolve;
        }),
    );
    const targetDocument = { documentId: 12, width: 1000, height: 1000 };
    const pending = runUpscale({ ...options(), targetDocument });
    await Promise.resolve();
    releaseKey("fal-key");
    await pending;

    expect(mocks.capture).toHaveBeenCalledWith(
      expect.any(Function),
      targetDocument,
    );
  });

  it("executes an extension upscale model via runUpscale with task='upscale' and bypasses built-in SDK checks", async () => {
    mocks.enabled.mockReturnValue(false);
    mocks.key.mockResolvedValue("");
    const received: unknown[] = [];
    const bridge: ExtensionDesktopBridge = {
      async call(method: string, ...args: unknown[]) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-up-1",
            extensions: [
              {
                id: "ext-up",
                installDir: "/ext/ext-up",
                hasWebSession: false,
                config: {},
                manifest: {
                  schemaVersion: 1,
                  id: "ext-up",
                  name: "扩展放大",
                  version: "1.0.0",
                  entry: "connector.js",
                  contributes: {
                    provider: { id: "ext-up", name: "扩展放大" },
                    models: [
                      {
                        id: "vendor/super-res:4x",
                        name: "SuperRes 4x",
                        kind: "upscale",
                      },
                    ],
                  },
                },
                code: `
                  export async function generateImage(ctx, req) {
                    await ctx.http.fetch("https://ext.example.com/upscale", {
                      method: "POST",
                      body: {
                        modelId: req.modelId,
                        task: req.task,
                        inputImages: req.inputImages,
                      },
                    });
                    return ["https://result.example/ext-upscaled.png"];
                  }
                `,
              },
            ],
          } as never;
        }
        if (method === "DesktopHost.ExtFetch") {
          received.push(JSON.parse(String((args[0] as { bodyText: string }).bodyText)));
          return {
            status: 200,
            statusText: "200 OK",
            headers: {},
            bodyText: "{}",
            isBinary: false,
          } as never;
        }
        return null as never;
      },
    };
    await hydrateExtensions(bridge);

    const out = await runUpscale({
      ...options(),
      modelId: "ext:ext-up:vendor/super-res:4x",
    });

    expect(out).toMatchObject({
      source,
      url: "https://result.example/ext-upscaled.png",
    });
    expect(mocks.key).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(received).toEqual([
      {
        modelId: "vendor/super-res:4x",
        task: "upscale",
        inputImages: ["data:image/png;base64,AAAA"],
      },
    ]);

    clearLoadedExtensions();
    await expect(
      runUpscale({ ...options(), modelId: "ext:ext-up:vendor/super-res:4x" }),
    ).rejects.toThrow("未启用或未加载");
  });
});
