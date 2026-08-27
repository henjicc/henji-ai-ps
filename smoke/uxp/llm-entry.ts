import {
  cancelLlmChatTask,
  runLlmChatStream,
  type LlmStreamEventDto,
} from "@henjicc/ai-sdk/llm/streaming";
import type { RuntimeContext } from "@henjicc/ai-sdk/runtime";

const fixtureRoot = `${__UXP_SMOKE_BASE_URL__}/${__UXP_SMOKE_NONCE__}`;

function loopbackOnlyFetch(url: string, init?: RequestInit): Promise<Response> {
  if (!url.startsWith(`${fixtureRoot}/`)) {
    throw new Error(`LLM smoke blocked non-loopback URL: ${url}`);
  }
  return globalThis.fetch(url, init);
}

const runtime: RuntimeContext = {
  transport: { fetch: loopbackOnlyFetch },
  credentials: {
    get: async (scope, providerId) =>
      scope === "llm" && providerId === "openai"
        ? "fixture-llm-key"
        : undefined,
  },
  media: {
    read: async () => {
      throw new Error("LLM smoke does not read media");
    },
  },
};

async function runNormal(): Promise<unknown> {
  const events: LlmStreamEventDto[] = [];
  let requestPayload: Record<string, unknown> | undefined;
  let output: { text: string; reasoning: string } | undefined;
  const request = {
    requestId: "uxp-smoke-llm",
    providerId: "openai",
    modelId: "smoke-llm",
    baseUrl: fixtureRoot,
    capabilities: { reasoning: true },
    reasoning: { enabled: true as const, effort: "medium" as const },
    messages: [{ role: "user" as const, content: "fixture only" }],
  };
  await runLlmChatStream(
    request,
    request.requestId,
    (event) => events.push(event),
    runtime,
    {
      onRequestBuilt: (info) => {
        requestPayload = info.requestPayload;
      },
      onCompleted: (info) => {
        output = { text: info.output, reasoning: info.reasoningOutput };
      },
    },
  );
  const streamOptions = requestPayload?.stream_options as
    | { include_usage?: boolean }
    | undefined;
  if (
    output?.text !== "hello" ||
    output.reasoning !== "think" ||
    streamOptions?.include_usage !== true
  ) {
    throw new Error("LLM SSE fixture mismatch");
  }
  return {
    ...output,
    eventTypes: events.map((event) => event.type),
    usageRequested: true,
    fixtureSentUsage: true,
    fixtureSentFinishReason: "stop",
  };
}

async function runAbort(): Promise<unknown> {
  const requestId = "uxp-smoke-llm-abort";
  const pending = runLlmChatStream(
    {
      requestId,
      providerId: "openai",
      modelId: "smoke-abort",
      baseUrl: fixtureRoot,
      messages: [{ role: "user", content: "abort fixture" }],
    },
    requestId,
    () => undefined,
    runtime,
  );
  setTimeout(() => cancelLlmChatTask(requestId), 80);
  try {
    await pending;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("task_cancelled")) throw error;
    return { aborted: true };
  }
  throw new Error("LLM abort fixture unexpectedly completed");
}

async function run(): Promise<unknown> {
  return { normal: await runNormal(), abort: await runAbort() };
}

(
  globalThis as typeof globalThis & {
    __HENJI_UXP_LLM_SMOKE_PROMISE__?: Promise<unknown>;
  }
).__HENJI_UXP_LLM_SMOKE_PROMISE__ = run();
