import { AiRuntimeError } from "@henjicc/ai-sdk/runtime";

import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import { t } from "../../i18n";
import {
  getApiKey,
  getProviderConfig,
  isProviderEnabled,
} from "../storage";
import { PHOTOSHOP_SDK_PACKS } from "./application-profile";
import { getSdkGenerationBinding } from "./generation-registry";
import type { GenerationCredentialReader } from "./runtime";

const SDK_MODEL_PROVIDERS = new Map<string, string>(
  PHOTOSHOP_SDK_PACKS.flatMap((pack) =>
    pack.models.map((model) => [model.meta.id, model.meta.provider.toLowerCase()] as const),
  ),
);

// Standard FIPS 180-4 SHA-256 constants (pure JS so UXP works without WebCrypto/TextEncoder).
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function utf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        bytes.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
        i += 1;
        continue;
      }
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return bytes;
}

function sha256Hex(input: string): string {
  const bytes = utf8Bytes(input);
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((highBits >>> shift) & 0xff);
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((lowBits >>> shift) & 0xff);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Array<number>(64);

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const idx = offset + i * 4;
      w[i] =
        ((bytes[idx] << 24) |
          (bytes[idx + 1] << 16) |
          (bytes[idx + 2] << 8) |
          bytes[idx + 3]) >>>
        0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * One-way non-reversible account fingerprint for verifying that resuming an
 * accepted task still uses the exact same provider + credential.
 */
export function computeCredentialFingerprint(
  providerId: string,
  apiKey: string,
): string {
  const normalizedProvider = providerId.trim().toLowerCase();
  const normalizedKey = apiKey.trim();
  return `sha256:${sha256Hex(`ps-ai-cred-v1:${normalizedProvider}:${normalizedKey}`).slice(0, 32)}`;
}

export function resolveProviderIdForSdkModel(
  sdkModelId: string,
): string | undefined {
  return SDK_MODEL_PROVIDERS.get(sdkModelId);
}

export function resolveProviderIdForLegacyModel(
  legacyModelId: string,
): string | undefined {
  const binding = getSdkGenerationBinding(legacyModelId);
  return binding ? resolveProviderIdForSdkModel(binding.sdkModelId) : undefined;
}

export interface ProviderSubmissionCheckOptions {
  providerLabel?: string;
  missingKeyMessage?: string;
  isEnabled?: (providerId: string) => boolean;
  readCredential?: GenerationCredentialReader;
}

export function assertProviderEnabledForSubmission(
  providerId: string,
  options: Pick<
    ProviderSubmissionCheckOptions,
    "providerLabel" | "isEnabled"
  > = {},
): void {
  const normalized = providerId.trim().toLowerCase();
  const checkEnabled = options.isEnabled ?? isProviderEnabled;
  if (!checkEnabled(normalized)) {
    const label =
      options.providerLabel ??
      getProviderConfig(normalized)?.name ??
      providerId;
    throw new AiRuntimeError(
      "provider_disabled",
      `${t("error_provider_disabled")} (${label})`,
    );
  }
}

export async function assertProviderReadyForSubmission(
  providerId: string,
  options: ProviderSubmissionCheckOptions = {},
): Promise<string> {
  const normalized = providerId.trim().toLowerCase();
  assertProviderEnabledForSubmission(normalized, options);
  const readCredential = options.readCredential ?? getApiKey;
  const key = (await readCredential(normalized))?.trim();
  if (!key) {
    throw new AiRuntimeError(
      "api_key_missing",
      options.missingKeyMessage ?? t("error_no_api_key"),
    );
  }
  return key;
}

export interface ProviderResumeCheckOptions {
  providerId: string;
  checkpoint: GenerationCheckpoint;
  manual: boolean;
  isEnabled?: (providerId: string) => boolean;
  readCredential?: GenerationCredentialReader;
  requireFingerprint?: boolean;
}

/**
 * Implements Record 004:
 * - Disabled providers block automatic polling/resume, but allow manual user-triggered polling.
 * - Missing credential or unverified/changed account fails safely without sending requests.
 */
export async function assertProviderCanResume(
  options: ProviderResumeCheckOptions,
): Promise<void> {
  const normalized = options.providerId.trim().toLowerCase();
  if (
    options.checkpoint.providerId &&
    options.checkpoint.providerId.trim().toLowerCase() !== normalized
  ) {
    throw new AiRuntimeError(
      "credential_mismatch",
      t("error_resume_account_mismatch"),
    );
  }

  const checkEnabled = options.isEnabled ?? isProviderEnabled;
  if (!options.manual && !checkEnabled(normalized)) {
    const label = getProviderConfig(normalized)?.name ?? normalized;
    throw new AiRuntimeError(
      "provider_disabled",
      `${t("error_provider_disabled")} (${label})`,
    );
  }

  if (options.readCredential) {
    const currentKey = (await options.readCredential(normalized))?.trim();
    if (!currentKey) {
      throw new AiRuntimeError("api_key_missing", t("error_no_api_key"));
    }
    const expectedFingerprint = options.checkpoint.credentialFingerprint;
    if (options.requireFingerprint !== false) {
      const actualFingerprint = computeCredentialFingerprint(
        normalized,
        currentKey,
      );
      if (!expectedFingerprint || expectedFingerprint !== actualFingerprint) {
        throw new AiRuntimeError(
          "credential_mismatch",
          t("error_resume_account_mismatch"),
        );
      }
    }
  }
}
