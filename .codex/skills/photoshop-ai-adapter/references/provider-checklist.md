# Provider Checklist

Use this when the provider itself is new, not just a model.

## 1. Add The Provider Adapter

Create `modules/api/<provider>.js`.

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

Update `modules/storage.js`:

- add the provider to `PROVIDERS`
- use a stable lowercase key
- ensure the endpoint matches the provider base URL

This key usually becomes `providerId`.

## 3. Wire Settings UI

Update these files together:

- `modules/panel/html.js`
  - provider label, link button, API key field
- `modules/panel/init.js`
  - save handler for the provider API key
- `modules/panel/settings.js`
  - load saved key
  - open provider portal link
- `modules/localization.js`
  - provider labels and any provider-specific UI strings

If one of these is missing, the provider will feel half-integrated.

## 4. Add At Least One Model

Create one or more model files under `modules/models/<provider>/` and register them in `modules/models/index.js`.

If the provider exposes multiple APIs with different behavior, prefer separate model files instead of condition-heavy branching in one giant file.

## 5. Match Existing Panel Contracts

The panels already know how to collect these kinds of options:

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

1. `modules/panel/html.js`
2. capability-driven show or hide logic in both tabs
3. event binding if needed
4. collection into `modelSpecificOptions`
5. `defaultParams` or `paramLimits`
6. localization strings

## 6. Review Hidden Cross-File Dependencies

Do not stop at “API call works”.

Check:

- settings page
- default model selection
- hidden model manager
- reference image limits
- Generate vs Edit availability
- ratio coercion behavior
- result parsing shape
- cancellation

## 7. Prefer Existing Patterns

- Upload then poll: imitate `modules/api/kie.js`
- Submit and poll with cancellation: imitate `modules/api/grsai.js`
- Async task endpoint with custom headers: imitate `modules/api/modelscope.js`
- Simple direct POST or split endpoints: imitate `modules/api/ppio.js`
