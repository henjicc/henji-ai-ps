import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";
import vm from "node:vm";

import { build } from "vite";

const EXPECTED_NODE_MAJOR = 22;
const projectRoot = resolve(import.meta.dirname, "..");

const entrySources = {
  catalog: `
    import * as catalogExports from "@henjicc/ai-sdk/catalog";
    globalThis.__HENJI_UXP_SDK_GATE__ = {
      entry: "catalog",
      exportCount: Object.keys(catalogExports).length,
      modelCount: catalogExports.catalog.length,
    };
  `,
  runtime: `
    import { resolveRuntimeContext } from "@henjicc/ai-sdk/runtime";
    let networkCalls = 0;
    const runtime = resolveRuntimeContext({
      transport: { fetch: async () => { networkCalls += 1; throw new Error("network disabled"); } },
      credentials: { get: () => undefined },
      media: { read: async () => { throw new Error("media disabled"); } },
    });
    globalThis.__HENJI_UXP_SDK_GATE__ = {
      entry: "runtime",
      networkCalls,
      hasRuntime: Boolean(runtime.transport && runtime.credentials && runtime.media),
    };
  `,
  runtimeFull: `
    import * as runtimeExports from "@henjicc/ai-sdk/runtime";
    globalThis.__HENJI_UXP_SDK_GATE__ = {
      entry: "runtimeFull",
      exportCount: Object.keys(runtimeExports).length,
    };
  `,
  generation: `
    import { createGenerationClient } from "@henjicc/ai-sdk/generation";
    let networkCalls = 0;
    const client = createGenerationClient({
      runtime: {
        transport: { fetch: async () => { networkCalls += 1; throw new Error("network disabled"); } },
        credentials: { get: () => undefined },
        media: { read: async () => { throw new Error("media disabled"); } },
      },
    });
    const catalogSize = client.catalog.list().length;
    client.dispose();
    globalThis.__HENJI_UXP_SDK_GATE__ = {
      entry: "generation",
      networkCalls,
      catalogSize,
      disposed: true,
    };
  `,
  root: `
    import { createAIClient } from "@henjicc/ai-sdk";
    let networkCalls = 0;
    const client = createAIClient({
      runtime: {
        transport: { fetch: async () => { networkCalls += 1; throw new Error("network disabled"); } },
        credentials: { get: () => undefined },
        media: { read: async () => { throw new Error("media disabled"); } },
      },
      providers: [],
      models: [],
    });
    const catalogSize = client.catalog.list().length;
    client.dispose();
    globalThis.__HENJI_UXP_SDK_GATE__ = {
      entry: "root",
      networkCalls,
      catalogSize,
      disposed: true,
    };
  `,
};

const riskPatterns = {
  staticImport: /(^|[;}])\s*import\s+(?!\()/g,
  dynamicImport: /\bimport\s*\(/g,
  require: /\brequire\s*\(/g,
  nodeProtocol: /["']node:/g,
  eval: /\beval\s*\(/g,
  newFunction: /\bnew\s+Function\s*\(/g,
  Buffer: /\bBuffer\b/g,
  process: /\bprocess\b/g,
  globalFetch: /(?<![.\w])fetch\s*\(/g,
  btoa: /\bbtoa\b/g,
  atob: /\batob\b/g,
  ReadableStream: /\bReadableStream\b/g,
  TransformStream: /\bTransformStream\b/g,
  WritableStream: /\bWritableStream\b/g,
  File: /\bFile\b/g,
};

const safeSubsetRisks = Object.keys(riskPatterns);
const rootBlockerRisks = ["Buffer", "process", "ReadableStream", "File"];

function countMatches(source, pattern) {
  return [...source.matchAll(pattern)].length;
}

function auditBundle(source) {
  return Object.fromEntries(
    Object.entries(riskPatterns).map(([name, pattern]) => [
      name,
      countMatches(source, pattern),
    ]),
  );
}

function createUxpLikeSandbox(onFetch) {
  return {
    AbortController: globalThis.AbortController,
    Blob: globalThis.Blob,
    DOMException: globalThis.DOMException,
    FormData: globalThis.FormData,
    Headers: globalThis.Headers,
    ReadableStream: globalThis.ReadableStream,
    Request: globalThis.Request,
    Response: globalThis.Response,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
    TransformStream: globalThis.TransformStream,
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
    WritableStream: globalThis.WritableStream,
    clearInterval: globalThis.clearInterval,
    clearTimeout: globalThis.clearTimeout,
    console: { info() {}, warn() {}, error() {}, log() {} },
    fetch: onFetch,
    queueMicrotask: globalThis.queueMicrotask,
    setInterval: globalThis.setInterval,
    setTimeout: globalThis.setTimeout,
  };
}

async function buildEntry(tempRoot, name, source) {
  const entry = join(tempRoot, `${name}.entry.js`);
  const outDir = join(tempRoot, `${name}-dist`);
  await writeFile(entry, source, "utf8");

  await build({
    root: projectRoot,
    configFile: false,
    logLevel: "silent",
    build: {
      emptyOutDir: true,
      lib: {
        entry,
        formats: ["iife"],
        name: `HenjiUxpSdk${name}`,
        fileName: () => `${name}.iife.js`,
      },
      minify: "esbuild",
      outDir,
      sourcemap: false,
      target: "es2020",
      rollupOptions: {
        treeshake: name === "generation" ? false : undefined,
      },
    },
  });

  const outputPath = join(outDir, `${name}.iife.js`);
  const output = await readFile(outputPath, "utf8");
  return { output, outputPath };
}

function executeBundle(source, name) {
  let globalNetworkCalls = 0;
  const sandbox = createUxpLikeSandbox(async () => {
    globalNetworkCalls += 1;
    throw new Error("global network disabled");
  });

  vm.runInNewContext(source, sandbox, {
    filename: `${name}.iife.js`,
    timeout: 5_000,
  });

  return {
    globalNetworkCalls,
    result: sandbox.__HENJI_UXP_SDK_GATE__,
  };
}

async function main() {
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
  assert.equal(
    nodeMajor,
    EXPECTED_NODE_MAJOR,
    `UXP SDK gate requires Node ${EXPECTED_NODE_MAJOR}.x`,
  );

  const tempRoot = await mkdtemp(
    join(projectRoot, "node_modules/.uxp-sdk-gate-"),
  );
  const report = {};

  try {
    for (const [name, source] of Object.entries(entrySources)) {
      const bundle = await buildEntry(tempRoot, name, source);
      const execution = executeBundle(bundle.output, name);
      const risks = auditBundle(bundle.output);

      assert.equal(
        execution.globalNetworkCalls,
        0,
        `${name} used global fetch`,
      );
      assert.equal(
        execution.result?.networkCalls ?? 0,
        0,
        `${name} used RuntimeContext.transport`,
      );

      report[name] = {
        bytes: Buffer.byteLength(bundle.output),
        networkCalls:
          execution.globalNetworkCalls + (execution.result?.networkCalls ?? 0),
        risks,
        runtime: execution.result,
      };
    }

    for (const name of ["catalog", "runtime", "generation"]) {
      const unsafe = safeSubsetRisks.filter(
        (risk) => report[name].risks[risk] > 0,
      );
      assert.deepEqual(
        unsafe,
        [],
        `${name} contains UXP risk globals: ${unsafe}`,
      );
    }

    assert.equal(
      report.generation.runtime.catalogSize,
      99,
      "Generation-only catalog size changed",
    );

    const rootBlockers = rootBlockerRisks.filter(
      (risk) => report.root.risks[risk] > 0,
    );
    assert.ok(
      rootBlockers.length > 0,
      "SDK root blocker signature changed; review before declaring UXP-safe",
    );
    assert.ok(
      report.runtimeFull.risks.atob > 0,
      "Full runtime export risk signature changed; review its UXP status",
    );

    const result = {
      node: process.versions.node,
      sdk: "@henjicc/ai-sdk@0.1.4",
      safeForNextStep: [
        "catalog full export",
        "runtime named adapter subset",
        "generation-only client",
      ],
      auditOnly: ["runtime full namespace"],
      expectedBlocked: ["root client", "LLM"],
      rootBlockers,
      bundles: report,
    };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await rm(tempRoot, { force: true, recursive: true });
  }
}

main().catch((error) => {
  globalThis.console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
