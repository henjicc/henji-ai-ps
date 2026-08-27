import {
  cancelLlmChatTask,
  runLlmChatStream,
  type LlmStreamEventDto,
} from "@henjicc/ai-sdk/llm/streaming";
import type { RuntimeContext } from "@henjicc/ai-sdk/runtime";
import {
  createScriptedSmokeTransport,
  LLM_FIXTURE_BASE_URL,
} from "./in-memory-transport";

const transport = createScriptedSmokeTransport();

const runtime: RuntimeContext = {
  transport: { fetch: transport.fetch },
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
    baseUrl: LLM_FIXTURE_BASE_URL,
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
    output?.text !== "你好🌏" ||
    output.reasoning !== "思考🧠" ||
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
      baseUrl: LLM_FIXTURE_BASE_URL,
      messages: [{ role: "user", content: "abort fixture" }],
    },
    requestId,
    () => undefined,
    runtime,
  );
  const cancelTimer = setTimeout(() => cancelLlmChatTask(requestId), 80);
  try {
    await pending;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("task_cancelled")) throw error;
    return { aborted: true };
  } finally {
    clearTimeout(cancelTimer);
  }
  throw new Error("LLM abort fixture unexpectedly completed");
}

async function run(): Promise<unknown> {
  const normal = await runNormal();
  const abort = await runAbort();
  return {
    normal,
    abort,
    transport: transport.assertLlmComplete(),
  };
}

(
  globalThis as typeof globalThis & {
    __HENJI_UXP_LLM_SMOKE_PROMISE__?: Promise<unknown>;
  }
).__HENJI_UXP_LLM_SMOKE_PROMISE__ = run();
