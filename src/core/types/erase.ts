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

  createPayload: (input: EraseSubmitInput) => GenPayload;
  submit: (
    payload: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
  ) => Promise<string[]>;
}
