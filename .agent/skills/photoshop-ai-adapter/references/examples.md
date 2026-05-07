# Example Map

Use the closest example rather than mixing unrelated styles.

## Provider Transport Patterns

- Direct POST, direct image URLs in response
  - `modules/api/ppio.js`
- Submit task and poll with pre-uploaded image URLs
  - `modules/api/kie.js`
- Submit task and poll with explicit cancellation support
  - `modules/api/grsai.js`
- Async task mode via headers
  - `modules/api/modelscope.js`

## Model Payload Patterns

### Existing provider + separate edit/generate endpoint

- `modules/models/ppio/nano_banana_2.js`
  - Uses `_endpoint` internally.
  - Splits generate and edit endpoints.
  - Explicitly disables Generate references with `ref_images_generate: false`.

### KIE provider + uploaded image URLs

- `modules/models/kie/nano_banana_pro.js`
  - Uses `payload._imagesToUpload`.
  - Expects the adapter to fill `input.image_input`.

- `modules/models/kie/seedream_4_0.js`
  - Maps aspect ratios to symbolic size enums.
  - Supports quantity.
  - Uses `image_urls`.

- `modules/models/kie/gpt_image_1_5.js`
  - Good example of `quality_ui`.
  - Explicitly disables Generate references.

### ModelScope advanced parameter model

- `modules/models/modelscope/z_image_turbo.js`
  - Good example of `paramLimits`.
  - Shows `negative_prompt`, `steps`, `guidance`, and `max_size_input`.

### Grsai polling with provider-specific selectors

- `modules/models/grsai/gpt_image_15.js`
  - Threads `isCancelled`.
  - Uses provider-specific selector state from the panel.

## Common Pitfall Checklist

- If docs allow references only for Edit, do not rely on `ref_images` alone. Set `ref_images_generate: false`.
- If a helper field exists only for the adapter, make sure the adapter always deletes it before network submission.
- If a model polls, support cancellation all the way through the provider adapter.
- If the shared resolution row is enabled, verify whether the panel is really sending `resolution`, `quality`, or `quality_ui` semantics for that model.
