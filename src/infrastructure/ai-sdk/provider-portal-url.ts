import { findProviderMetadata } from "@henjicc/ai-sdk/providers";

/**
 * Resolve a provider's user-facing portal/API-key link from `@henjicc/ai-sdk`
 * metadata, preferring referral `websiteUrl` when configured.
 */
export function resolveProviderPortalUrl(
  providerId: string,
  fallback = "",
): string {
  const meta = findProviderMetadata(providerId);
  if (!meta) return fallback;
  return meta.websiteUrlKind === "referral" && meta.websiteUrl
    ? meta.websiteUrl
    : meta.apiKeyUrl || meta.websiteUrl || fallback;
}
