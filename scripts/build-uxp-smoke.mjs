import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

const projectRoot = resolve(import.meta.dirname, "..");
const outputRoot = resolve(projectRoot, ".uxp-smoke");
const distRoot = resolve(outputRoot, "dist");

const vite = resolve(projectRoot, "node_modules/vite/bin/vite.js");
function runBuild(entry) {
  const build = spawnSync(
    process.execPath,
    [vite, "build", "--config", "vite.smoke.config.ts"],
    {
      cwd: projectRoot,
      env: {
        ...process.env,
        UXP_SMOKE_ENTRY: entry,
      },
      encoding: "utf8",
    },
  );
  process.stdout.write(build.stdout ?? "");
  process.stderr.write(build.stderr ?? "");
  if (build.error) throw build.error;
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
if (manifest.requiredPermissions?.network !== undefined) {
  throw new Error(
    "UXP in-memory smoke manifest must not request network access",
  );
}
await Promise.all([
  writeFile(resolve(distRoot, "index.html"), html, "utf8"),
  writeFile(
    resolve(distRoot, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  ),
]);
process.stdout.write(
  `UXP in-memory smoke plugin built: ${distRoot}/manifest.json\n`,
);
