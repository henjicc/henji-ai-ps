import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  extractVitestTargets,
  validateTargets,
} = require("./lib/verify-command-guard.cjs");

const root = fileURLToPath(new URL("../", import.meta.url));

function main(rawArgs) {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const allowFull =
    Boolean(process.env.CI) || process.env.HENJI_ALLOW_FULL_TEST === "1";

  if (!allowFull) {
    const { targets, hasInfoFlag } = extractVitestTargets(args);
    if (!hasInfoFlag) {
      const verdict = validateTargets(targets, root);
      if (!verdict.allowed) {
        console.error(verdict.reason);
        process.exit(1);
      }
    }
  }

  const vitestBin = path.join(root, "node_modules/vitest/vitest.mjs");
  const child = spawn(process.execPath, [vitestBin, "run", ...args], {
    cwd: root,
    stdio: "inherit",
    windowsHide: true,
  });

  child.once("error", (error) => {
    console.error(error.message);
    process.exit(1);
  });
  child.once("close", (code) => {
    process.exit(code ?? 1);
  });
}

main(process.argv.slice(2));
