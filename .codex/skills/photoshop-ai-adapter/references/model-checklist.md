# Model Checklist

## 1. Pick The Nearest Existing Example

Choose the closest sibling before coding:

- Same provider, same API family: copy structure from that sibling.
- Same provider, different capability mix: compare two siblings and merge carefully.
- Different provider only as a last resort, and only for concepts like batching or cancellation.

Use `references/examples.md` to find a starting point.

## 2. Create The Model File

Place the file under `modules/models/<provider>/`.

Export this shape:

```js
module.exports = {
    id: "...",
    name: "...",
    provider: "...",
    providerId: "...", // if needed for storage lookup
    sortFamily: "...", // optional, for versioned model series
    sortVersion: "...", // optional, newer sorts first within a series
    capabilities: { ... },
    supportedRatios: [...],      // when relevant
    resolutionOptions: [...],    // when relevant
    defaultParams: { ... },
    paramLimits: { ... },        // only if UI needs ranges/defaults
    createPayload: (options) => { ... },
    generate: async (payload, apiKey, isCancelled) => { ... }
};
```

## 3. Decide Capabilities Deliberately

Do not blindly copy `capabilities`.

Ask these questions:

- Does Edit support references?
- Does Generate support references?
- Is ratio restricted to a published list?
- Is the shared 1K/2K/4K row actually `resolution`, `quality`, or `quality_ui`?
- Does the provider support batching? If yes, what is the real max and how is it encoded?
- Does the provider require Generate and Edit to use different endpoints or models?
- Does the provider use polling? If yes, thread cancellation support.

Important patterns:

- Edit-only references:
  - `ref_images: true`
  - `ref_images_generate: false`
- New provider model version on the same API family:
  - register a new model file and keep the old model available unless the user explicitly asks to replace it
- Shared reference support but different limits:
  - define both `maxRefImages` and `maxRefImagesGenerate`
- Forced ratio lists:
  - `forceRatioLimit: true`
  - `supportedRatios: [...]`
- Versioned model families:
  - set `sortFamily` to the shared family name
  - set `sortVersion` to the version string used for descending sort
- Keep version ordering explicit in metadata instead of depending on registration order.
- Generate-only symbolic ratio support:
  - keep ratio conversion in `createPayload()`

## 4. Build Payloads Correctly

`createPayload(options)` receives standard panel options in `camelCase`.

Core rules:

- Convert to provider field names inside `createPayload()`.
- Merge `selectionImage` before `referenceImages` in Edit mode when the provider expects the main image first.
- Never add mode-specific fields to the wrong mode.
- Avoid placeholder or helper fields unless the provider adapter will definitely strip them before sending.
- If the provider publishes a max image count, clamp locally before request submission.

Common mistakes to avoid:

- Sending Generate reference images to text-to-image endpoints that do not support them.
- Leaving `_imagesToUpload`, `_uploadTargetField`, or `_endpoint` in the outbound request body.
- Reusing Edit payload fields in Generate mode.
- Mapping the shared resolution row incorrectly.

## 5. Implement `generate()`

Keep `generate()` thin. It should delegate to the provider adapter and pass through `isCancelled` when the adapter can poll or upload for a long time.

Examples:

- Simple direct request:
  - `return await PpioApi.sendRequest(payload, apiKey, endpoint);`
- Provider polling:
  - `return await KieApi.sendRequest(payload, apiKey, isCancelled);`
- Provider-specific async family:
  - `return await GrsaiApi.sendCompletionsRequest(payload, apiKey, isCancelled);`

## 6. Register The Model

Update `modules/models/index.js`:

1. `require()` the new file.
2. Append it to `MODELS`.

Without this step, nothing else will see the model.

## 7. Audit Both Tabs

After editing a model, inspect:

- `modules/panel/init.js`
- `modules/panel/generate_tab.js`
- `modules/panel/ref_image_manager.js`

Confirm that the chosen capabilities produce the intended UI and limits in both tabs.

## 8. Static Review Checklist

- `providerId` matches the storage key.
- `supportedRatios` matches the API docs, not a guessed superset.
- Default values in `defaultParams` align with the visible UI controls.
- Any `paramLimits` defaults match the panel initialization code.
- Cancellation is threaded if the provider can run for a long time.
- Logs do not print full base64 payloads.
