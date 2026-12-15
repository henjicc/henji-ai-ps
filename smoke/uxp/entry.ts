import type { RuntimeContext } from "@henjicc/ai-sdk/runtime";

import {
  createPhotoshopGenerationClient,
  PHOTOSHOP_ERASE_CAPABILITIES,
  PHOTOSHOP_GENERATION_CAPABILITIES,
  PHOTOSHOP_SDK_PACKS,
} from "../../src/infrastructure/ai-sdk/application-profile";
import { createUxpRuntimeContext } from "../../src/infrastructure/ai-sdk/runtime";
import { copySmokeResult, type UxpClipboard } from "./copy-result";
import {
  createScriptedSmokeTransport,
  type ScriptedSmokeTransport,
} from "./in-memory-transport";

const SMOKE_MARKER = "__HENJI_UXP_SDK_SMOKE_ONLY__";
const STORAGE_KEY_PREFIX = "henji-sdk-smoke";
const SYNTHETIC_PNG = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0,
  0, 0, 1, 8, 4, 0, 0, 0, 181, 28, 12, 2, 0, 0, 0, 11, 73, 68, 65, 84, 120, 218,
  99, 100, 248, 15, 0, 1, 5, 1, 1, 39, 24, 227, 102, 0, 0, 0, 0, 73, 69, 78, 68,
  174, 66, 96, 130,
]);

interface CheckResult {
  status: "passed" | "failed";
  detail: unknown;
}

interface SmokeResult {
  marker: string;
  startedAt: string;
  completedAt?: string;
  passed: boolean;
  checks: Record<string, CheckResult>;
}

type HostRequire = (name: string) => unknown;
const requireHost: HostRequire =
  typeof require === "function" ? require : () => ({});

function hostRequire<T>(name: string): T {
  return requireHost(name) as T;
}

function jsonSafeError(error: unknown): Record<string, string> {
  return {
    name: error instanceof Error ? error.name : "UnknownError",
    message: error instanceof Error ? error.message : String(error),
  };
}

async function check(
  result: SmokeResult,
  name: string,
  run: () => Promise<unknown> | unknown,
): Promise<void> {
  try {
    result.checks[name] = { status: "passed", detail: await run() };
  } catch (error) {
    result.checks[name] = { status: "failed", detail: jsonSafeError(error) };
  }
}

function createRuntime(
  transport: ScriptedSmokeTransport,
  logs: unknown[],
  mediaReads: string[],
): RuntimeContext {
  return createUxpRuntimeContext({
    fetcher: transport.fetch,
    readGenerationCredential: async (providerId) =>
      providerId === "kie" || providerId === "fal"
        ? `fixture-${providerId}-key`
        : undefined,
    readEncodedMedia: async (ref) => {
      mediaReads.push(ref);
      return {
        bytes: SYNTHETIC_PNG.slice(),
        mimeType: "image/png",
        filename: ref.includes("mask")
          ? "synthetic-mask.png"
          : "synthetic-image.png",
      };
    },
    logSink: {
      info: (message, context) =>
        logs.push({ level: "info", message, context }),
      warn: (message, context) =>
        logs.push({ level: "warn", message, context }),
      error: (message, context) =>
        logs.push({ level: "error", message, context }),
    },
  });
}

function readEnvironment(): unknown {
  const uxp = hostRequire<typeof import("uxp")>("uxp");
  const photoshop = hostRequire<typeof import("photoshop")>("photoshop");
  const document = photoshop.app.activeDocument;
  let selection: unknown = null;
  if (document) {
    try {
      selection = document.selection.bounds ?? null;
    } catch (error) {
      selection = { unavailable: jsonSafeError(error) };
    }
  }
  return {
    uxpVersion: String(uxp.versions.uxp),
    pluginVersion: String(uxp.versions.plugin),
    hostName: String(uxp.host.name),
    hostVersion: String(uxp.host.version),
    globals: {
      TextEncoder: typeof globalThis.TextEncoder === "function",
      TextDecoder: typeof globalThis.TextDecoder === "function",
      AbortController: typeof AbortController === "function",
      Blob: typeof Blob === "function",
      FormData: typeof FormData === "function",
      fetch: typeof fetch === "function",
      btoa: typeof globalThis.btoa === "function",
      atob: typeof globalThis.atob === "function",
      ReadableStream: typeof ReadableStream === "function",
    },
    missingTextCodecsExpected: true,
    textCodecDependency: "none",
    activeDocument: document
      ? {
          id: document.id,
          name: document.name,
          width: Number(document.width),
          height: Number(document.height),
          activeLayerCount: document.activeLayers.length,
          selection,
        }
      : null,
    documentMutation: "none",
  };
}

async function checkSecureStorage(): Promise<unknown> {
  const { storage } = hostRequire<{
    storage: {
      secureStorage: {
        setItem(key: string, value: Uint8Array): Promise<void>;
        getItem(key: string): Promise<Uint8Array>;
        removeItem(key: string): Promise<void>;
      };
    };
  }>("uxp");
  const key = `${STORAGE_KEY_PREFIX}-round-trip`;
  const expected = Uint8Array.from([
    117, 120, 112, 45, 115, 101, 99, 117, 114, 101, 45, 115, 116, 111, 114, 97,
    103, 101, 45, 115, 109, 111, 107, 101,
  ]);
  try {
    await storage.secureStorage.setItem(key, expected);
    const read = await storage.secureStorage.getItem(key);
    if (
      read.length !== expected.length ||
      read.some((value, index) => value !== expected[index])
    ) {
      throw new Error("secureStorage round trip mismatch");
    }
  } finally {
    await storage.secureStorage.removeItem(key).catch(() => undefined);
  }
  let removed = false;
  try {
    const after = await storage.secureStorage.getItem(key);
    removed = !after || after.length === 0;
  } catch {
    removed = true;
  }
  if (!removed) throw new Error("secureStorage temporary key was not removed");
  return { temporaryKeyOnly: true, roundTrip: true, removed: true };
}

function checkProfile(): unknown {
  const generationProviders = new Set(
    PHOTOSHOP_GENERATION_CAPABILITIES.flatMap(
      (item) => item.profile.providerIds,
    ),
  );
  if (
    PHOTOSHOP_SDK_PACKS.length !== 47 ||
    PHOTOSHOP_GENERATION_CAPABILITIES.length !== 39 ||
    PHOTOSHOP_ERASE_CAPABILITIES.length !== 3 ||
    generationProviders.size !== 7
  ) {
    throw new Error("Photoshop SDK capability profile count mismatch");
  }
  return {
    packs: PHOTOSHOP_SDK_PACKS.length,
    generation: PHOTOSHOP_GENERATION_CAPABILITIES.length,
    erase: PHOTOSHOP_ERASE_CAPABILITIES.length,
    providers: [...generationProviders].sort(),
  };
}

async function checkLogger(
  runtime: RuntimeContext,
  logs: unknown[],
): Promise<unknown> {
  runtime.logger!.info("Bearer fixture-super-secret", {
    event: "uxp.smoke.redaction",
    requestId: "logger-smoke",
    providerId: "fal",
    context: {
      apiKey: "fixture-super-secret",
      image: "data:image/png;base64,abcdefghijklmnopqrstuvwxyz",
      resultUrl: "https://result.fixture/a.png?signature=signed-value",
    },
  });
  const serialized = JSON.stringify(logs);
  for (const secret of [
    "fixture-super-secret",
    "abcdefghijklmnopqrstuvwxyz",
    "signed-value",
  ]) {
    if (serialized.includes(secret))
      throw new Error("logger leaked fixture secret");
  }
  return { redacted: true, entries: logs.length };
}

async function checkKie(
  client: ReturnType<typeof createPhotoshopGenerationClient>,
) {
  const created = await client.generate({
    modelId: "kie-z-image",
    params: { prompt: "UXP SDK smoke", kieZImageAspectRatio: "1:1" },
    requestId: "uxp-smoke-kie",
  });
  if (created.status !== "pending" || !created.taskId) {
    throw new Error("KIE fixture did not create a pending task");
  }
  const completed = await client.continuePolling({
    modelId: "kie-z-image",
    taskId: created.taskId,
    params: { prompt: "UXP SDK smoke", kieZImageAspectRatio: "1:1" },
    requestId: "uxp-smoke-kie",
  });
  if (
    completed.status !== "completed" ||
    completed.url !== "https://result.fixture/kie-smoke.png"
  ) {
    throw new Error("KIE fixture result mismatch");
  }
  return { create: "pending", polls: 2, result: completed.url };
}

async function checkGenerationAbort(
  client: ReturnType<typeof createPhotoshopGenerationClient>,
) {
  const requestId = "uxp-smoke-kie-abort";
  const pending = client.generate({
    modelId: "kie-z-image",
    params: { prompt: "abort-me", kieZImageAspectRatio: "1:1" },
    requestId,
  });
  const cancelTimer = setTimeout(
    () => client.cancel({ namespace: "generation", taskId: requestId }),
    80,
  );
  try {
    await pending;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/cancel|abort/i.test(message)) throw error;
    return { aborted: true, error: message };
  } finally {
    clearTimeout(cancelTimer);
  }
  throw new Error("KIE abort fixture unexpectedly completed");
}

async function checkFalMedia(
  client: ReturnType<typeof createPhotoshopGenerationClient>,
  mediaReads: string[],
) {
  const params = {
    image: ["uxp://synthetic/image.png"],
    mask: ["uxp://synthetic/mask.png"],
  };
  const created = await client.generate({
    modelId: "fal-bria-eraser",
    params,
    requestId: "uxp-smoke-fal-media",
  });
  if (created.status !== "pending" || !created.taskId) {
    throw new Error("Fal media fixture did not create a pending task");
  }
  const completed = await client.continuePolling({
    modelId: "fal-bria-eraser",
    taskId: created.taskId,
    params,
    requestId: "uxp-smoke-fal-media",
  });
  if (completed.url !== "https://result.fixture/fal-smoke.png") {
    throw new Error("Fal fixture result mismatch");
  }
  if (
    mediaReads.join("|") !==
    "uxp://synthetic/image.png|uxp://synthetic/mask.png"
  ) {
    throw new Error(
      `Unexpected UXP MediaReader sequence: ${mediaReads.join("|")}`,
    );
  }
  return { mediaReads, requests: 7, result: completed.url };
}

async function checkEvidencePersistence(result: SmokeResult): Promise<unknown> {
  const { storage } = hostRequire<{
    storage: {
      secureStorage: {
        setItem(key: string, value: Uint8Array): Promise<void>;
        getItem(key: string): Promise<Uint8Array>;
        removeItem(key: string): Promise<void>;
      };
    };
  }>("uxp");
  const key = `${STORAGE_KEY_PREFIX}-evidence`;
  const evidence = Uint8Array.from([
    result.passed ? 1 : 0,
    Object.keys(result.checks).length,
    0x48,
    0x4a,
    0x53,
  ]);
  try {
    await storage.secureStorage.setItem(key, evidence);
    const restored = await storage.secureStorage.getItem(key);
    if (
      restored.length !== evidence.length ||
      restored.some((value, index) => value !== evidence[index])
    ) {
      throw new Error("evidence secureStorage round trip mismatch");
    }
  } finally {
    await storage.secureStorage.removeItem(key).catch(() => undefined);
  }
  let removed = false;
  try {
    const after = await storage.secureStorage.getItem(key);
    removed = !after || after.length === 0;
  } catch {
    removed = true;
  }
  if (!removed) throw new Error("evidence temporary key was not removed");
  return { medium: "secureStorage", roundTrip: true, removed: true };
}

async function checkLlmCompatibility(): Promise<unknown> {
  const promise = (
    globalThis as typeof globalThis & {
      __HENJI_UXP_LLM_SMOKE_PROMISE__?: Promise<unknown>;
    }
  ).__HENJI_UXP_LLM_SMOKE_PROMISE__;
  if (!promise) {
    throw new Error("Independent LLM smoke bundle was not loaded");
  }
  return await promise;
}

async function runSmoke(): Promise<SmokeResult> {
  const result: SmokeResult = {
    marker: SMOKE_MARKER,
    startedAt: new Date().toISOString(),
    passed: false,
    checks: {},
  };
  const logs: unknown[] = [];
  const mediaReads: string[] = [];
  const transport = createScriptedSmokeTransport();
  const runtime = createRuntime(transport, logs, mediaReads);
  const client = createPhotoshopGenerationClient(runtime);
  await check(result, "uxpEnvironment", readEnvironment);
  await check(result, "secureStorage", checkSecureStorage);
  await check(result, "sdkCapabilityProfile", checkProfile);
  await check(result, "loggerRedaction", () => checkLogger(runtime, logs));
  await check(result, "kieCreatePollResult", () => checkKie(client));
  await check(result, "generationAbort", () => checkGenerationAbort(client));
  await check(result, "falMediaUploadQueueResult", () =>
    checkFalMedia(client, mediaReads),
  );
  await check(result, "generationTransportProtocol", () =>
    transport.assertGenerationComplete(),
  );
  await check(result, "llmCompatibility", checkLlmCompatibility);
  client.dispose();
  result.checks.dispose = { status: "passed", detail: { disposed: true } };
  result.completedAt = new Date().toISOString();
  result.passed = Object.values(result.checks).every(
    (item) => item.status === "passed",
  );
  await check(result, "evidencePersistence", () =>
    checkEvidencePersistence(result),
  );
  result.passed = Object.values(result.checks).every(
    (item) => item.status === "passed",
  );
  return result;
}

let copyableResultJson: string | undefined;

function render(result: unknown, copyable = false): void {
  const resultJson = JSON.stringify(result, null, 2);
  const element = document.getElementById("smoke-result");
  if (element) element.textContent = resultJson;
  copyableResultJson = copyable ? resultJson : undefined;
}

function resolveClipboard(): UxpClipboard | undefined {
  const hostNavigator = (
    globalThis as typeof globalThis & {
      navigator?: { clipboard?: UxpClipboard };
    }
  ).navigator;
  if (hostNavigator?.clipboard) return hostNavigator.clipboard;
  return (document as typeof document & { clipboard?: UxpClipboard }).clipboard;
}

function renderCopyFeedback(message: string, status: string): void {
  const element = document.getElementById("copy-feedback");
  if (!element) return;
  element.textContent = message;
  element.setAttribute("data-status", status);
}

let activeRun: Promise<void> | undefined;

function runAndRender(): Promise<void> {
  if (activeRun) return activeRun;
  activeRun = (async () => {
    render({ status: "running", transport: "scripted-in-memory" });
    renderCopyFeedback("验收运行中，完成后可一键复制。", "running");
    try {
      render(await runSmoke(), true);
      renderCopyFeedback("验收已完成，可以复制结果。", "ready");
    } catch (error) {
      render({ passed: false, fatal: jsonSafeError(error) }, true);
      renderCopyFeedback("验收已结束，可以复制失败详情。", "ready");
    }
  })().finally(() => {
    activeRun = undefined;
  });
  return activeRun;
}

const uxp = hostRequire<typeof import("uxp")>("uxp");
uxp.entrypoints.setup({
  panels: {
    "henji-sdk-smoke": {
      show() {
        void runAndRender();
      },
    },
  },
});
document.getElementById("run-smoke")?.addEventListener("click", () => {
  void runAndRender();
});
document.getElementById("copy-result")?.addEventListener("click", () => {
  void copySmokeResult(copyableResultJson, resolveClipboard()).then(
    (feedback) => renderCopyFeedback(feedback.message, feedback.status),
  );
});
void runAndRender();
