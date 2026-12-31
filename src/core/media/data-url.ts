const DATA_URL_HEADER_MAX_LEN = 512;
// Allow a small leading-whitespace window before `data:` while keeping slice size tiny.
const DATA_URL_PEEK_LEN = DATA_URL_HEADER_MAX_LEN + 64;

export interface DataUrlHeader {
  /** Character offset of `data:` after any leading whitespace. */
  start: number;
  /** Lowercase normalized MIME type (empty string when omitted). */
  mimeType: string;
  /** Lowercase trimmed semicolon-separated parameters after MIME type. */
  params: string[];
  /** Whether `;base64` is present in the header parameters. */
  isBase64: boolean;
  /** Character offset of the comma separating header and payload, or `-1` if absent within header limit. */
  commaIndex: number;
}

/**
 * Inspect only the leading header slice of a string to determine whether it is a `data:` URL.
 * Never trims, runs regexes, or calls `new URL()` on multi-MB payloads.
 */
export function parseDataUrlHeader(url: string): DataUrlHeader | null {
  if (typeof url !== "string" || url.length < 5) return null;
  const peek = url.slice(0, DATA_URL_PEEK_LEN);
  const trimmedStart = peek.trimStart();
  if (trimmedStart.length < 5) return null;
  if (!/^data:/i.test(trimmedStart)) return null;

  const start = peek.length - trimmedStart.length;
  // Bound the header view to DATA_URL_HEADER_MAX_LEN + 1 chars starting at `data:`.
  const head =
    trimmedStart.length > DATA_URL_HEADER_MAX_LEN + 1
      ? trimmedStart.slice(0, DATA_URL_HEADER_MAX_LEN + 1)
      : trimmedStart;
  const commaRel = head.indexOf(",", 5);
  const meta = commaRel >= 0 ? head.slice(5, commaRel) : head.slice(5);
  const parts = meta.split(";").map((part) => part.trim().toLowerCase());
  const first = parts[0] ?? "";
  const isFirstParam =
    !first ||
    first === "base64" ||
    first === "utf8" ||
    first === "utf-8" ||
    first.startsWith("charset=");
  const mimeType = isFirstParam ? "" : first;
  const params = isFirstParam
    ? parts.filter(Boolean)
    : parts.slice(1).filter(Boolean);

  return {
    start,
    mimeType,
    params,
    isBase64: params.includes("base64"),
    commaIndex: commaRel >= 0 ? start + commaRel : -1,
  };
}

export function isDataUrl(url: string): boolean {
  return parseDataUrlHeader(url) !== null;
}

/**
 * Infer an image file extension from a URL without ever parsing a `data:` URL with `new URL()`.
 */
export function inferImageExtensionFromUrl(url: string): string {
  const dataHeader = parseDataUrlHeader(url);
  if (dataHeader) {
    if (dataHeader.mimeType === "image/svg+xml") return "svg";
    if (
      dataHeader.mimeType === "image/jpeg" ||
      dataHeader.mimeType === "image/jpg"
    ) {
      return "jpg";
    }
    if (dataHeader.mimeType === "image/webp") return "webp";
    return "png";
  }
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.toLowerCase();
    const filenameParam = (
      parsed.searchParams.get("filename") ?? ""
    ).toLowerCase();
    const formatParam = (
      parsed.searchParams.get("format") ?? ""
    ).toLowerCase();
    if (
      pathname.endsWith(".svg") ||
      filenameParam.endsWith(".svg") ||
      formatParam === "svg"
    ) {
      return "svg";
    }
    if (pathname.endsWith(".jpg") || pathname.endsWith(".jpeg")) return "jpg";
    if (pathname.endsWith(".webp")) return "webp";
  } catch {
    // Default to PNG so alpha channels stay intact.
  }
  return "png";
}
