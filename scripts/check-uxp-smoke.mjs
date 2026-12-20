import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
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

async function executeLlmBundleWithoutTextCodecs(source) {
  let networkCalls = 0;
  const sandbox = {
    AbortController: globalThis.AbortController,
    ArrayBuffer: globalThis.ArrayBuffer,
    Headers: globalThis.Headers,
    Uint8Array: globalThis.Uint8Array,
    clearTimeout: globalThis.clearTimeout,
    console: { error() {}, info() {}, log() {}, warn() {} },
    fetch: async () => {
      networkCalls += 1;
      throw new Error("global network disabled");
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
      transport: {
        totalCalls: 2,
        calls: [
          {
            kind: "llm",
            method: "POST",
            url: "https://uxp-smoke.invalid/v1/chat/completions",
            aborted: false,
          },
          {
            kind: "llm",
            method: "POST",
            url: "https://uxp-smoke.invalid/v1/chat/completions",
            aborted: true,
          },
        ],
        kiePolls: 0,
        uploads: 0,
        abortedRequests: 1,
        llmUtf8SplitFrames: 3,
        unexpectedRequests: 0,
      },
    },
    "LLM bundle failed in a VM without TextEncoder/TextDecoder",
  );
  assert.equal(
    networkCalls,
    0,
    "LLM in-memory fixture must never call global fetch",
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
  harnessSource,
  llmHarnessSource,
  fixtureSource,
] = await Promise.all([
  readTree(resolve(projectRoot, "dist")),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/smoke.js"), "utf8"),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/llm-smoke.js"), "utf8"),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/manifest.json"), "utf8"),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/index.html"), "utf8"),
  readFile(resolve(projectRoot, "smoke/uxp/entry.ts"), "utf8"),
  readFile(resolve(projectRoot, "smoke/uxp/llm-entry.ts"), "utf8"),
  readFile(resolve(projectRoot, "smoke/uxp/in-memory-transport.ts"), "utf8"),
]);
const manifest = JSON.parse(manifestSource);
assert.ok(
  smoke.includes(marker),
  "smoke marker missing from independent bundle",
);
assert.ok(smoke.includes("UXP in-memory fixture"));
assert.ok(llmSmoke.includes("UXP in-memory fixture"));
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
// The production plugin officially ships BigModel/GLM prompt optimization via
// @henjicc/ai-sdk/llm/streaming, but the generation-only smoke bundle must stay isolated from LLM providers.
const unselectedBigModelSignature =
  /glm-5\.3-flash|bigmodel-global|open\.bigmodel\.cn|api\.z\.ai/i;
assert.doesNotMatch(
  smoke,
  unselectedBigModelSignature,
  "unselected BigModel support leaked into the generation smoke bundle",
);
assert.equal(
  manifest.requiredPermissions?.network,
  undefined,
  "in-memory smoke manifest must not request network access",
);
assert.doesNotMatch(
  manifestSource,
  /https?:|localhost|127\.0\.0\.1|"domains"/i,
  "in-memory smoke manifest contains a network origin/domain",
);
assert.ok(
  manifestSource.includes('"clipboard": "readAndWrite"'),
  "smoke manifest must declare clipboard write permission",
);
for (const [name, source] of [
  ["generation harness", harnessSource],
  ["LLM harness", llmHarnessSource],
  ["in-memory transport", fixtureSource],
]) {
  assert.doesNotMatch(
    source,
    /globalThis\.fetch|(?:=>|return|=)\s*fetch\s*\(/,
    `${name} contains a global fetch fallback`,
  );
}
assert.ok(
  !harnessSource.includes("new TextEncoder") &&
    !harnessSource.includes("new TextDecoder"),
  "smoke harness must not instantiate unavailable UXP text codecs",
);
assert.match(
  harnessSource,
  /finally\s*{\s*clearTimeout\(cancelTimer\)/,
  "generation Abort timer must be cleared before client disposal",
);
assert.match(
  llmHarnessSource,
  /finally\s*{\s*clearTimeout\(cancelTimer\)/,
  "LLM Abort timer must be cleared after completion",
);

const forbiddenRisks = [
  ["dynamic import", /\bimport\s*\(/],
  ["node protocol", /["']node:/],
  ["eval", /\beval\s*\(/],
  ["new Function", /\bnew\s+Function\s*\(/],
  ["Buffer", /\bBuffer\b/],
  ["process", /\bprocess\b/],
  ["global fetch", /globalThis\.fetch/],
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
    noNetworkManifest: true,
    scriptedInMemoryTransport: true,
    llmNoTextCodecsVm: true,
    forbiddenRisks: 0,
    llmForbiddenRisks: llmRisks.length,
  })}\n`,
);
