import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { MODELS } from "../../models";
import { ERASE_MODELS } from "../../models/erase";
import { OUTPAINT_NATIVE_MODELS } from "../../models/outpaint";
import { PHOTOSHOP_SDK_PACKS } from "./application-profile";
import { UPSCALE_MODELS } from "./upscale-models";
import { listSdkGenerationBindings } from "./generation-registry";

const SRC_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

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
  it("covers every generation, erase, upscale, and outpaint model with a 1:1 SDK binding", () => {
    const bindings = listSdkGenerationBindings();
    const generationIds = MODELS.map((model) => model.id);
    const eraseIds = ERASE_MODELS.map((model) => model.id);
    const upscaleIds = UPSCALE_MODELS.map((model) => model.id);
    const outpaintIds = OUTPAINT_NATIVE_MODELS.map((model) => model.id);

    expect(generationIds.length).toBeGreaterThan(0);
    expect(eraseIds.length).toBeGreaterThan(0);
    expect(upscaleIds.length).toBeGreaterThan(0);
    expect(outpaintIds.length).toBeGreaterThan(0);

    expect(() =>
      assertExactCoverage(
        [...generationIds, ...eraseIds, ...upscaleIds, ...outpaintIds],
        bindings.map((binding) => binding.legacyModelId),
      ),
    ).not.toThrow();

    const sdkModelIds = PHOTOSHOP_SDK_PACKS.flatMap((pack) =>
      pack.models.map((model) => model.meta.id),
    );
    expect(() =>
      assertExactCoverage(
        sdkModelIds,
        bindings.map((binding) => binding.sdkModelId),
      ),
    ).not.toThrow();

    expect(MODELS.every((model) => !("generate" in model))).toBe(true);
    expect(ERASE_MODELS.every((model) => !("submit" in model))).toBe(true);
    expect(OUTPAINT_NATIVE_MODELS.every((model) => !("generate" in model))).toBe(
      true,
    );
    expect(() =>
      assertExactCoverage(generationIds, generationIds.slice(1)),
    ).toThrow(`missing=${generationIds[0]}`);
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
});
