---
name: photoshop-ai-adapter
description: Adapt providers and models for the Photoshop UXP plugin in this repository. Use when Codex needs to add a new provider under `modules/api`, add or revise a model under `modules/models`, wire provider API keys/settings/localization, audit capability flags, or fix payload, ratio, resolution, reference-image, polling, or cancellation behavior across the Edit and Generate tabs.
---

# Photoshop AI Adapter

Implement adapter work in this repository by following the real project wiring instead of inventing a new pattern.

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
   - Inspect the target provider adapter in `modules/api/`.
   - Inspect the target model file and at least one sibling model from the same provider.
   - Inspect `modules/panel/generate.js`, `modules/panel/generate_tab.js`, and the UI update logic before changing capabilities.

3. Preserve the project contracts.
   - Use CommonJS only.
   - Keep panel-facing option names in `camelCase`.
   - Convert to provider-specific API field names inside `createPayload()`.
   - Keep model modules exporting the standard structure: identity fields, `capabilities`, `defaultParams`, optional `paramLimits` or provider-specific option lists, `createPayload()`, and `generate()`.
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
   - Prefer static inspection, targeted script checks, payload verification, and consistency review.
   - Leave Photoshop/UXP runtime verification, real API generation, and manual UI walkthroughs to the user by default.

## Guardrails

- Prefer the nearest existing implementation style over cross-provider copy-paste.
- Default to preserving existing model entries when adding a new version on the same provider. Replace an old model only when the user explicitly requests that migration.
- Reuse `modules/panel/size_utils.js` and `modules/utils.js` helpers when the API constraints fit them.
- Put ratio coercion decisions in the model file, not in panel code.
- When provider docs restrict a field to one mode, reflect that in both capabilities and payload construction.
- Keep logs safe by using `truncateBase64ForLog()` in provider adapters.
- Do code-level self-checks, but do not proactively run end-to-end plugin testing unless the user asks.
- Do not add summary documents or extra README files for this skill.
