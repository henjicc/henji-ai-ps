export type SiteLocale = "zh" | "en";

const LOCALE_STORAGE_KEY = "henjiPsSiteLocale";

/**
 * Priority: URL ?lang= > persisted user choice > browser language (default zh on SSR).
 */
export function resolveInitialLocale(): SiteLocale {
  if (typeof window === "undefined") return "zh";
  try {
    const params = new URLSearchParams(window.location.search);
    const param = params.get("lang")?.toLowerCase();
    if (param === "en" || param === "zh") return param;
  } catch {
    // Ignore malformed query string.
  }
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === "en" || saved === "zh") return saved;
  } catch {
    // Ignore storage access errors.
  }
  const nav = (typeof navigator !== "undefined" ? navigator.language : "zh").toLowerCase();
  return nav.startsWith("zh") ? "zh" : "en";
}

export function persistLocale(next: SiteLocale): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
  } catch {
    // Ignore storage quota errors.
  }
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has("lang")) {
      url.searchParams.delete("lang");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
  } catch {
    // Ignore history errors.
  }
}
