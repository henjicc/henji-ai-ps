# Adapter Architecture

All paths below are relative to `src/` unless noted otherwise. The legacy `modules/` CommonJS plugin at the repo root is the pre-migration reference only.

## File Map

- `models/index.ts`
  - Registers every model. A new model is invisible until it is imported and appended here.
- `core/models/model-manager.ts`
  - Central model registry (`ModelManager` singleton) used by both panels and the model manager UI.
  - Default model lookup (`getDefaultModelForTab`), visibility filtering (`getVisibleModels`/`isModelHidden`/`toggleModelVisibility`), and supported parameter discovery (`getSupportedParams`/`filterParams`) all flow through this file.
  - Model list ordering is also centralized here (`sortModels`, `sortFamily`/`sortVersion`). Do not rely on `models/index.ts` registration order alone.
- `core/models/param-schema.ts`
  - Defines panel-standard options (`STANDARD_PARAMS`) and model-specific parameters (`MODEL_SPECIFIC_PARAMS`).
- `core/models/model-ui-controls.ts`
  - Initializes, normalizes, filters, and updates data-driven model-specific controls shared by Edit and Generate.
- `core/use-cases/run-generation.ts`
  - Shared Edit/Generate orchestration: selection bounds -> ratio adjustment/snap -> selection screenshot (Edit only) -> capability-to-option mapping (`collectModelOptions`) -> payload -> request. Parameterized by `isEditMode`/`snapRatio` so Edit and Generate branch only where their behavior actually differs (e.g. Edit gates `useModelRatios` behind the capability flag; Generate always prefers the model's own `supportedRatios` when present).
  - `features/edit/use-cases/run-edit-generation.ts` and `features/generate/use-cases/run-generate-generation.ts` are thin mode-specific wrappers around it.
- `features/edit/EditPanel.tsx` + `features/edit/AdvancedControls.tsx`
  - Edit Tab UI and capability-driven advanced controls (auto_size, resolution/quality/quality_select, negative_prompt/steps/guidance, provider-specific toggles).
- `features/edit/ReferenceImages.tsx`
  - Edit Tab reference-image upload/import/thumbnail UI.
- `features/generate/GeneratePanel.tsx`
  - Generate Tab UI: model list filtered to `generate !== false`, ratio-button row (follow-selection + model `supportedRatios`/global presets), Generate-only reference image behavior controlled by `ref_images_generate`.
- `features/settings/SettingsView.tsx`
  - Settings view: provider API key fields (secureStorage), provider portal links, language switch, ratio presets, layer color.
- `globals.d.ts`
  - JSX intrinsic declarations for the native UXP `sp-*` Spectrum widgets. New provider-specific settings rows are plain JSX in `SettingsView.tsx`, no separate markup file is needed.
- `infrastructure/storage/index.ts`
  - Provider registry (`getProviders`) and API key persistence (`saveApiKey`/`getApiKey` via `uxp.storage.secureStorage`), plus other persisted preferences.
- `i18n/index.ts`
  - All user-facing provider labels and UI strings, accessed via `t(key, params?)`.
- `providers/*.ts`
  - Provider adapters. This is where upload, submit, parse, poll, and cancellation logic belong.

## Request Flow

### Edit Tab

1. `features/edit/EditPanel.tsx` reads the current model from `ModelManager`.
2. `run-edit-generation.ts` (-> shared `run-generation.ts`) reads selection bounds from Photoshop via `photoshop/queries/selection.ts`.
3. Width and height are normalized and optionally coerced to a supported ratio.
4. The selection screenshot becomes `selectionImage`.
5. User-uploaded references become `referenceImages`.
6. Standard options plus capability-specific options (`collectModelOptions`) are passed into `model.createPayload()`.
7. `model.generate(payload, apiKey, isCancelled)` dispatches to the provider adapter.
8. Result is placed back into the selection (or document) via the task-center placement flow (`features/task-center/place-result.ts`).

### Generate Tab

1. `features/generate/GeneratePanel.tsx` uses current selection bounds (follow-selection) or an explicit ratio button (`photoshop/commands/selection.ts#createRatioSelection`).
2. No `selectionImage` exists here.
3. Generate-specific reference image UI is shown only if `ref_images_generate !== false` or `ref_images` is true as a fallback.
4. Payload construction and generation follow the same model interface as Edit Tab, via the shared `run-generation.ts`.

## Validation Boundary

- Default to code-level validation only, run from the repo root:
  - `pnpm typecheck` (TypeScript strict)
  - `pnpm lint` (ESLint)
  - `pnpm test` (Vitest — payload/model-manager/utils unit tests)
  - `pnpm build`
- Good validation in this repository includes:
  - payload shape inspection
  - capability/UI wiring review
  - sorting and registration review
  - adapter helper-field cleanup review
  - small Vitest cases for pure functions (payload construction, ratio/size math, `ModelManager` sorting/filtering)
- Leave these to the user unless explicitly requested:
  - Photoshop runtime behavior
  - UXP panel interaction testing
  - real provider API calls
  - manual end-to-end generation checks

## Capability Flags And Their Effects

Use the real UI behavior, not just the names:

- `auto_size`
  - Enables the 2K/4K auto-scaling controls in `AdvancedControls.tsx`.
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
  - Reuses the shared resolution button row and passes `resolution` as
    model-specific input.
  - Resolution directly controls output size. Whenever the effective channel
    supports it, keep it visible in the primary form; never collapse it into
    the advanced/more-options section.
- `quality`
  - Reuses the same button row, but option-collection code maps 2K -> `basic` and 4K -> `high`.
- `quality_ui`
  - Also uses the shared row, but the visible labels switch to Medium/High.
- `forceRatioLimit`
  - Forces ratio coercion even if the user disabled generic ratio adjustment.
- `useModelRatios`
  - Edit Tab only: makes ratio snapping prefer `model.supportedRatios` instead of user presets. Generate Tab always prefers `model.supportedRatios` when present, regardless of this flag (see `run-generation.ts`).
- `negative_prompt`, `steps`, `guidance`, `max_size_input`
  - Toggle ModelScope-style advanced controls.
- `google_search`
  - Shows the Nano Banana 2 provider-specific toggle.
- `channels` / `defaultChannel` are model-level route metadata rather than
  capabilities. They render the shared channel control; each channel may
  override capabilities, defaults, ratios, resolution options, and quality
  options without introducing provider-specific UI fields.
- `uiControls` is model-level presentation metadata for provider/model-specific
  parameters. Declare control type, primary/advanced placement, defaults,
  limits, and visibility there; keep React free of model-ID branches.

## Model Ordering

- All model pickers and the model manager list should follow `ModelManager` ordering.
- Provider groups keep their existing relative order.
- Within the same provider, versioned models from the same series should expose:
  - `sortFamily`
  - `sortVersion`
- `sortVersion` is compared from new to old, so newer models appear first in dropdowns and default pickers.
- Use this for model families like `Seedream 5.0 Lite`, `Seedream 4.5`, `Seedream 4.0`.

## Size And Ratio Utilities

- `shared/utils/size.ts`
  - `findClosestRatio(width, height, customRatios)`
  - `expandToRatio(width, height, targetRatio)`
  - `calculateAutoSizeDimensions(width, height, mode)`
  - `clampToMaxPixels(width, height, maxPixels)`
- `shared/utils/index.ts`
  - `adaptSizeForApi(width, height)` applies global pixel and aspect safety bounds and snaps to multiples of 8.

Choose the helper based on the provider contract:

- Use `adaptSizeForApi()` when the provider mainly needs valid dimensions and multiples of 8.
- Use provider-local ratio mapping when the API accepts symbolic sizes like `1:1`, `16:9`, `square_hd`, or `landscape_16_9`.
- Use `clampToMaxPixels()` when the provider publishes a hard pixel ceiling.

## Provider Adapter Patterns

- `providers/ppio.ts`
  - Direct POST with response parsing and an async variant for task polling.
- `providers/kie.ts`
  - Upload base64 to URLs first, submit a task, then poll `recordInfo`.
- `providers/modelscope.ts`
  - Async submission with task polling and no extra upload stage.
- `providers/grsai.ts`
  - Submit task, poll result, and already supports `isCancelled`.

Internal helper fields are allowed only inside the plugin boundary. Strip them before the final HTTP request.

## Tools (non-generation utilities)

- `core/types/tool.ts` defines the generic `Tool` interface (param schema + `execute()`), separate from generation `Model`s.
- `tools/index.ts` is the `ToolManager` singleton registry; `tools/quick-save.ts` is the only current tool, backed by `photoshop/commands/save.ts`.
- `features/tools/ToolsPanel.tsx` renders any registered tool generically from its `parameters` schema — new tools normally need no UI changes, only a new file under `tools/` registered in `tools/index.ts`.
