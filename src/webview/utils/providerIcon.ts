import { getProviderIconSvg, type BrandIconTheme } from "@henjicc/ai-sdk/icons";
import type { PsThemeName } from "../../webview-bridge/protocol";

export function resolveBrandIconTheme(
  psTheme: PsThemeName | undefined,
): BrandIconTheme {
  return psTheme === "light" || psTheme === "medium" ? "light" : "dark";
}

export function renderProviderIconSvg(
  providerId: string,
  options: {
    psTheme?: PsThemeName;
    size?: number;
    idPrefix: string;
  },
): string | null {
  if (!providerId) return null;
  return getProviderIconSvg(providerId, {
    variant: "color",
    theme: resolveBrandIconTheme(options.psTheme),
    size: options.size ?? 14,
    idPrefix: options.idPrefix,
  });
}
