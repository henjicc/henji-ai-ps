import { describe, expect, it, vi } from "vitest";
import { createPhotoshopGenerationClient } from "./application-profile";
import { SdkGenerationBridge } from "./generation-client";
import { createUxpRuntimeContext } from "./runtime";
import { getSdkGenerationBinding } from "./generation-registry";

const payload = {
  _layerDecomposition: true,
  size: "2K",
  prompt: "",
  _imagesToUpload: ["data:image/jpeg;base64,/9j/"],
};
const layers = [
  {
    z_index: 1,
    size: "1179x245",
    output_format: "png",
    name: "Title",
    bounding_box: {
      absolute: [202, 63, 872, 202],
      normalized: [187, 58, 806, 186],
    },
    url: "https://result.test/title.png",
  },
  {
    z_index: 0,
    size: "1080x1080",
    output_format: "jpeg",
    url: "https://result.test/base.jpg",
  },
];

describe("Seedream layer decomposition SDK contract", () => {
  it.each(["apimart", "volcengine"])(
    "retains structured layers through %s",
    async (provider) => {
      const requests: RequestInit[] = [];
      const runtime = createUxpRuntimeContext({
        fetcher: async (_url, init) => {
          requests.push(init!);
          const body =
            init?.body instanceof FormData
              ? { url: "https://upload.test/composite.jpg" }
              : provider === "volcengine"
                ? { data: layers }
                : {
                    data: {
                      result: {
                        images: [
                          {
                            url: layers.map((layer) => layer.url),
                            sizes: layers.map((layer) => layer.size),
                            output_formats: layers.map(
                              (layer) => layer.output_format,
                            ),
                            layers,
                          },
                        ],
                      },
                    },
                  };
          return new Response(JSON.stringify(body), {
            headers: { "Content-Type": "application/json" },
          });
        },
        readGenerationCredential: async () => "fixture-key",
        readEncodedMedia: async () => {
          throw new Error("SDK must decode data URLs");
        },
      });
      const bridge = new SdkGenerationBridge({
        client: createPhotoshopGenerationClient(runtime),
      });
      try {
        const result = await bridge.generateDetailed({
          legacyModelId: `${provider}-seedream-5-0-pro`,
          requestId: `layers-${provider}`,
          payload,
        });
        expect(requests).toHaveLength(provider === "apimart" ? 2 : 1);
        const sent = JSON.parse(String(requests.at(-1)!.body));
        expect(sent).toMatchObject({
          layer_decomposition: true,
          size: "2K",
          prompt: "",
        });
        if (provider === "volcengine")
          expect(sent.image).toBe(payload._imagesToUpload[0]);
        else
          expect(sent.image_urls).toEqual([
            "https://upload.test/composite.jpg",
          ]);
        expect(result.structuredOutput?.kind).toBe("layer-stack");
        const stack =
          result.structuredOutput?.kind === "layer-stack"
            ? result.structuredOutput
            : undefined;
        expect(stack?.outputs.map((layer) => layer.zIndex)).toEqual([0, 1]);
        expect(stack?.outputs[1]).toMatchObject({
          name: "Title",
          format: "png",
          boundingBox: { absolute: [202, 63, 872, 202] },
        });
      } finally {
        bridge.dispose();
      }
    },
  );

  it("uploads exactly one image, polls, and retains ordered layers and coordinates", async () => {
    vi.useFakeTimers();
    const calls: { url: string; init?: RequestInit }[] = [];
    const runtime = createUxpRuntimeContext({
      fetcher: async (url, init) => {
        calls.push({ url, init });
        let body: unknown;
        if (url.includes("file-stream-upload"))
          body = { data: { fileUrl: "https://upload.test/composite.jpg" } };
        else if (url.includes("createTask"))
          body = { code: 200, data: { taskId: "layer-job" } };
        else
          body = {
            code: 200,
            data: {
              state: "success",
              resultJson: JSON.stringify({
                resultUrls: layers.map((layer) => layer.url),
                resultObject: { layers_data: layers },
              }),
            },
          };
        return new Response(JSON.stringify(body), {
          headers: { "Content-Type": "application/json" },
        });
      },
      readGenerationCredential: async () => "fixture-key",
      readEncodedMedia: async () => {
        throw new Error("SDK must decode data URLs");
      },
    });
    const bridge = new SdkGenerationBridge({
      client: createPhotoshopGenerationClient(runtime),
    });
    try {
      const pending = bridge.generateDetailed({
        legacyModelId: "kie-seedream-5-0-pro",
        requestId: "layers",
        payload,
      });
      await vi.advanceTimersByTimeAsync(6000);
      const result = await pending;
      expect(calls).toHaveLength(3);
      expect(JSON.parse(String(calls[1].init?.body))).toEqual({
        model: "seedream/5-pro-layer-decomposition",
        input: {
          prompt: "",
          image_url: "https://upload.test/composite.jpg",
          size: "2K",
        },
      });
      expect(result.structuredOutput?.kind).toBe("layer-stack");
      const stack =
        result.structuredOutput?.kind === "layer-stack"
          ? result.structuredOutput
          : undefined;
      expect(stack?.outputs.map((layer) => layer.zIndex)).toEqual([0, 1]);
      expect(stack?.outputs[1]).toMatchObject({
        name: "Title",
        width: 1179,
        height: 245,
        format: "png",
        sourceOutputIndex: 0,
        boundingBox: { normalized: [187, 58, 806, 186] },
      });
    } finally {
      bridge.dispose();
      vi.useRealTimers();
    }
  });

  it("rejects multiple source images before uploading", () => {
    expect(() =>
      getSdkGenerationBinding("kie-seedream-5-0-pro")!.toSdkParams({
        ...payload,
        _imagesToUpload: ["one", "two"],
      }),
    ).toThrow("exactly one");
  });

  it("resumes KIE and APIMart layer decomposition via continuePolling and preserves structuredOutput", async () => {
    vi.useFakeTimers();
    try {
      const variants: Array<{
        legacyModelId: string;
        sdkModelId: string;
        taskId: string;
        params: Record<string, string>;
        response: unknown;
      }> = [
        {
          legacyModelId: "kie-seedream-5-0-pro",
          sdkModelId: "kie-seedream-5.0-pro",
          taskId: "kie-layer-saved",
          params: { kieSeedream50ProMode: "layer-decomposition" },
          response: {
            code: 200,
            data: {
              state: "success",
              resultJson: JSON.stringify({
                resultUrls: layers.map((l) => l.url),
                resultObject: { layers_data: layers },
              }),
            },
          },
        },
        {
          legacyModelId: "apimart-seedream-5-0-pro",
          sdkModelId: "apimart-seedream-5.0-pro",
          taskId: "ap-layer-saved",
          params: { apimartSeedream50ProMode: "layer-decomposition" },
          response: {
            data: {
              status: "completed",
              result: {
                images: [
                  {
                    url: layers.map((l) => l.url),
                    sizes: layers.map((l) => l.size),
                    output_formats: layers.map((l) => l.output_format),
                    layers,
                  },
                ],
              },
            },
          },
        },
      ];
      for (const variant of variants) {
        const calls: Array<{ url: string; init?: RequestInit }> = [];
        const bridge = new SdkGenerationBridge({
          client: createPhotoshopGenerationClient(
            createUxpRuntimeContext({
              fetcher: async (url, init) => {
                calls.push({ url, init });
                return new Response(JSON.stringify(variant.response), {
                  headers: { "Content-Type": "application/json" },
                });
              },
              readGenerationCredential: async () => "fixture-key",
              readEncodedMedia: async () => {
                throw new Error("resume must not read media");
              },
            }),
          ),
        });
        try {
          const pending = bridge.generateDetailed({
            legacyModelId: variant.legacyModelId,
            payload: {},
            requestId: `layer-resume-${variant.taskId}`,
            resume: {
              sdkModelId: variant.sdkModelId,
              taskId: variant.taskId,
              params: variant.params,
            },
          });
          await vi.advanceTimersByTimeAsync(0);
          await vi.advanceTimersByTimeAsync(3_500);
          const result = await pending;
          expect(calls).toHaveLength(1);
          expect(calls[0].init?.method ?? "GET").toBe("GET");
          expect(result.structuredOutput?.kind).toBe("layer-stack");
          const stack =
            result.structuredOutput?.kind === "layer-stack"
              ? result.structuredOutput
              : undefined;
          expect(stack?.outputs.map((l) => l.zIndex)).toEqual([0, 1]);
        } finally {
          bridge.dispose();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
