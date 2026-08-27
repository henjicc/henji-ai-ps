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

import { BailianApi } from "./bailian";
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
