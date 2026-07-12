# Provider Checklist

Use this when the provider itself is new, not just a model. All paths below are relative to `src/` unless noted otherwise.

## 1. Add The Provider Adapter

Create `providers/<provider>.ts`.

Put provider-specific behavior here:

- request headers
- upload flow
- synchronous vs asynchronous submit
- task polling
- response parsing
- cancellation checks for long-running tasks
- safe payload logging with `truncateBase64ForLog()`

Keep model files focused on payload construction, not transport details.

## 2. Register Provider Metadata

Update `infrastructure/storage/index.ts`:

- add the provider to `PROVIDERS` (`getProviders()`)
- use a stable lowercase key
- ensure the endpoint matches the provider base URL

This key usually becomes `providerId`.

## 3. Wire Settings UI

Update these together:

- `features/settings/SettingsView.tsx`
  - provider label, link button (`shell.openExternal`), API key field (loads/saves via `infrastructure/storage`'s `getApiKey`/`saveApiKey`)
- `i18n/index.ts`
  - provider labels and any provider-specific UI strings

If one of these is missing, the provider will feel half-integrated.

## 4. Add At Least One Model

Create one or more model files under `models/<provider>/` and register them in `models/index.ts`.

If the provider exposes multiple APIs with different behavior, prefer separate model files instead of condition-heavy branching in one giant file.

## 5. Match Existing Panel Contracts

The Edit/Generate panels and `core/use-cases/run-generation.ts` already know how to collect these kinds of options:

- prompt
- width and height
- selectionImage
- referenceImages
- isEditMode
- quantity and quantityPrefix
- watermark
- optimizePrompt
- negativePrompt
- steps
- guidance
- maxSize
- resolution
- googleSearch
- Grsai-specific selector values

If the new provider needs truly new UI controls, add them end-to-end:

1. JSX in `features/edit/AdvancedControls.tsx` and/or `features/generate/GeneratePanel.tsx`
2. capability-driven show or hide logic in both tabs
3. event/state wiring in the relevant component
4. collection into `collectModelOptions` (`core/use-cases/run-generation.ts`)
5. `defaultParams` or `paramLimits` on the model
6. localization strings (`i18n/index.ts`)

## 6. Review Hidden Cross-File Dependencies

Do not stop at "API call works".

Check:

- settings page (`SettingsView.tsx`)
- default model selection (`ModelManager.getDefaultModelForTab`)
- hidden model manager (`src/app/ModelManagerPanel.tsx`)
- reference image limits
- Generate vs Edit availability
- ratio coercion behavior
- result parsing shape
- cancellation

## 7. Prefer Existing Patterns

- Upload then poll: imitate `providers/kie.ts`
- Submit and poll with cancellation: imitate `providers/grsai.ts`
- Async task endpoint with custom headers: imitate `providers/modelscope.ts`
- Simple direct POST or split endpoints: imitate `providers/ppio.ts`
