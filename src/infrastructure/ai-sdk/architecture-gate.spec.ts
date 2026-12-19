import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { MODELS } from "../../models";
import { ERASE_MODELS } from "../../models/erase";
import { PHOTOSHOP_SDK_PACKS } from "./application-profile";
import { SDK_LAYER_MODELS } from "./layer-decomposition-models";
import { UPSCALE_MODELS } from "./upscale-models";
import { listSdkGenerationBindings } from "./generation-registry";

const SRC_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const REPO_ROOT = dirname(SRC_ROOT);

function sourceFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:ts|tsx)$/.test(entry.name) &&
      !/\.(?:spec|test)\.(?:ts|tsx)$/.test(entry.name)
      ? [path]
      : [];
  });
}

function assertExactCoverage(
  productIds: readonly string[],
  bindingIds: readonly string[],
): void {
  const duplicates = bindingIds.filter(
    (id, index) => bindingIds.indexOf(id) !== index,
  );
  const missing = productIds.filter((id) => !bindingIds.includes(id));
  const extra = bindingIds.filter((id) => !productIds.includes(id));
  if (duplicates.length || missing.length || extra.length) {
    throw new Error(
      `SDK binding coverage mismatch: missing=${missing.join(",")}; extra=${extra.join(",")}; duplicates=${duplicates.join(",")}`,
    );
  }
}

describe("SDK-only product architecture gate", () => {
  it("covers all 86 generation models and three erase tools and seven upscale models exactly once", () => {
    const bindings = listSdkGenerationBindings();
    const generationIds = MODELS.map((model) => model.id);
    const eraseIds = ERASE_MODELS.map((model) => model.id);
    const generationBindings = bindings
      .map((binding) => binding.legacyModelId)
      .filter((id) => generationIds.includes(id));
    const eraseBindings = bindings
      .map((binding) => binding.legacyModelId)
      .filter((id) => eraseIds.includes(id));

    const upscaleIds = UPSCALE_MODELS.map((model) => model.id);
    expect(upscaleIds).toHaveLength(7);
    expect(() =>
      assertExactCoverage(
        [...generationIds, ...eraseIds, ...upscaleIds],
        bindings.map((binding) => binding.legacyModelId),
      ),
    ).not.toThrow();
    expect(generationIds).toHaveLength(86);
    expect(eraseIds).toHaveLength(3);
    expect(bindings).toHaveLength(96);
    expect(() =>
      assertExactCoverage(generationIds, generationBindings),
    ).not.toThrow();
    expect(() => assertExactCoverage(eraseIds, eraseBindings)).not.toThrow();
    expect(MODELS.every((model) => !("generate" in model))).toBe(true);
    expect(ERASE_MODELS.every((model) => !("submit" in model))).toBe(true);

    const sdkModelIds = PHOTOSHOP_SDK_PACKS.flatMap((pack) =>
      pack.models.map((model) => model.meta.id),
    );
    expect(() =>
      assertExactCoverage(
        sdkModelIds,
        bindings.map((binding) => binding.sdkModelId),
      ),
    ).not.toThrow();
    expect(SDK_LAYER_MODELS.map((item) => item.sdkModelId).sort()).toEqual([
      "apimart-seedream-5.0-pro",
      "apimart-seedream-5.5",
      "fal-ai-nano-banana-3",
      "fal-ai-seedream-5.5",
      "kie-nano-banana-3",
      "kie-seedream-5.0-flash",
      "kie-seedream-5.0-pro",
      "kie-seedream-5.5",
      "volcengine-seedream-5.0-flash",
      "volcengine-seedream-5.0-pro",
      "volcengine-seedream-5.5",
    ]);
  });

  it("keeps installed @henjicc/ai-sdk version aligned with package.json and pnpm-lock.yaml", () => {
    const pkg = JSON.parse(
      readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    const installed = JSON.parse(
      readFileSync(
        join(REPO_ROOT, "node_modules/@henjicc/ai-sdk/package.json"),
        "utf8",
      ),
    ) as { version: string };
    const lockfile = readFileSync(join(REPO_ROOT, "pnpm-lock.yaml"), "utf8");
    const declared = pkg.dependencies["@henjicc/ai-sdk"];
    expect(installed.version).toBe(declared);
    expect(lockfile).toContain(`'@henjicc/ai-sdk':`);
    expect(lockfile).toContain(`version: ${declared}`);
  });

  it("turns red when one product binding is removed", () => {
    const productIds = MODELS.map((model) => model.id);
    const bindingIds = listSdkGenerationBindings()
      .map((binding) => binding.legacyModelId)
      .filter((id) => productIds.includes(id));

    expect(() => assertExactCoverage(productIds, bindingIds.slice(1))).toThrow(
      `missing=${bindingIds[0]}`,
    );
  });

  it("keeps product code free of provider networking and polling loops", () => {
    const productRoots = ["api", "app", "core", "features", "models", "tools"];
    const files = productRoots.flatMap((root) =>
      sourceFiles(join(SRC_ROOT, root)),
    );
    const violations = files.flatMap((path) => {
      const source = readFileSync(path, "utf8");
      const reasons = [
        /\b(?:fetch|axios)\s*\(/.test(source) ? "direct-network" : "",
        /while\s*\(\s*true\s*\)/.test(source) ? "unbounded-poll" : "",
        /(?:from|import\s*)\s*["'][^"']*providers\//.test(source)
          ? "provider-import"
          : "",
      ].filter(Boolean);
      return reasons.map((reason) => `${path}:${reason}`);
    });

    expect(violations).toEqual([]);
  });

  it("contains no dormant provider execution layer or PPIO source", () => {
    expect(sourceFiles(join(SRC_ROOT, "providers"))).toEqual([]);
    const ppioFiles = sourceFiles(SRC_ROOT).filter((path) =>
      /ppio/i.test(readFileSync(path, "utf8")),
    );
    expect(ppioFiles).toEqual([]);
  });
});
