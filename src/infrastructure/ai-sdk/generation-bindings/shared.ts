import type { GenPayload } from "../../../core/types";

export type SdkGenerationValue =
  | string
  | number
  | boolean
  | null
  | SdkGenerationValue[]
  | { [key: string]: SdkGenerationValue };
export type SdkGenerationParams = Record<string, SdkGenerationValue>;

export interface SdkGenerationBinding {
  legacyModelId: string;
  sdkModelId: string;
  toSdkParams(
    payload: GenPayload,
  ): SdkGenerationParams | Promise<SdkGenerationParams>;
}

export function requireObject(
  value: unknown,
  field: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`SDK generation payload is missing ${field}`);
  return value as Record<string, unknown>;
}

export function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`SDK generation payload is missing ${field}`);
  return value;
}

export function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean")
    throw new Error(`SDK generation payload is missing ${field}`);
  return value;
}

export function optionalString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

export function positiveInteger(value: unknown, fallback = 1): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : fallback;
}

export function boundedNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const number = Number(value);
  return Math.min(
    max,
    Math.max(min, Number.isFinite(number) ? number : fallback),
  );
}

export function uploadedFilePaths(payload: GenPayload): string[] {
  if (payload._imagesToUpload === undefined) return [];
  if (
    !Array.isArray(payload._imagesToUpload) ||
    payload._imagesToUpload.some(
      (source: unknown) => typeof source !== "string" || !source.trim(),
    )
  ) {
    throw new Error("SDK generation payload has invalid _imagesToUpload media");
  }
  return [...payload._imagesToUpload];
}

export function stringArray(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || !item.trim())
  ) {
    throw new Error(`SDK generation payload has invalid ${field} media`);
  }
  return [...value];
}

export function inputFor(payload: GenPayload): Record<string, unknown> {
  return requireObject(payload.input, "input");
}

export function promptFor(input: Record<string, unknown>): string {
  return requireString(input.prompt, "input.prompt");
}
