---
name: photoshop-ai-adapter
description: Adapt providers and models for the Photoshop UXP plugin in this repository. Use when Codex needs to add a new provider under `app/src/providers`, add or revise a model under `app/src/models`, wire provider API keys/settings/localization, audit capability flags, or fix payload, ratio, resolution, reference-image, polling, or cancellation behavior across the Edit and Generate tabs.
---

# Photoshop AI Adapter

Implement adapter work in this repository by following the real project wiring instead of inventing a new pattern.

The active codebase is the TypeScript/React rewrite under `app/src/` (Bolt UXP + Vite + React + TS). The legacy CommonJS plugin at the repo root (`index.js` + `modules/`) is kept only as a behavior reference during migration; do not add new work there.

## Start Here

Read only the references you need:

- Read `references/architecture.md` first for the end-to-end request flow, capability-driven UI behavior, and the files that participate in adapter work.
- Read `references/model-checklist.md` when adding or repairing a model on an existing provider.
- Read `references/provider-checklist.md` when introducing a brand-new provider.
- Read `references/examples.md` when you need the closest existing example for a specific integration style.

## Workflow

1. Classify the task before editing.
   - Existing provider + new model: follow `references/model-checklist.md`.
   - New provider + one or more models: follow `references/provider-checklist.md`, then the model checklist.
   - Bug fix on an existing model: inspect the nearest sibling model from the same provider before changing code.

2. Build context from the live code, not assumptions.
   - Inspect the target provider adapter in `app/src/providers/`.
   - Inspect the target model file and at least one sibling model from the same provider in `app/src/models/<provider>/`.
   - Inspect `app/src/core/use-cases/run-generation.ts` (shared Edit/Generate orchestration, including `collectModelOptions`) and the UI consumers `app/src/features/edit/EditPanel.tsx` / `app/src/features/generate/GeneratePanel.tsx` before changing capabilities.

3. Preserve the project contracts.
   - Use TypeScript (strict) + ESM, matching the existing file's style; do not reintroduce CommonJS.
   - Keep panel-facing option names in `camelCase`.
   - Convert to provider-specific API field names inside `createPayload()`.
   - Keep model modules implementing the shared `Model` interface (`app/src/core/types/index.ts`): identity fields, `capabilities`, `defaultParams`, optional `paramLimits` or provider-specific option lists, `createPayload()`, and `generate()`.
   - When adding a new provider-backed model version, prefer registering it as a new model and keeping the older model unless the user explicitly asks to replace it.

4. Treat Edit and Generate as separate products sharing one model file.
   - Edit mode receives `selectionImage` and may also receive `referenceImages`.
   - Generate mode never has `selectionImage`.
   - Do not expose Generate reference images unless the provider really supports them. If only Edit supports references, set `ref_images: true` and `ref_images_generate: false`.

5. Audit helper metadata and cancellation explicitly.
   - Any internal fields like `_imagesToUpload`, `_uploadTargetField`, or `_endpoint` must not leak into the outbound request body.
   - If the provider polls for results, thread `isCancelled` from panel -> model -> provider adapter and check it during long-running upload or poll loops.

6. Re-check all capability-driven UI paths after editing.
   - Capabilities affect both Edit and Generate tabs.
   - Some toggles share the same UI row but mean different API values. `quality`, `quality_ui`, and `resolution` are not interchangeable.
   - If you add a new provider, update settings, API key storage, provider links, and localization together.

7. Stop at code-level validation unless the user explicitly asks for runtime testing.
   - Prefer static inspection plus the project's own checks: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build` (run from `app/`).
   - Leave Photoshop/UXP runtime verification, real API generation, and manual UI walkthroughs to the user by default.

## Guardrails

- Prefer the nearest existing implementation style over cross-provider copy-paste.
- Default to preserving existing model entries when adding a new version on the same provider. Replace an old model only when the user explicitly requests that migration.
- Reuse `app/src/shared/utils/size.ts` and `app/src/shared/utils/index.ts` helpers when the API constraints fit them.
- Put ratio coercion decisions in the model file, not in feature/UI code.
- When provider docs restrict a field to one mode, reflect that in both capabilities and payload construction.
- Keep logs safe by using `truncateBase64ForLog()` in provider adapters.
- Do code-level self-checks, but do not proactively run end-to-end plugin testing unless the user asks.
- Do not add summary documents or extra README files for this skill.
