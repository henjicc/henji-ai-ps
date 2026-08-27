import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { URL } from "node:url";

const projectRoot = resolve(import.meta.dirname, "..");
const outputRoot = resolve(projectRoot, ".uxp-smoke");
const distRoot = resolve(outputRoot, "dist");

async function readSession() {
  try {
    return JSON.parse(
      await readFile(resolve(outputRoot, "session.json"), "utf8"),
    );
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { baseUrl: "http://127.0.0.1:43110", nonce: "build-gate" };
    }
    throw error;
  }
}

const session = await readSession();
const fixtureUrl = new URL(session.baseUrl);
const fixturePort = Number.parseInt(fixtureUrl.port, 10);
if (
  fixtureUrl.protocol !== "http:" ||
  fixtureUrl.hostname !== "127.0.0.1" ||
  !/^\d+$/.test(fixtureUrl.port) ||
  fixturePort < 1 ||
  fixturePort > 65_535 ||
  fixtureUrl.username ||
  fixtureUrl.password ||
  fixtureUrl.pathname !== "/" ||
  fixtureUrl.search ||
  fixtureUrl.hash
) {
  throw new Error(
    "UXP smoke session baseUrl must be an exact http://127.0.0.1:<port> origin",
  );
}
if (
  typeof session.nonce !== "string" ||
  !/^(?:[a-f0-9]{36}|build-gate)$/.test(session.nonce)
) {
  throw new Error("UXP smoke session nonce is invalid");
}
const fixtureOrigin = fixtureUrl.origin;
const vite = resolve(projectRoot, "node_modules/.bin/vite");
function runBuild(entry) {
  const build = spawnSync(vite, ["build", "--config", "vite.smoke.config.ts"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      UXP_SMOKE_BASE_URL: session.baseUrl,
      UXP_SMOKE_NONCE: session.nonce,
      UXP_SMOKE_ENTRY: entry,
    },
    encoding: "utf8",
  });
  process.stdout.write(build.stdout ?? "");
  process.stderr.write(build.stderr ?? "");
  if (build.status !== 0) process.exit(build.status ?? 1);
}

runBuild("generation");
runBuild("llm");

await mkdir(distRoot, { recursive: true });
const [html, manifestTemplate] = await Promise.all([
  readFile(resolve(projectRoot, "smoke/uxp/index.html"), "utf8"),
  readFile(resolve(projectRoot, "smoke/uxp/manifest.template.json"), "utf8"),
]);
const manifest = JSON.parse(manifestTemplate);
const network = manifest.requiredPermissions?.network;
if (!network || !Array.isArray(network.domains)) {
  throw new Error("UXP smoke manifest template is missing network domains");
}
network.domains = [fixtureOrigin];
await Promise.all([
  writeFile(resolve(distRoot, "index.html"), html, "utf8"),
  writeFile(
    resolve(distRoot, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  ),
]);
process.stdout.write(
  `UXP smoke plugin built for ${fixtureOrigin}: ${distRoot}/manifest.json\n`,
);
