# Example Map

Use the closest example rather than mixing unrelated styles. All paths below are relative to `app/src/` unless noted otherwise.

## Provider Transport Patterns

- Direct POST, direct image URLs in response
  - `providers/ppio.ts`
- Submit task and poll with pre-uploaded image URLs
  - `providers/kie.ts`
- Submit task and poll with explicit cancellation support
  - `providers/grsai.ts`
- Async task mode via headers
  - `providers/modelscope.ts`

## Model Payload Patterns

### Existing provider + separate edit/generate endpoint

- `models/ppio/nano_banana_2.ts`
  - Uses `_endpoint` internally.
  - Splits generate and edit endpoints.
  - Explicitly disables Generate references with `ref_images_generate: false`.

### KIE provider + uploaded image URLs

- `models/kie/nano_banana_pro.ts`
  - Uses `payload._imagesToUpload`.
  - Expects the adapter to fill `input.image_input`.

- `models/kie/seedream_4_0.ts`
  - Maps aspect ratios to symbolic size enums.
  - Supports quantity.
  - Uses `image_urls`.

- `models/kie/gpt_image_1_5.ts`
  - Good example of `quality_ui`.
  - Explicitly disables Generate references.

### ModelScope advanced parameter model

- `models/modelscope/z_image_turbo.ts`
  - Good example of `paramLimits`.
  - Shows `negative_prompt`, `steps`, `guidance`, and `max_size_input`.

### Grsai polling with provider-specific selectors

- `models/grsai/gpt_image_15.ts`
  - Threads `isCancelled`.
  - Uses provider-specific selector state from the Edit/Generate panels.

## Tool Pattern (non-generation utility)

- `tools/quick-save.ts` + `photoshop/commands/save.ts`
  - Generic `Tool` interface (`core/types/tool.ts`) consumed generically by `features/tools/ToolsPanel.tsx`.
  - Good example for adding a new tool without UI changes: define `parameters` (checkbox/slider/select/textfield/number/save_target_list) and `execute()`, then register in `tools/index.ts`.

## Common Pitfall Checklist

- If docs allow references only for Edit, do not rely on `ref_images` alone. Set `ref_images_generate: false`.
- If a helper field exists only for the adapter, make sure the adapter always deletes it before network submission.
- If a model polls, support cancellation all the way through the provider adapter.
- If the shared resolution row is enabled, verify whether the panel is really sending `resolution`, `quality`, or `quality_ui` semantics for that model.
