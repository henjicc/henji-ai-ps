import path from "node:path";
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { evaluateVerifyCommand } = require("./verify-command-guard.cjs") as {
  evaluateVerifyCommand: (
    command: string,
    options?: { root?: string; env?: Record<string, string> },
  ) => { allowed: boolean; reason?: string };
};

const REPO_ROOT = path.resolve(__dirname, "..", "..");

describe("verify-command-guard (photoshop-ai-image)", () => {
  it("blocks full-suite, directory, wildcard, fuzzy, and over-limit test runs", () => {
    const blocked = [
      "pnpm test",
      "pnpm run test",
      "npm test",
      "pnpm check",
      "pnpm run check",
      "pnpm vitest run",
      "vitest run",
      "npx vitest run",
      "pnpm exec vitest run",
      "node node_modules/vitest/vitest.mjs run",
      "pnpm test src/",
      "pnpm test src/core",
      "pnpm test src/*.spec.ts",
      "pnpm test price",
      "pnpm typecheck && pnpm test",
      "pnpm test a.spec.ts b.spec.ts c.spec.ts d.spec.ts e.spec.ts f.spec.ts",
    ];
    for (const cmd of blocked) {
      const verdict = evaluateVerifyCommand(cmd, { root: REPO_ROOT });
      expect(verdict.allowed, `Expected BLOCKED: ${cmd}`).toBe(false);
      expect(verdict.reason).toBeTruthy();
    }
  });

  it("allows targeted test files, non-test checks, and explicit CI / override runs", () => {
    const allowed = [
      "pnpm test src/webview-bridge/client.spec.ts",
      "pnpm test -- src/webview-bridge/client.spec.ts src/core/models/init-controls.spec.ts",
      "pnpm vitest run src/infrastructure/ai-sdk/price-estimate.spec.ts",
      "vitest run -t 'converts USD' src/infrastructure/ai-sdk/price-estimate.spec.ts",
      "pnpm typecheck && pnpm lint",
      "pnpm check:uxp-sdk",
      "HENJI_ALLOW_FULL_TEST=1 pnpm test",
      "$env:HENJI_ALLOW_FULL_TEST='1'; pnpm test",
      "CI=1 pnpm check",
    ];
    for (const cmd of allowed) {
      const verdict = evaluateVerifyCommand(cmd, { root: REPO_ROOT });
      expect(verdict.allowed, `Expected ALLOWED: ${cmd}`).toBe(true);
    }
  });
});
