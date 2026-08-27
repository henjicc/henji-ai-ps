import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { URL } from "node:url";
import vm from "node:vm";

const projectRoot = resolve(import.meta.dirname, "..");
const marker = "__HENJI_UXP_SDK_SMOKE_ONLY__";

async function readTree(root) {
  const files = [];
  async function visit(path) {
    for (const name of await readdir(path)) {
      const child = resolve(path, name);
      if ((await stat(child)).isDirectory()) await visit(child);
      else files.push(child);
    }
  }
  await visit(root);
  return (await Promise.all(files.map((file) => readFile(file, "utf8")))).join(
    "\n",
  );
}

function splitUtf8Frame(frame, codePoint) {
  const bytes = Buffer.from(frame, "utf8");
  const encodedCodePoint = Buffer.from(codePoint, "utf8");
  const offset = bytes.indexOf(encodedCodePoint);
  assert.ok(offset >= 0, `UTF-8 VM fixture is missing ${codePoint}`);
  return [bytes.subarray(0, offset + 1), bytes.subarray(offset + 1)];
}

function createVmSseResponse(init) {
  const body = JSON.parse(String(init?.body ?? "{}"));
  if (body.model === "smoke-abort") {
    return {
      ok: true,
      status: 200,
      headers: new globalThis.Headers({ "Content-Type": "text/event-stream" }),
      body: new globalThis.ReadableStream({
        start(controller) {
          init?.signal?.addEventListener(
            "abort",
            () =>
              controller.error(
                new globalThis.DOMException("Aborted", "AbortError"),
              ),
            { once: true },
          );
        },
      }),
    };
  }
  const reasoning = splitUtf8Frame(
    'data: {"choices":[{"delta":{"reasoning_content":"思考🧠"}}]}\n\n',
    "思",
  );
  const text = splitUtf8Frame(
    'data: {"choices":[{"delta":{"content":"你好🌏"}}]}\n\n',
    "🌏",
  );
  const tail = Buffer.from(
    'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      "data: [DONE]\n\n",
    "utf8",
  );
  return {
    ok: true,
    status: 200,
    headers: new globalThis.Headers({ "Content-Type": "text/event-stream" }),
    body: new globalThis.ReadableStream({
      start(controller) {
        for (const chunk of [...reasoning, ...text, tail]) {
          controller.enqueue(Uint8Array.from(chunk));
        }
        controller.close();
      },
    }),
  };
}

async function executeLlmBundleWithoutTextCodecs(source) {
  let networkCalls = 0;
  const sandbox = {
    AbortController: globalThis.AbortController,
    DOMException: globalThis.DOMException,
    Headers: globalThis.Headers,
    ReadableStream: globalThis.ReadableStream,
    URL,
    clearTimeout: globalThis.clearTimeout,
    console: { error() {}, info() {}, log() {}, warn() {} },
    fetch: async (_url, init) => {
      networkCalls += 1;
      return createVmSseResponse(init);
    },
    setTimeout: globalThis.setTimeout,
  };
  vm.runInNewContext(source, sandbox, {
    filename: "llm-smoke.no-text-codecs.iife.js",
    timeout: 5_000,
  });
  const result = await sandbox.__HENJI_UXP_LLM_SMOKE_PROMISE__;
  assert.deepEqual(
    JSON.parse(JSON.stringify(result)),
    {
      normal: {
        text: "你好🌏",
        reasoning: "思考🧠",
        eventTypes: ["ReasoningToken", "Token"],
        usageRequested: true,
        fixtureSentUsage: true,
        fixtureSentFinishReason: "stop",
      },
      abort: { aborted: true },
    },
    "LLM bundle failed in a VM without TextEncoder/TextDecoder",
  );
  assert.equal(
    networkCalls,
    2,
    "LLM VM must perform exactly two fixture calls",
  );
}

const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
assert.equal(nodeMajor, 22, "UXP smoke isolation gate requires Node 22.x");

const build = spawnSync(process.execPath, ["scripts/build-uxp-smoke.mjs"], {
  cwd: projectRoot,
  encoding: "utf8",
});
process.stdout.write(build.stdout ?? "");
process.stderr.write(build.stderr ?? "");
assert.equal(build.status, 0, "UXP smoke bundle failed to build");

const [
  production,
  smoke,
  llmSmoke,
  manifestSource,
  html,
  sessionSource,
  harnessSource,
] = await Promise.all([
  readTree(resolve(projectRoot, "dist")),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/smoke.js"), "utf8"),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/llm-smoke.js"), "utf8"),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/manifest.json"), "utf8"),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/index.html"), "utf8"),
  readFile(resolve(projectRoot, ".uxp-smoke/session.json"), "utf8").catch(() =>
    JSON.stringify({
      baseUrl: "http://127.0.0.1:43110",
      nonce: "build-gate",
    }),
  ),
  readFile(resolve(projectRoot, "smoke/uxp/entry.ts"), "utf8"),
]);
const manifest = JSON.parse(manifestSource);
const session = JSON.parse(sessionSource);
const fixtureOrigin = new URL(session.baseUrl).origin;
assert.ok(
  smoke.includes(marker),
  "smoke marker missing from independent bundle",
);
assert.ok(smoke.includes("Smoke transport blocked non-allowlisted URL"));
assert.ok(llmSmoke.includes("LLM smoke blocked non-loopback URL"));
assert.ok(
  html.includes('<script src="llm-smoke.js"></script>'),
  "safe LLM probe must be loaded before the main smoke bundle",
);
assert.ok(
  html.includes('id="copy-result"'),
  "smoke panel must expose the copy-result action",
);
assert.ok(
  !production.includes(marker),
  "smoke code leaked into production bundle",
);
assert.ok(
  !production.includes("127.0.0.1:43110"),
  "loopback smoke URL leaked into production bundle",
);
assert.ok(
  !production.includes("smoke-abort"),
  "LLM smoke fixture leaked into production bundle",
);
assert.ok(
  !manifestSource.includes('"all"'),
  "smoke manifest must not allow all network domains",
);
assert.ok(
  manifest.requiredPermissions?.network?.domains?.length === 1 &&
    manifest.requiredPermissions.network.domains[0] === fixtureOrigin &&
    /^http:\/\/127\.0\.0\.1:\d+$/.test(fixtureOrigin),
  "smoke manifest must only permit the exact active loopback origin",
);
assert.ok(
  manifestSource.includes('"clipboard": "readAndWrite"'),
  "smoke manifest must declare clipboard write permission",
);
assert.ok(
  !harnessSource.includes("new TextEncoder") &&
    !harnessSource.includes("new TextDecoder"),
  "smoke harness must not instantiate unavailable UXP text codecs",
);

const forbiddenRisks = [
  ["dynamic import", /\bimport\s*\(/],
  ["node protocol", /["']node:/],
  ["eval", /\beval\s*\(/],
  ["new Function", /\bnew\s+Function\s*\(/],
  ["Buffer", /\bBuffer\b/],
  ["process", /\bprocess\b/],
];
const risks = forbiddenRisks
  .filter(([, pattern]) => pattern.test(smoke))
  .map(([name]) => name);
assert.deepEqual(
  risks,
  [],
  `UXP smoke bundle contains risk globals: ${risks.join(", ")}`,
);
const llmRisks = forbiddenRisks
  .filter(([, pattern]) => pattern.test(llmSmoke))
  .map(([name]) => name);
assert.deepEqual(
  llmRisks,
  [],
  `LLM streaming probe contains UXP risk globals: ${llmRisks.join(", ")}`,
);

await executeLlmBundleWithoutTextCodecs(llmSmoke);

process.stdout.write(
  `${JSON.stringify({
    smokeBytes: Buffer.byteLength(smoke),
    llmSmokeBytes: Buffer.byteLength(llmSmoke),
    productionIsolation: true,
    loopbackOnlyManifest: true,
    fixtureOrigin,
    llmNoTextCodecsVm: true,
    forbiddenRisks: 0,
    llmForbiddenRisks: llmRisks.length,
  })}\n`,
);
