import { afterEach, describe, expect, it } from "vitest";
import {
  cancelLlmChatTask,
  runLlmChatStream,
  type LlmStreamEventDto,
  type RuntimeContext,
} from "@henjicc/ai-sdk/llm/streaming";

import { createUxpSmokeFixtureServer } from "../../../scripts/uxp-smoke-server.mjs";

type Fixture = Awaited<ReturnType<typeof createUxpSmokeFixtureServer>>;

let fixture: Fixture | undefined;

function llmRuntime(): RuntimeContext {
  return {
    transport: { fetch: (url, init) => fetch(url, init) },
    credentials: {
      get: async (scope, providerId) =>
        scope === "llm" && providerId === "openai"
          ? "fixture-llm-key"
          : undefined,
    },
    media: {
      read: async () => {
        throw new Error("LLM fixture must not read media");
      },
    },
  };
}

afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

describe("UXP loopback smoke fixture server", () => {
  it("requires the nonce and rejects a non-allowlisted provider target", async () => {
    fixture = await createUxpSmokeFixtureServer({ nonce: "fixture-nonce" });
    await expect(
      fetch(`${fixture.baseUrl}/wrong/health`).then(
        (response) => response.status,
      ),
    ).resolves.toBe(403);
    await expect(
      fetch(
        `${fixture.baseUrl}/${fixture.nonce}/proxy?target=${encodeURIComponent("https://example.com/paid")}`,
      ).then((response) => response.status),
    ).resolves.toBe(403);
    expect(fixture.snapshot().unexpectedRequests).toBe(2);
  });

  it("exposes an exact loopback origin with a dynamic port", async () => {
    fixture = await createUxpSmokeFixtureServer({ nonce: "fixture-nonce" });
    const origin = new URL(fixture.baseUrl);
    expect(origin.protocol).toBe("http:");
    expect(origin.hostname).toBe("127.0.0.1");
    expect(origin.port).toMatch(/^\d+$/);
    expect(origin.pathname).toBe("/");
  });

  it("serves deterministic KIE waiting/success and persists evidence", async () => {
    let persisted: unknown;
    fixture = await createUxpSmokeFixtureServer({
      nonce: "fixture-nonce",
      onEvidence: async (value) => {
        persisted = value;
      },
    });
    const proxy = (target: string, init?: RequestInit) =>
      fetch(
        `${fixture!.baseUrl}/${fixture!.nonce}/proxy?target=${encodeURIComponent(target)}`,
        init,
      );
    await expect(
      proxy("https://api.kie.ai/api/v1/jobs/createTask", {
        method: "POST",
        body: JSON.stringify({ input: { prompt: "UXP SDK smoke" } }),
      }).then((response) => response.json()),
    ).resolves.toMatchObject({ data: { taskId: "kie-smoke-task-1" } });
    const status =
      "https://api.kie.ai/api/v1/jobs/recordInfo?taskId=kie-smoke-task-1";
    await expect(
      proxy(status).then((response) => response.json()),
    ).resolves.toMatchObject({
      data: { state: "waiting" },
    });
    await expect(
      proxy(status).then((response) => response.json()),
    ).resolves.toMatchObject({
      data: { state: "success" },
    });
    const evidence = { marker: "fixture", passed: true };
    await fetch(`${fixture.baseUrl}/${fixture.nonce}/evidence`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(evidence),
    });
    expect(persisted).toMatchObject(evidence);
    expect(fixture.snapshot()).toMatchObject({
      totalCalls: 3,
      kiePolls: 2,
      unexpectedRequests: 0,
    });
  });

  it("emits cross-chunk UTF-8 reasoning, text, usage, stop and DONE SSE frames", async () => {
    fixture = await createUxpSmokeFixtureServer({ nonce: "fixture-nonce" });
    const response = await fetch(
      `${fixture.baseUrl}/${fixture.nonce}/v1/chat/completions`,
      { method: "POST", body: JSON.stringify({ model: "smoke-llm" }) },
    );
    const body = await response.text();
    expect(body).toContain("reasoning_content");
    expect(body).toContain('"reasoning_content":"思考🧠"');
    expect(body).toContain('"content":"你好🌏"');
    expect(body).toContain('"usage"');
    expect(body).toContain('"finish_reason":"stop"');
    expect(body).toContain("data: [DONE]");
    expect(fixture.snapshot().llmUtf8SplitFrames).toBe(2);
  });

  it("runs the SDK narrow streaming entry through reasoning/text/usage/stop", async () => {
    fixture = await createUxpSmokeFixtureServer({ nonce: "fixture-nonce" });
    const events: LlmStreamEventDto[] = [];
    let completed: { output: string; reasoningOutput: string } | undefined;
    let includeUsage = false;
    await expect(
      runLlmChatStream(
        {
          requestId: "node-llm-smoke",
          providerId: "openai",
          modelId: "smoke-llm",
          baseUrl: `${fixture.baseUrl}/${fixture.nonce}`,
          capabilities: { reasoning: true },
          reasoning: { enabled: true, effort: "medium" },
          messages: [{ role: "user", content: "fixture only" }],
        },
        "node-llm-smoke",
        (event) => events.push(event),
        llmRuntime(),
        {
          onRequestBuilt: (info) => {
            includeUsage =
              (
                info.requestPayload.stream_options as
                  | { include_usage?: boolean }
                  | undefined
              )?.include_usage === true;
          },
          onCompleted: (info) => {
            completed = {
              output: info.output,
              reasoningOutput: info.reasoningOutput,
            };
          },
        },
      ),
    ).resolves.toMatchObject({ providerId: "openai", modelId: "smoke-llm" });
    expect(completed).toEqual({
      output: "你好🌏",
      reasoningOutput: "思考🧠",
    });
    expect(events.map((event) => event.type)).toEqual([
      "ReasoningToken",
      "Token",
    ]);
    expect(includeUsage).toBe(true);
    expect(fixture.snapshot().llmUtf8SplitFrames).toBe(2);
  });

  it("cancels the SDK narrow streaming entry with Abort", async () => {
    fixture = await createUxpSmokeFixtureServer({ nonce: "fixture-nonce" });
    const requestId = "node-llm-abort";
    const pending = runLlmChatStream(
      {
        requestId,
        providerId: "openai",
        modelId: "smoke-abort",
        baseUrl: `${fixture.baseUrl}/${fixture.nonce}`,
        messages: [{ role: "user", content: "abort fixture" }],
      },
      requestId,
      () => undefined,
      llmRuntime(),
    );
    setTimeout(() => cancelLlmChatTask(requestId), 20);
    await expect(pending).rejects.toThrow("[task_cancelled]");
  });

  it("serves the exact seven-call Fal media upload and queue flow", async () => {
    fixture = await createUxpSmokeFixtureServer({ nonce: "fixture-nonce" });
    const proxy = (target: string, init?: RequestInit) =>
      fetch(
        `${fixture!.baseUrl}/${fixture!.nonce}/proxy?target=${encodeURIComponent(target)}`,
        init,
      );
    const initiate =
      "https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3";
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    for (const name of ["image", "mask"]) {
      const upload = await proxy(initiate, { method: "POST", body: "{}" }).then(
        (response) => response.json() as Promise<{ upload_url: string }>,
      );
      expect(upload.upload_url).toBe(`https://upload.fixture/${name}`);
      await expect(
        proxy(upload.upload_url, { method: "PUT", body: png }).then(
          (response) => response.status,
        ),
      ).resolves.toBe(204);
    }
    const queue = await proxy("https://queue.fal.run/fal-ai/bria/eraser", {
      method: "POST",
      body: "{}",
    }).then(
      (response) =>
        response.json() as Promise<{
          status_url: string;
          response_url: string;
        }>,
    );
    await expect(
      proxy(queue.status_url).then((response) => response.json()),
    ).resolves.toMatchObject({
      status: "COMPLETED",
    });
    await expect(
      proxy(queue.response_url).then((response) => response.json()),
    ).resolves.toMatchObject({
      image: { url: "https://result.fixture/fal-smoke.png" },
    });
    expect(fixture.snapshot()).toMatchObject({
      totalCalls: 7,
      uploads: 2,
      unexpectedRequests: 0,
    });
  });

  it("observes AbortSignal cancellation without completing a provider request", async () => {
    fixture = await createUxpSmokeFixtureServer({ nonce: "fixture-nonce" });
    const controller = new AbortController();
    const pending = fetch(
      `${fixture.baseUrl}/${fixture.nonce}/proxy?target=${encodeURIComponent(
        "https://api.kie.ai/api/v1/jobs/createTask",
      )}`,
      {
        method: "POST",
        body: JSON.stringify({ input: { prompt: "abort-me" } }),
        signal: controller.signal,
      },
    );
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow(/abort/i);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.snapshot().abortedRequests).toBe(1);
  });
});
