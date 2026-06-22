// Image-erase domain types. Erase is an independent capability (image + mask +
// prompt -> single async result) kept separate from the generation `Model`
// system on purpose; its inputs/outputs do not match `GenerateOptions`.

import type { CancelCheck, GenPayload } from "./index";

export type EraseOutputFormat = "jpeg" | "png" | "webp";

/** Inputs collected from the panel before building a provider payload. */
export interface EraseSubmitInput {
  /** Base64 data URL of the outward-expanded crop region (the source image). */
  image: string;
  /** Base64 data URL, same dimensions as `image`; white = erase, black = keep. */
  mask: string;
  prompt?: string;
  outputFormat?: EraseOutputFormat;
  /** Values for this model's `options` (see `EraseModel.options`), keyed by option id. */
  options?: Record<string, string>;
}

export interface EraseModelOptionChoice {
  value: string;
  labelKey: string;
}

/**
 * A model-specific extra control shown in the idle erase panel once this
 * model is selected (e.g. Finegrain Eraser's quality "mode") — chosen before
 * entering drawing/adjust mode, carried through to `createPayload` via
 * `EraseSubmitInput.options`. Most erase models need none of these.
 */
export interface EraseModelOption {
  id: string;
  labelKey: string;
  type: "select";
  choices: EraseModelOptionChoice[];
  default: string;
}

/** A registered image-erase model. */
export interface EraseModel {
  id: string;
  name: string;
  /** Provider display name; also drives API-key lookup via `providerId || provider`. */
  provider: string;
  providerId?: string;
  outputFormats?: EraseOutputFormat[];
  defaultOutputFormat?: EraseOutputFormat;
  options?: EraseModelOption[];

  createPayload: (input: EraseSubmitInput) => GenPayload;
  submit: (
    payload: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
  ) => Promise<string[]>;
}
