const fs = require("node:fs");
const path = require("node:path");

const MAX_DIRECT_TEST_FILES = 5;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const GLOB_PATTERN = /[*?[\]{}]/;
const INFO_FLAGS = new Set(["--help", "-h", "--version", "-v"]);

const VITEST_FLAGS_WITH_VALUE = new Set([
  "--mode",
  "--maxWorkers",
  "--minWorkers",
  "-t",
  "--testNamePattern",
  "--reporter",
  "--pool",
  "--project",
  "--config",
  "-c",
  "--root",
  "-r",
  "--dir",
  "--shard",
  "--environment",
  "--outputFile",
  "--testTimeout",
  "--retry",
  "--sequence.seed",
]);

function splitShellSegments(command) {
  const segments = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeSegment(segment) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function stripLeadingEnvAssignments(tokens) {
  const env = {};
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === "cross-env" || token === "env") {
      index += 1;
      continue;
    }
    const eq = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(token);
    if (eq) {
      env[eq[1]] = eq[2];
      index += 1;
      continue;
    }
    break;
  }
  return { env, rest: tokens.slice(index) };
}

function hasExplicitFullTestOverride(command, env) {
  if (
    env.HENJI_ALLOW_FULL_TEST === "1" ||
    env.CI === "1" ||
    env.CI === "true"
  ) {
    return true;
  }
  return /\$env:HENJI_ALLOW_FULL_TEST\s*=\s*['"]?1['"]?|\bHENJI_ALLOW_FULL_TEST=1\b|\$env:CI\s*=\s*['"]?(?:1|true)['"]?|\bCI=(?:1|true)\b/.test(
    command,
  );
}

function extractVitestTargets(args) {
  const targets = [];
  let hasInfoFlag = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && INFO_FLAGS.has(token)) {
      hasInfoFlag = true;
      continue;
    }
    if (!afterDoubleDash && token.startsWith("-")) {
      if (VITEST_FLAGS_WITH_VALUE.has(token)) {
        i += 1;
      }
      continue;
    }
    // Skip Vitest subcommands (run, watch, related, list, bench)
    if (
      targets.length === 0 &&
      ["run", "watch", "related", "list", "bench"].includes(token)
    ) {
      continue;
    }
    targets.push(token);
  }
  return { targets, hasInfoFlag };
}

function validateTargets(targets, root) {
  if (targets.length === 0) {
    return {
      allowed: false,
      reason:
        "拦截全量测试：禁止运行无具体测试文件的全量单测（全量单测由 CI 兜底）。\n" +
        "请只运行与本次改动直接相关的具体测试文件（≤ 5 个），例如：\n" +
        "  pnpm test src/path/to/target.spec.ts\n" +
        "确属 L3 且用户明确要求全量测试时，显式加 HENJI_ALLOW_FULL_TEST=1 放行。",
    };
  }
  if (targets.length > MAX_DIRECT_TEST_FILES) {
    return {
      allowed: false,
      reason:
        `拦截批量测试：单次指定了 ${targets.length} 个测试目标（上限 ${MAX_DIRECT_TEST_FILES} 个）。\n` +
        "请收缩为本次改动直接相关的精准测试文件；确需全量时加 HENJI_ALLOW_FULL_TEST=1 放行。",
    };
  }
  for (const target of targets) {
    const clean = target.replace(/:\d+$/, "");
    if (GLOB_PATTERN.test(clean)) {
      return {
        allowed: false,
        reason:
          `拦截通配符测试（${target}）：禁止用通配符批量扫测，请指定具体测试文件路径。\n` +
          "确需全量时加 HENJI_ALLOW_FULL_TEST=1 放行。",
      };
    }
    const resolved = root ? path.resolve(root, clean) : null;
    if (resolved && fs.existsSync(resolved)) {
      try {
        if (fs.statSync(resolved).isDirectory()) {
          return {
            allowed: false,
            reason:
              `拦截整目录测试（${target}）：禁止传入目录跑批量单测，请指定具体 *.spec.ts / *.test.ts 文件。\n` +
              "确需全量时加 HENJI_ALLOW_FULL_TEST=1 放行。",
          };
        }
      } catch {
        // Fall through to filename check.
      }
    }
    if (!TEST_FILE_PATTERN.test(clean)) {
      return {
        allowed: false,
        reason:
          `拦截模糊筛选测试（${target}）：必须传入具体的 *.spec.ts / *.test.ts 文件路径，防止模糊关键词命中整批用例。\n` +
          "例如：pnpm test src/webview-bridge/client.spec.ts",
      };
    }
  }
  return { allowed: true };
}

function evaluateSegment(segment, { root, allowFull }) {
  const rawTokens = tokenizeSegment(segment);
  if (rawTokens.length === 0) return { allowed: true };

  // Strip PowerShell call operator `&`
  const tokens = rawTokens[0] === "&" ? rawTokens.slice(1) : rawTokens;
  const { env, rest } = stripLeadingEnvAssignments(tokens);
  if (rest.length === 0) return { allowed: true };

  const segAllowFull =
    allowFull ||
    env.HENJI_ALLOW_FULL_TEST === "1" ||
    env.CI === "1" ||
    env.CI === "true";

  const cmd = path.basename(rest[0]).toLowerCase().replace(/\.(?:cmd|exe|ps1)$/, "");
  const args = rest.slice(1);

  // pnpm / npm / yarn test / check / vitest
  if (cmd === "pnpm" || cmd === "npm" || cmd === "yarn") {
    let subIdx = 0;
    while (subIdx < args.length && args[subIdx].startsWith("-")) {
      if (["-C", "--dir", "--filter", "-F", "--prefix"].includes(args[subIdx])) {
        subIdx += 2;
      } else {
        subIdx += 1;
      }
    }
    const sub = args[subIdx];
    const subArgs = args.slice(subIdx + 1);

    if (sub === "run" || sub === "exec") {
      const script = subArgs[0];
      const scriptArgs = subArgs.slice(1);
      if (sub === "run") {
        if (script === "check") {
          if (segAllowFull) return { allowed: true };
          return {
            allowed: false,
            reason:
              "拦截全量检查（pnpm check 包含全量单测与全量构建）：日常改动请只跑相关的精准检查与具体测试文件。\n" +
              "确属 L3 且用户明确要求时，显式加 HENJI_ALLOW_FULL_TEST=1 放行。",
          };
        }
        if (script === "test" || script === "test:watch") {
          if (segAllowFull) return { allowed: true };
          const { targets, hasInfoFlag } = extractVitestTargets(scriptArgs);
          if (hasInfoFlag) return { allowed: true };
          return validateTargets(targets, root);
        }
      }
      if (sub === "exec" && script && path.basename(script).toLowerCase().startsWith("vitest")) {
        if (segAllowFull) return { allowed: true };
        const { targets, hasInfoFlag } = extractVitestTargets(scriptArgs);
        if (hasInfoFlag) return { allowed: true };
        return validateTargets(targets, root);
      }
      return { allowed: true };
    }

    if (sub === "check") {
      if (segAllowFull) return { allowed: true };
      return {
        allowed: false,
        reason:
          "拦截全量检查（pnpm check 包含全量单测与全量构建）：日常改动请只跑相关的精准检查与具体测试文件。\n" +
          "确属 L3 且用户明确要求时，显式加 HENJI_ALLOW_FULL_TEST=1 放行。",
      };
    }

    if (sub === "test" || sub === "test:watch" || sub === "vitest") {
      if (segAllowFull) return { allowed: true };
      const { targets, hasInfoFlag } = extractVitestTargets(subArgs);
      if (hasInfoFlag) return { allowed: true };
      return validateTargets(targets, root);
    }
    return { allowed: true };
  }

  // npx vitest ...
  if (cmd === "npx" && args[0] && path.basename(args[0]).toLowerCase().startsWith("vitest")) {
    if (segAllowFull) return { allowed: true };
    const { targets, hasInfoFlag } = extractVitestTargets(args.slice(1));
    if (hasInfoFlag) return { allowed: true };
    return validateTargets(targets, root);
  }

  // Direct vitest binary
  if (cmd === "vitest") {
    if (segAllowFull) return { allowed: true };
    const { targets, hasInfoFlag } = extractVitestTargets(args);
    if (hasInfoFlag) return { allowed: true };
    return validateTargets(targets, root);
  }

  // node node_modules/vitest/vitest.mjs ... or node scripts/run-tests.mjs ...
  if (cmd === "node" && args[0]) {
    const scriptNorm = args[0].replaceAll("\\", "/").toLowerCase();
    if (
      scriptNorm.endsWith("/vitest.mjs") ||
      scriptNorm.endsWith("scripts/run-tests.mjs")
    ) {
      if (segAllowFull) return { allowed: true };
      const { targets, hasInfoFlag } = extractVitestTargets(args.slice(1));
      if (hasInfoFlag) return { allowed: true };
      return validateTargets(targets, root);
    }
  }

  return { allowed: true };
}

function evaluateVerifyCommand(command, options = {}) {
  const root = options.root || process.cwd();
  const text = String(command || "");
  if (!text.trim()) return { allowed: true };

  const allowFull = hasExplicitFullTestOverride(text, options.env || {});
  const segments = splitShellSegments(text);
  for (const segment of segments) {
    const result = evaluateSegment(segment, { root, allowFull });
    if (!result.allowed) return result;
  }
  return { allowed: true };
}

module.exports = {
  MAX_DIRECT_TEST_FILES,
  evaluateVerifyCommand,
  extractVitestTargets,
  validateTargets,
};
