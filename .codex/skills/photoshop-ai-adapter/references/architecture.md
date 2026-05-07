# Adapter Architecture

## File Map

- `modules/models/index.js`
  - Registers every model. A new model is invisible until it is imported and appended here.
- `modules/model_manager.js`
  - Central model registry used by both panels and the model manager UI.
  - Default model lookup, visibility filtering, and supported parameter discovery all flow through this file.
  - Model list ordering is also centralized here. Do not rely on `modules/models/index.js` registration order alone.
- `modules/param_schema.js`
  - Defines panel-standard options and a few model-specific parameters.
- `modules/panel/generate.js`
  - Edit Tab flow: selection bounds -> ratio adjustment -> selection screenshot -> payload -> request -> place result back into selection.
- `modules/panel/generate_tab.js`
  - Generate Tab flow: bounds or ratio selection -> payload -> request -> place result.
  - Has Generate-only reference image behavior controlled by `ref_images_generate`.
- `modules/panel/init.js`
  - Edit Tab event binding and Edit-side capability UI updates.
  - Also contains provider API key save handlers.
- `modules/panel/settings.js`
  - Settings view, provider portal links, API key loading.
- `modules/panel/html.js`
  - Base markup for both tabs and settings UI.
  - New provider-specific settings rows must exist here before JS can wire them.
- `modules/storage.js`
  - Provider registry and API key persistence.
- `modules/localization.js`
  - All user-facing provider labels and UI strings.
- `modules/api/*.js`
  - Provider adapters. This is where upload, submit, parse, poll, and cancellation logic belong.

## Request Flow

### Edit Tab

1. `modules/panel/generate.js` reads the current model from `ModelManager`.
2. Selection bounds are read from Photoshop.
3. Width and height are normalized and optionally coerced to a supported ratio.
4. The selection screenshot becomes `selectionImage`.
5. User-uploaded references become `referenceImages`.
6. Standard options plus capability-specific options are passed into `model.createPayload()`.
7. `model.generate(payload, apiKey, isCancelled)` dispatches to the provider adapter.
8. First result is placed back into the selection.

### Generate Tab

1. `modules/panel/generate_tab.js` uses current selection bounds or explicit ratio selection.
2. No `selectionImage` exists here.
3. Generate-specific reference image UI is shown only if `ref_images_generate !== false` or `ref_images` is true as a fallback.
4. Payload construction and generation follow the same model interface as Edit Tab.

## Validation Boundary

- Default to code-level validation only.
- Good validation in this repository includes:
  - payload shape inspection
  - capability/UI wiring review
  - sorting and registration review
  - adapter helper-field cleanup review
  - small local scripts that do not depend on Photoshop runtime
- Leave these to the user unless explicitly requested:
  - Photoshop runtime behavior
  - UXP panel interaction testing
  - real provider API calls
  - manual end-to-end generation checks

## Capability Flags And Their Effects

Use the real UI behavior, not just the names:

- `auto_size`
  - Enables the 2K/4K auto-scaling controls in panel advanced sections.
- `multi_image`
  - Enables quantity slider behavior. The model decides how quantity maps to the provider API.
- `ref_images`
  - Enables Edit Tab reference images.
- `ref_images_generate`
  - Overrides Generate Tab reference-image support. Set this explicitly when Generate differs from Edit.
- `maxRefImages`
  - Edit-side limit, usually excluding the selection image.
- `maxRefImagesGenerate`
  - Generate-side limit.
- `resolution`
  - Reuses the shared 1K/2K/4K button row and passes `resolution` as model-specific input.
- `quality`
  - Reuses the same button row, but panel code maps 2K -> `basic` and 4K -> `high`.
- `quality_ui`
  - Also uses the shared row, but the visible labels switch to Medium/High.
- `forceRatioLimit`
  - Forces panel ratio coercion even if the user disabled generic ratio adjustment.
- `useModelRatios`
  - Makes panel ratio snapping prefer `model.supportedRatios` instead of user presets.
- `negative_prompt`, `steps`, `guidance`, `max_size_input`
  - Toggle ModelScope-style advanced controls.
- `google_search`
  - Shows the Nano Banana 2 provider-specific toggle.
- `grsai_model_selector`, `grsai_resolution`, `grsai_gpt_version`
  - Show Grsai-specific controls.

## Model Ordering

- All model pickers and the model manager list should follow `ModelManager` ordering.
- Provider groups keep their existing relative order.
- Within the same provider, versioned models from the same series should expose:
  - `sortFamily`
  - `sortVersion`
- `sortVersion` is compared from new to old, so newer models appear first in dropdowns and default pickers.
- Use this for model families like `Seedream 5.0 Lite`, `Seedream 4.5`, `Seedream 4.0`.

## Size And Ratio Utilities

- `modules/panel/size_utils.js`
  - `findClosestRatio(width, height, customRatios)`
  - `expandToRatio(width, height, targetRatio)`
  - `calculateAutoSizeDimensions(width, height, mode)`
  - `clampToMaxPixels(width, height, maxPixels)`
- `modules/utils.js`
  - `adaptSizeForApi(width, height)` applies global pixel and aspect safety bounds and snaps to multiples of 8.

Choose the helper based on the provider contract:

- Use `adaptSizeForApi()` when the provider mainly needs valid dimensions and multiples of 8.
- Use provider-local ratio mapping when the API accepts symbolic sizes like `1:1`, `16:9`, `square_hd`, or `landscape_16_9`.
- Use `clampToMaxPixels()` when the provider publishes a hard pixel ceiling.

## Provider Adapter Patterns

- `modules/api/ppio.js`
  - Direct POST with response parsing and an async variant for task polling.
- `modules/api/kie.js`
  - Upload base64 to URLs first, submit a task, then poll `recordInfo`.
- `modules/api/modelscope.js`
  - Async submission with task polling and no extra upload stage.
- `modules/api/grsai.js`
  - Submit task, poll result, and already supports `isCancelled`.

Internal helper fields are allowed only inside the plugin boundary. Strip them before the final HTTP request.
