import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiMartApi } from "./apimart";
import { BailianApi } from "./bailian";
import { FalApi } from "./fal";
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
      { prompt: "test" },
      "key",
    );
    await vi.runAllTimersAsync();

    await expect(resultPromise).resolves.toEqual([
      "https://example.com/fal.png",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
