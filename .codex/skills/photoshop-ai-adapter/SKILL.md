---
name: photoshop-ai-adapter
description: Adapt providers and models for the Photoshop UXP plugin in this repository. Use when adding or revising models backed by `@henjicc/ai-sdk` under `src/models` and `src/infrastructure/ai-sdk`, wiring provider API keys/settings/localization, auditing capability flags, or fixing payload, ratio, resolution, reference-image, polling, or cancellation behavior across Edit, Generate, Erase, Upscale, and Layer Decomposition.
---

# Photoshop AI Adapter

Implement adapter work in this repository by following the real `@henjicc/ai-sdk` modular architecture instead of inventing a new pattern.

The active codebase is the TypeScript/React rewrite under `src/` (Bolt UXP + Vite + React + TS). Provider networking, multipart/CDN upload, polling, and response parsing live exclusively in `@henjicc/ai-sdk` — **never** recreate `src/providers/` or attach `generate()` methods onto model definitions. The legacy CommonJS plugin is archived under `old_version/` only as a behavior reference.

## Start Here

- Read `docs/rules/architecture.md` and `docs/rules/testing.md` for layer boundaries, SDK fault attribution, model contracts, and targeted testing rules.
- Inspect `src/infrastructure/ai-sdk/model-packs.ts` and `src/infrastructure/ai-sdk/model-manifest.ts` for the single authoritative on-demand SDK pack & binding registration.
- Inspect `src/models/shared/sdk-image-model.ts` for the declarative SDK-driven image model factory (`createSdkImageModel`) and `createDirectSdkBinding`.
- Inspect `src/infrastructure/ai-sdk/architecture-gate.spec.ts` for the dynamic 1:1 pack-to-model coverage invariant and UXP architecture boundary checks.

## Workflow

1. Classify the task before editing.
   - New model on an existing provider: import its individual `@henjicc/ai-sdk/models/<provider>/<model>` pack in `model-packs.ts`, bind it once in `model-manifest.ts` (prefer `createDirectSdkBinding`), and declare its UI/product model via `createSdkImageModel` in `src/models/`.
   - Bug fix on an existing model: inspect the exact installed SDK model definition under `node_modules/@henjicc/ai-sdk/dist/catalog/` first to verify whether the fix belongs in host mapping or upstream SDK.
   - Layer decomposition / upscale / erase: layer decomposition is derived automatically from `PHOTOSHOP_GENERATION_PACKS` models carrying the `layer-decomposition` tag (never double-registered); erase and upscale use `PHOTOSHOP_ERASE_PACKS` / `PHOTOSHOP_UPSCALE_PACKS`.

2. Preserve the project contracts.
   - Use TypeScript (strict) + ESM; never import `@henjicc/ai-sdk` root or `@henjicc/ai-sdk/catalog` in production code (tree-shaking and UXP safety require individual pack imports).
   - Keep panel-facing option names in `camelCase`; emit flat semantic payloads or `_sdkParams` directly — avoid fabricating fake provider HTTP request shells only to re-parse them in bindings.
   - Keep model modules implementing `Model` (`src/core/types/index.ts`) WITHOUT `generate()`.
   - Never leak internal helper fields (`_imagesToUpload`, `_sdkParams`, `_layerDecomposition`) into outbound provider bodies.

3. Treat Edit and Generate as separate products sharing one model definition.
   - Edit mode receives `selectionImage` (first) plus optional `referenceImages`; Generate mode never has `selectionImage`.
   - Respect SDK `inputLimits.images.max` (Edit `maxRefImages = maxTotal - 1`, Generate `maxRefImagesGenerate = maxTotal`). Never expose Edit on text-to-image-only models (`images.max === 0`), and never expose Generate on edit-only models (`images.min > 0`).
   - Keep `resolution` as a primary always-visible control whenever the active model/channel supports independent resolution selection.

4. Re-check UI, gates, and tests after editing.
   - Rely on dynamic 1:1 contract invariants (no missing, extra, or duplicate model/pack bindings) rather than hardcoding model totals, ID lists, or per-model upstream HTTP body snapshots; only add minimal targeted unit tests for host mapping boundaries, capability edges, or real bug regressions.
   - Under Node 22.x, run only targeted checks directly affected by the change: `pnpm typecheck`, `pnpm lint`, specific test files (≤ 5, e.g. `pnpm test src/infrastructure/ai-sdk/architecture-gate.spec.ts`), and `pnpm build` when bundle behavior changes. Never run full `pnpm check`, unparameterized `pnpm test`, or add throwaway smoke scripts/panels during routine edits.
   - Leave Photoshop/UXP runtime verification and real API calls to the user by default.
