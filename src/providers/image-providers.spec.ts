import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../infrastructure/network/provider-node-selector", () => ({
  getProviderNodeCandidates: () => ["https://api.apimart.ai"],
  resolveProviderBaseUrl: (providerId: string) =>
    Promise.resolve(
      providerId === "grsai"
        ? "https://grsai.dakka.com.cn"
        : "https://api.apimart.ai",
    ),
}));

import { ApiMartApi } from "./apimart";
import { BailianApi } from "./bailian";
import { FalApi } from "./fal";
import { GrsaiApi } from "./grsai";
import { VolcengineApi } from "./volcengine";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("image provider protocols", () => {
  it("submits and polls an APIMart task", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse({
          code: 200,
          data: [{ status: "submitted", task_id: "task-1" }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          code: 200,
          data: {
            status: "completed",
            result: { images: [{ url: ["https://example.com/one.png"] }] },
          },
        }),
      );

    const resultPromise = ApiMartApi.sendRequest(
      { model: "z-image-turbo", prompt: "test" },
      "key",
    );
    await vi.runAllTimersAsync();

    await expect(resultPromise).resolves.toEqual([
      "https://example.com/one.png",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain("/v1/tasks/task-1");
  });

  it("unwraps Bailian multimodal image results", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({
        output: {
          choices: [
            {
              message: {
                content: [{ image: "https://example.com/bailian.png" }],
              },
            },
          ],
        },
      }),
    );

    await expect(
      BailianApi.sendRequest({ model: "qwen-image-3.0" }, "key"),
    ).resolves.toEqual(["https://example.com/bailian.png"]);
  });

  it("unwraps Volcengine synchronous image results", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ data: [{ url: "https://example.com/volcengine.png" }] }),
    );

    await expect(
      VolcengineApi.sendRequest({ model: "seedream" }, "key"),
    ).resolves.toEqual(["https://example.com/volcengine.png"]);
  });

  it("submits, polls and unwraps a Fal queue result", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse({
          status_url: "https://queue.fal.run/status/1",
          response_url: "https://queue.fal.run/response/1",
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ status: "COMPLETED" }))
      .mockResolvedValueOnce(
        jsonResponse({
          response: { images: [{ url: "https://example.com/fal.png" }] },
        }),
      );

    const resultPromise = FalApi.runQueueModel(
      "fal-ai/example",
      { prompt: "test", _imagePreprocessor: "opaque-jpeg-384-2048" },
      "key",
    );
    await vi.runAllTimersAsync();

    await expect(resultPromise).resolves.toEqual([
      "https://example.com/fal.png",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const submitted = JSON.parse(
      String((fetchMock.mock.calls[0][1] as RequestInit).body),
    );
    expect(submitted._imagePreprocessor).toBeUndefined();
  });

  it("uses the official Fal CDN v3 initiate contract", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse({
          upload_url: "https://uploads.example.com/signed",
          file_url: "https://v3b.fal.media/files/test.jpg",
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    await expect(
      FalApi.uploadBase64("data:image/jpeg;base64,AA==", "key"),
    ).resolves.toBe("https://v3b.fal.media/files/test.jpg");

    expect(String(fetchMock.mock.calls[0][0])).toContain(
      "/storage/upload/initiate?storage_type=fal-cdn-v3",
    );
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
      Authorization: "Key key",
    });
  });

  it("submits Grsai unified generation and polls the unified result API", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse({ id: "task-grsai", status: "running" }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: "task-grsai",
          status: "succeeded",
          results: [{ url: "https://example.com/grsai.png" }],
        }),
      );

    const resultPromise = GrsaiApi.sendGenerateRequest(
      { model: "nano-banana-2", prompt: "test", images: ["image"] },
      "key",
    );
    await vi.runAllTimersAsync();

    await expect(resultPromise).resolves.toEqual([
      "https://example.com/grsai.png",
    ]);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/v1/api/generate");
    expect(String(fetchMock.mock.calls[1][0])).toContain(
      "/v1/api/result?id=task-grsai",
    );
    const submitted = JSON.parse(
      String((fetchMock.mock.calls[0][1] as RequestInit).body),
    );
    expect(submitted).toMatchObject({ replyType: "async", images: ["image"] });
  });
});
