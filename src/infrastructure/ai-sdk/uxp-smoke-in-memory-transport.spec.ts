import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createScriptedSmokeTransport,
  LLM_FIXTURE_BASE_URL,
} from "../../../smoke/uxp/in-memory-transport";
import { createPhotoshopGenerationClient } from "./application-profile";
import { createUxpRuntimeContext } from "./runtime";

const SYNTHETIC_PNG = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
]);

afterEach(() => {
  vi.useRealTimers();
});

describe("UXP scripted in-memory smoke transport", () => {
  it("executes KIE create/poll/Abort and Fal upload/queue/result without global fetch", async () => {
    vi.useFakeTimers();
    const globalFetch = vi.spyOn(globalThis, "fetch");
    const transport = createScriptedSmokeTransport();
    const client = createPhotoshopGenerationClient(
      createUxpRuntimeContext({
        fetcher: transport.fetch,
        readGenerationCredential: async (providerId) =>
          providerId === "kie" || providerId === "fal"
            ? `fixture-${providerId}-key`
            : undefined,
        readEncodedMedia: async (ref) => ({
          bytes: SYNTHETIC_PNG.slice(),
          mimeType: "image/png",
          filename: ref.includes("mask")
            ? "synthetic-mask.png"
            : "synthetic-image.png",
        }),
      }),
    );

    const created = await client.generate({
      modelId: "kie-z-image",
      params: { prompt: "UXP SDK smoke", kieZImageAspectRatio: "1:1" },
      requestId: "uxp-smoke-kie",
    });
    expect(created).toMatchObject({
      status: "pending",
      taskId: "kie-smoke-task",
    });
    const kieResult = client.continuePolling({
      modelId: "kie-z-image",
      taskId: created.taskId!,
      params: { prompt: "UXP SDK smoke", kieZImageAspectRatio: "1:1" },
      requestId: "uxp-smoke-kie",
    });
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(kieResult).resolves.toMatchObject({
      status: "completed",
      url: "https://result.fixture/kie-smoke.png",
    });

    const abortRequestId = "uxp-smoke-kie-abort";
    const aborted = client.generate({
      modelId: "kie-z-image",
      params: { prompt: "abort-me", kieZImageAspectRatio: "1:1" },
      requestId: abortRequestId,
    });
    await vi.advanceTimersByTimeAsync(0);
    client.cancel({ namespace: "generation", taskId: abortRequestId });
    await expect(aborted).rejects.toThrow(/cancel|abort/i);

    const params = {
      image: ["uxp://synthetic/image.png"],
      mask: ["uxp://synthetic/mask.png"],
    };
    const falCreated = await client.generate({
      modelId: "fal-bria-eraser",
      params,
      requestId: "uxp-smoke-fal-media",
    });
    expect(falCreated.status).toBe("pending");
    const falResult = client.continuePolling({
      modelId: "fal-bria-eraser",
      taskId: falCreated.taskId!,
      params,
      requestId: "uxp-smoke-fal-media",
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(falResult).resolves.toMatchObject({
      status: "completed",
      url: "https://result.fixture/fal-smoke.png",
    });

    expect(transport.assertGenerationComplete()).toMatchObject({
      totalCalls: 11,
      kiePolls: 2,
      uploads: 2,
      abortedRequests: 1,
      unexpectedRequests: 0,
    });
    expect(globalFetch).not.toHaveBeenCalled();
    client.dispose();
    globalFetch.mockRestore();
  });

  it("rejects every request outside the exact protocol script", async () => {
    const transport = createScriptedSmokeTransport();
    await expect(
      transport.fetch(`${LLM_FIXTURE_BASE_URL}/unexpected`),
    ).rejects.toThrow("unknown request");
    expect(transport.snapshot().unexpectedRequests).toBe(1);
  });
});
