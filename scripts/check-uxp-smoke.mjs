import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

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

const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
assert.equal(nodeMajor, 22, "UXP smoke isolation gate requires Node 22.x");

const build = spawnSync(process.execPath, ["scripts/build-uxp-smoke.mjs"], {
  cwd: projectRoot,
  encoding: "utf8",
});
process.stdout.write(build.stdout ?? "");
process.stderr.write(build.stderr ?? "");
assert.equal(build.status, 0, "UXP smoke bundle failed to build");

const [production, smoke, llmSmoke, manifest, html] = await Promise.all([
  readTree(resolve(projectRoot, "dist")),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/smoke.js"), "utf8"),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/llm-smoke.js"), "utf8"),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/manifest.json"), "utf8"),
  readFile(resolve(projectRoot, ".uxp-smoke/dist/index.html"), "utf8"),
]);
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
  !manifest.includes('"all"'),
  "smoke manifest must not allow all network domains",
);
assert.ok(
  manifest.includes('"http://127.0.0.1"'),
  "smoke manifest must only permit the loopback host",
);
assert.ok(
  manifest.includes('"clipboard": "readAndWrite"'),
  "smoke manifest must declare clipboard write permission",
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

process.stdout.write(
  `${JSON.stringify({
    smokeBytes: Buffer.byteLength(smoke),
    llmSmokeBytes: Buffer.byteLength(llmSmoke),
    productionIsolation: true,
    loopbackOnlyManifest: true,
    forbiddenRisks: 0,
    llmForbiddenRisks: llmRisks.length,
  })}\n`,
);
