/**
 * Pure TypeScript, zero-DOM strict SVG extractor, parser, sanitizer, and
 * dimension normalizer. Runs identically in Adobe UXP, WebView, and Vitest.
 */

import { parseDataUrlHeader } from "./data-url";

export const MAX_SVG_BYTES = 16 * 1024 * 1024;
export const MAX_SVG_ELEMENTS = 100_000;
export const MAX_SVG_DEPTH = 128;
export const MAX_SVG_DIMENSION = 16_384;
const DEFAULT_SVG_WIDTH = 1024;
const DEFAULT_SVG_HEIGHT = 1024;
const SVG_SNIFF_WINDOW_BYTES = 64 * 1024;

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const XML_NS = "http://www.w3.org/XML/1998/namespace";

const ALLOWED_NAMESPACES = new Set(["", SVG_NS, XLINK_NS, XML_NS]);
const ALLOWED_XML_ATTRS = new Set(["space", "lang", "id"]);
const BLOCKED_XLINK_ATTRS = new Set(["role", "arcrole"]);

const BLOCKED_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "audio",
  "video",
  "source",
  "track",
  "link",
  "meta",
  "base",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "option",
  "canvas",
  "portal",
  "slot",
  "template",
  "handler",
  "listener",
  "metadata",
  "annotation-xml",
  "set",
  "animate",
  "animatecolor",
  "animatemotion",
  "animatetransform",
  "mpath",
  "discard",
  "feimage",
  "img",
  "picture",
  "math",
  "tref",
  "color-profile",
  "font-face-uri",
  "cursor",
]);

const URI_ATTRS = new Set([
  "href",
  "src",
  "srcset",
  "action",
  "formaction",
  "poster",
  "data",
  "codebase",
  "cite",
  "background",
  "ping",
]);

const URL_FUNC_ATTRS = new Set([
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "marker",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
]);

const FRAGMENT_RE = /^#[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$/;
const RASTER_DATA_URI_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const CSS_AT_DANGER_RE = /@\s*(?:import|charset|namespace)\b/i;
const CSS_DANGER_TOKENS_RE =
  /(?:expression\s*\(|-moz-binding\s*:|behavior\s*:|javascript\s*:|vbscript\s*:|livescript\s*:|file\s*:|(?:(?:-webkit-)?image-set|src)\s*\(|(?<![A-Za-z0-9_-])image\s*\()/i;
const CSS_URL_START_RE = /(?<![A-Za-z0-9_-])url\s*\(/gi;
const XML_LENGTH_RE =
  /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(px|pt|pc|mm|cm|in|%)?\s*$/i;
const SVG_OPEN_TAG_RE = /<(?:[A-Za-z_][A-Za-z0-9_.-]*:)?svg(?=[\s/>])/i;
const SVG_CLOSE_TAG_RE = /<\/(?:[A-Za-z_][A-Za-z0-9_.-]*:)?svg\s*>/gi;
const CODE_FENCE_OPEN_RE = /^```[a-zA-Z0-9_-]*[ \t]*(?:\r?\n)?/;

const UNIT_TO_PX: Record<string, number> = {
  "": 1,
  px: 1,
  pt: 96 / 72,
  pc: 16,
  mm: 96 / 25.4,
  cm: 96 / 2.54,
  in: 96,
};

interface XmlElementNode {
  kind: "element";
  name: string;
  attrs: Map<string, string>;
  children: XmlNode[];
}

interface XmlTextNode {
  kind: "text";
  value: string;
}

type XmlNode = XmlElementNode | XmlTextNode;

export interface SanitizedSvgResult {
  svg: string;
  bytes: Uint8Array;
  width: number;
  height: number;
}

/**
 * UTF-8 decoder safe in Photoshop UXP hosts where global `TextDecoder` is absent.
 */
export function decodeUtf8Bytes(bytes: Uint8Array, fatal = false): string {
  if (typeof TextDecoder === "function") {
    return new TextDecoder("utf-8", { fatal }).decode(bytes);
  }
  const chunks: string[] = [];
  let out = "";
  let i = 0;
  const len = bytes.byteLength;
  const pushCodePoint = (cp: number) => {
    if (cp <= 0xffff) {
      out += String.fromCharCode(cp);
    } else {
      const shifted = cp - 0x10000;
      out += String.fromCharCode(
        0xd800 | (shifted >> 10),
        0xdc00 | (shifted & 0x3ff),
      );
    }
    if (out.length >= 4096) {
      chunks.push(out);
      out = "";
    }
  };
  while (i < len) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      pushCodePoint(b0);
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i + 1 >= len || (bytes[i + 1] & 0xc0) !== 0x80) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        pushCodePoint(0xfffd);
        i += 1;
        continue;
      }
      const cp = ((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f);
      if (cp < 0x80) {
        if (fatal) throw new TypeError("Overlong UTF-8 sequence");
        pushCodePoint(0xfffd);
      } else {
        pushCodePoint(cp);
      }
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0) {
      if (
        i + 2 >= len ||
        (bytes[i + 1] & 0xc0) !== 0x80 ||
        (bytes[i + 2] & 0xc0) !== 0x80
      ) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        pushCodePoint(0xfffd);
        i += 1;
        continue;
      }
      const cp =
        ((b0 & 0x0f) << 12) |
        ((bytes[i + 1] & 0x3f) << 6) |
        (bytes[i + 2] & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) {
        if (fatal) throw new TypeError("Invalid UTF-8 code point");
        pushCodePoint(0xfffd);
      } else {
        pushCodePoint(cp);
      }
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0) {
      if (
        i + 3 >= len ||
        (bytes[i + 1] & 0xc0) !== 0x80 ||
        (bytes[i + 2] & 0xc0) !== 0x80 ||
        (bytes[i + 3] & 0xc0) !== 0x80
      ) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        pushCodePoint(0xfffd);
        i += 1;
        continue;
      }
      const cp =
        ((b0 & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) {
        if (fatal) throw new TypeError("Invalid UTF-8 code point");
        pushCodePoint(0xfffd);
      } else {
        pushCodePoint(cp);
      }
      i += 4;
    } else {
      if (fatal) throw new TypeError("Invalid UTF-8 byte");
      pushCodePoint(0xfffd);
      i += 1;
    }
  }
  if (out) chunks.push(out);
  return chunks.join("");
}

/**
 * UTF-8 encoder safe in Photoshop UXP hosts where global `TextEncoder` is absent.
 */
export function encodeUtf8String(text: string): Uint8Array {
  if (typeof TextEncoder === "function") {
    return new TextEncoder().encode(text);
  }
  const out: number[] = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

function decodeUtf8Strict(bytes: Uint8Array): string {
  return decodeUtf8Bytes(bytes, true);
}

function encodeUtf8(text: string): Uint8Array {
  return encodeUtf8String(text);
}

function isValidXmlChar(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

function stripIllegalXmlChars(text: string): string {
  let clean = true;
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i)!;
    if (!isValidXmlChar(code)) {
      clean = false;
      break;
    }
    i += code > 0xffff ? 2 : 1;
  }
  if (clean) return text;
  let out = "";
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i)!;
    if (isValidXmlChar(code)) {
      out += String.fromCodePoint(code);
    }
    i += code > 0xffff ? 2 : 1;
  }
  return out;
}

function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&([^;\s&]+);/g, (_full, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
          const hex = entity.slice(2);
          if (/^[0-9a-fA-F]{1,7}$/.test(hex)) {
            const code = Number.parseInt(hex, 16);
            if (isValidXmlChar(code)) {
              return String.fromCodePoint(code);
            }
          }
        } else if (entity.startsWith("#")) {
          const dec = entity.slice(1);
          if (/^[0-9]{1,8}$/.test(dec)) {
            const code = Number.parseInt(dec, 10);
            if (isValidXmlChar(code)) {
              return String.fromCodePoint(code);
            }
          }
        }
        throw new Error(`SVG contains disallowed XML entity: &${entity};`);
    }
  });
}

function isXmlWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isXmlNameStartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 || // _
    (code >= 0xc0 && code <= 0xd6) ||
    (code >= 0xd8 && code <= 0xf6) ||
    (code >= 0xf8 && code <= 0x2ff) ||
    (code >= 0x370 && code <= 0x37d) ||
    (code >= 0x37f && code <= 0x1fff) ||
    (code >= 0x200c && code <= 0x200d) ||
    (code >= 0x2070 && code <= 0x218f) ||
    (code >= 0x2c00 && code <= 0x2fef) ||
    (code >= 0x3001 && code <= 0xd7ff) ||
    (code >= 0xf900 && code <= 0xfdcf) ||
    (code >= 0xfdf0 && code <= 0xfffd)
  );
}

function isXmlNameCode(code: number): boolean {
  return (
    isXmlNameStartCode(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // -
    code === 46 || // .
    code === 58 || // :
    code === 0xb7 ||
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x203f && code <= 0x2040)
  );
}

/**
 * Strict, minimal recursive-descent XML parser for SVG documents.
 * Rejects DOCTYPE/ENTITY/DTD declarations, xml-stylesheet PIs, custom XML
 * entities, malformed QNames, excessive depth, and excessive element counts.
 */
function parseXmlStrict(input: string): XmlElementNode {
  const len = input.length;
  let pos = 0;
  let elementCount = 0;
  let root: XmlElementNode | null = null;
  const stack: XmlElementNode[] = [];

  const skipWhitespace = () => {
    while (pos < len && isXmlWhitespace(input[pos])) pos += 1;
  };

  const readQName = (): string => {
    const start = pos;
    if (pos >= len || !isXmlNameStartCode(input.charCodeAt(pos))) {
      throw new Error(`Invalid XML name at offset ${pos}`);
    }
    pos += 1;
    let colonCount = 0;
    while (pos < len) {
      const code = input.charCodeAt(pos);
      if (code === 58) {
        colonCount += 1;
        if (colonCount > 1) {
          throw new Error(`Invalid XML QName with multiple colons at offset ${start}`);
        }
        pos += 1;
        if (pos >= len || !isXmlNameStartCode(input.charCodeAt(pos))) {
          throw new Error(`Invalid local name after ':' at offset ${start}`);
        }
        pos += 1;
        continue;
      }
      if (!isXmlNameCode(code)) break;
      pos += 1;
    }
    return input.slice(start, pos);
  };

  while (pos < len) {
    const lt = input.indexOf("<", pos);
    if (lt === -1) {
      const trailing = input.slice(pos);
      if (stack.length > 0) {
        stack[stack.length - 1].children.push({
          kind: "text",
          value: stripIllegalXmlChars(decodeXmlEntities(trailing)),
        });
      } else if (trailing.trim()) {
        throw new Error("Unexpected trailing text outside SVG root");
      }
      break;
    }

    if (lt > pos) {
      const text = input.slice(pos, lt);
      if (stack.length > 0) {
        stack[stack.length - 1].children.push({
          kind: "text",
          value: stripIllegalXmlChars(decodeXmlEntities(text)),
        });
      } else if (text.trim()) {
        throw new Error("Unexpected text outside SVG root");
      }
    }
    pos = lt;

    // Comments: <!-- ... -->
    if (input.startsWith("<!--", pos)) {
      const end = input.indexOf("-->", pos + 4);
      if (end === -1) throw new Error("Unterminated XML comment in SVG");
      pos = end + 3;
      continue;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (input.startsWith("<![CDATA[", pos)) {
      const end = input.indexOf("]]>", pos + 9);
      if (end === -1) throw new Error("Unterminated CDATA section in SVG");
      if (stack.length === 0) {
        throw new Error("CDATA section outside SVG root");
      }
      stack[stack.length - 1].children.push({
        kind: "text",
        value: stripIllegalXmlChars(input.slice(pos + 9, end)),
      });
      pos = end + 3;
      continue;
    }

    // Processing instructions: <?xml ...?> (forbid <?xml-stylesheet ...?>)
    if (input.startsWith("<?", pos)) {
      const end = input.indexOf("?>", pos + 2);
      if (end === -1) {
        throw new Error("Unterminated XML processing instruction in SVG");
      }
      const piBody = input.slice(pos + 2, end).trim();
      if (/^xml-stylesheet\b/i.test(piBody)) {
        throw new Error(
          "SVG must not contain xml-stylesheet processing instructions",
        );
      }
      pos = end + 2;
      continue;
    }

    // Any DTD declaration (<!DOCTYPE, <!ENTITY, <!ELEMENT, etc.) is strictly forbidden.
    if (input.startsWith("<!", pos)) {
      throw new Error(
        "SVG must not contain DOCTYPE, ENTITY, or DTD declarations",
      );
    }

    // Closing tag: </name>
    if (input.startsWith("</", pos)) {
      pos += 2;
      const closeName = readQName();
      skipWhitespace();
      if (pos >= len || input[pos] !== ">") {
        throw new Error(`Malformed closing tag </${closeName}>`);
      }
      pos += 1;
      const top = stack.pop();
      if (!top || top.name !== closeName) {
        throw new Error(
          `Mismatched closing tag </${closeName}> (expected </${top?.name ?? "none"}>)`,
        );
      }
      continue;
    }

    // Opening tag: <name attr="val" ...> or <name ... />
    pos += 1;
    const tagName = readQName();
    if (stack.length === 0 && root !== null) {
      throw new Error("SVG must contain a single root element");
    }
    if (stack.length >= MAX_SVG_DEPTH + 1) {
      throw new Error(`SVG nesting depth exceeds limit (${MAX_SVG_DEPTH})`);
    }
    elementCount += 1;
    if (elementCount > MAX_SVG_ELEMENTS) {
      throw new Error(`SVG element count exceeds limit (${MAX_SVG_ELEMENTS})`);
    }

    const attrs = new Map<string, string>();
    let selfClosing = false;

    while (pos < len) {
      skipWhitespace();
      if (pos >= len) throw new Error(`Unterminated tag <${tagName}>`);
      if (input[pos] === ">") {
        pos += 1;
        break;
      }
      if (input[pos] === "/" && input[pos + 1] === ">") {
        selfClosing = true;
        pos += 2;
        break;
      }
      const attrName = readQName();
      skipWhitespace();
      if (pos >= len || input[pos] !== "=") {
        throw new Error(`Missing '=' for attribute ${attrName}`);
      }
      pos += 1;
      skipWhitespace();
      const quote = input[pos];
      if (quote !== '"' && quote !== "'") {
        throw new Error(`Unquoted attribute value for ${attrName}`);
      }
      pos += 1;
      const valEnd = input.indexOf(quote, pos);
      if (valEnd === -1) {
        throw new Error(`Unterminated attribute value for ${attrName}`);
      }
      // XML 1.0 § 3.3.3 attribute-value whitespace normalization before entity decode.
      const normalizedRaw = input
        .slice(pos, valEnd)
        .replace(/\r\n|[\r\n\t]/g, " ");
      pos = valEnd + 1;
      attrs.set(
        attrName,
        stripIllegalXmlChars(decodeXmlEntities(normalizedRaw)),
      );
    }

    const node: XmlElementNode = {
      kind: "element",
      name: tagName,
      attrs,
      children: [],
    };
    if (stack.length === 0) {
      root = node;
    } else {
      stack[stack.length - 1].children.push(node);
    }
    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (stack.length > 0) {
    throw new Error(`Unclosed SVG element <${stack[stack.length - 1].name}>`);
  }
  if (!root) {
    throw new Error("SVG contains no root element");
  }
  return root;
}

function stripCssCommentsStrict(raw: string): string | null {
  let text = raw;
  for (let i = 0; i < 8; i += 1) {
    const next = text.replace(CSS_COMMENT_RE, "");
    if (next === text) break;
    text = next;
  }
  // Reject unterminated comments and any CSS backslash escapes (prevents double-escape smuggling).
  if (text.includes("/*") || text.includes("\\")) {
    return null;
  }
  return stripIllegalXmlChars(text);
}

/** Linear-time `url(...)` scanner (immune to ReDoS and CSS EOF unclosed `url(` bypasses). */
function rewriteCssUrlsLinear(
  css: string,
  strictAttr: boolean,
): { text: string | null; count: number; allSafe: boolean } {
  const out: string[] = [];
  let pos = 0;
  const len = css.length;
  let count = 0;
  let allSafe = true;

  CSS_URL_START_RE.lastIndex = 0;
  while (pos < len) {
    CSS_URL_START_RE.lastIndex = pos;
    const match = CSS_URL_START_RE.exec(css);
    if (!match) {
      out.push(css.slice(pos));
      break;
    }
    out.push(css.slice(pos, match.index));
    let i = match.index + match[0].length;
    while (i < len && /[ \t\r\n\f]/.test(css[i])) i += 1;
    if (i >= len) {
      return { text: null, count, allSafe: false };
    }

    let inner = "";
    let endParen = -1;
    if (css[i] === '"' || css[i] === "'") {
      const quote = css[i];
      i += 1;
      const endQuote = css.indexOf(quote, i);
      if (endQuote === -1) {
        return { text: null, count, allSafe: false };
      }
      inner = css.slice(i, endQuote).trim();
      i = endQuote + 1;
      while (i < len && /[ \t\r\n\f]/.test(css[i])) i += 1;
      if (i >= len || css[i] !== ")") {
        return { text: null, count, allSafe: false };
      }
      endParen = i;
    } else {
      endParen = css.indexOf(")", i);
      if (endParen === -1) {
        return { text: null, count, allSafe: false };
      }
      inner = css.slice(i, endParen).trim();
      if (inner.includes("'") || inner.includes('"') || inner.includes("(")) {
        return { text: null, count, allSafe: false };
      }
    }

    count += 1;
    if (FRAGMENT_RE.test(inner)) {
      out.push(`url(${inner})`);
    } else {
      allSafe = false;
      if (strictAttr) {
        return { text: null, count, allSafe: false };
      }
      out.push("none");
    }
    pos = endParen + 1;
  }

  return { text: out.join(""), count, allSafe };
}

function sanitizeCssText(raw: string): string {
  if (!raw || !raw.trim()) return "";
  const cleaned = stripCssCommentsStrict(raw);
  if (cleaned === null) return "";
  if (CSS_AT_DANGER_RE.test(cleaned) || CSS_DANGER_TOKENS_RE.test(cleaned)) {
    return "";
  }
  const { text: rewritten } = rewriteCssUrlsLinear(cleaned, false);
  if (rewritten === null) return "";
  if (CSS_DANGER_TOKENS_RE.test(rewritten)) return "";
  return rewritten.trim();
}

function sanitizeUrlAttrValue(value: string): string | null {
  const stripped = value.trim();
  if (!stripped) return null;
  const normalized = stripCssCommentsStrict(stripped);
  if (normalized === null) return null;
  if (CSS_DANGER_TOKENS_RE.test(normalized)) return null;

  CSS_URL_START_RE.lastIndex = 0;
  if (!CSS_URL_START_RE.test(normalized)) {
    return normalized.trim();
  }

  const { text, count, allSafe } = rewriteCssUrlsLinear(normalized, true);
  if (text === null || !allSafe || count === 0) return null;
  return text.trim();
}

function sanitizeUri(tagLocal: string, rawValue: string): string | null {
  const value = rawValue.trim();
  if (!value) return null;
  if (FRAGMENT_RE.test(value)) return value;
  if (tagLocal === "image" && value.toLowerCase().startsWith("data:image/")) {
    const compact = value.replace(/[ \t\r\n]+/g, "");
    if (RASTER_DATA_URI_RE.test(compact)) return compact;
  }
  return null;
}

function parseSvgLength(raw: string | undefined): number | null {
  if (typeof raw !== "string") return null;
  const match = XML_LENGTH_RE.exec(raw);
  if (!match) return null;
  const unit = (match[2] ?? "").toLowerCase();
  if (unit === "%") return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const px = value * (UNIT_TO_PX[unit] ?? 1);
  return Number.isFinite(px) && px > 0 ? px : null;
}

function parseViewBox(
  raw: string | undefined,
): [number, number, number, number] | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parts = raw.trim().split(/[\s,]+/).filter(Boolean);
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  if (nums[2] <= 0 || nums[3] <= 0) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function formatNum(value: number, positive = false): string {
  if (!Number.isFinite(value)) return positive ? "1" : "0";
  if (value === 0) return "0";
  if (Math.abs(value) < 1e-4) {
    return value.toPrecision(6).replace(/(?:\.0+|(\.\d+?)0+)(e|$)/, "$1$2");
  }
  if (Math.abs(value - Math.round(value)) < 1e-6) {
    return String(Math.round(value));
  }
  const formatted = value.toFixed(4).replace(/\.?0+$/, "");
  if (positive && (formatted === "0" || formatted === "-0" || formatted === "")) {
    return value.toPrecision(6);
  }
  return formatted;
}

function clampDimensions(widthPx: number, heightPx: number): {
  width: number;
  height: number;
} {
  if (
    !Number.isFinite(widthPx) ||
    !Number.isFinite(heightPx) ||
    widthPx <= 0 ||
    heightPx <= 0
  ) {
    return { width: DEFAULT_SVG_WIDTH, height: DEFAULT_SVG_HEIGHT };
  }
  const maxSide = Math.max(widthPx, heightPx);
  if (maxSide > MAX_SVG_DIMENSION) {
    if (widthPx >= heightPx) {
      const ratio = heightPx / widthPx;
      return {
        width: MAX_SVG_DIMENSION,
        height: Math.max(
          1,
          Math.min(MAX_SVG_DIMENSION, Math.round(MAX_SVG_DIMENSION * ratio)),
        ),
      };
    }
    const ratio = widthPx / heightPx;
    return {
      width: Math.max(
        1,
        Math.min(MAX_SVG_DIMENSION, Math.round(MAX_SVG_DIMENSION * ratio)),
      ),
      height: MAX_SVG_DIMENSION,
    };
  }
  return {
    width: Math.max(1, Math.min(MAX_SVG_DIMENSION, Math.round(widthPx))),
    height: Math.max(1, Math.min(MAX_SVG_DIMENSION, Math.round(heightPx))),
  };
}

function normalizeRootDimensions(root: XmlElementNode): {
  width: number;
  height: number;
} {
  let widthPx = parseSvgLength(root.attrs.get("width"));
  let heightPx = parseSvgLength(root.attrs.get("height"));
  const viewBox = parseViewBox(root.attrs.get("viewBox"));

  if (widthPx === null && heightPx === null) {
    if (viewBox) {
      widthPx = viewBox[2];
      heightPx = viewBox[3];
    } else {
      widthPx = DEFAULT_SVG_WIDTH;
      heightPx = DEFAULT_SVG_HEIGHT;
    }
  } else if (widthPx === null && heightPx !== null) {
    if (viewBox) {
      let aspect = viewBox[2] / viewBox[3];
      if (!Number.isFinite(aspect) || aspect <= 0) aspect = 1;
      const scaledH = Math.min(heightPx, MAX_SVG_DIMENSION);
      const derivedW = scaledH * aspect;
      widthPx = Number.isFinite(derivedW) ? derivedW : MAX_SVG_DIMENSION;
      heightPx = scaledH;
    } else {
      widthPx = heightPx;
    }
  } else if (heightPx === null && widthPx !== null) {
    if (viewBox) {
      let invAspect = viewBox[3] / viewBox[2];
      if (!Number.isFinite(invAspect) || invAspect <= 0) invAspect = 1;
      const scaledW = Math.min(widthPx, MAX_SVG_DIMENSION);
      const derivedH = scaledW * invAspect;
      heightPx = Number.isFinite(derivedH) ? derivedH : MAX_SVG_DIMENSION;
      widthPx = scaledW;
    } else {
      heightPx = widthPx;
    }
  }

  const resolvedW = widthPx ?? DEFAULT_SVG_WIDTH;
  const resolvedH = heightPx ?? DEFAULT_SVG_HEIGHT;
  const { width, height } = clampDimensions(resolvedW, resolvedH);

  if (viewBox) {
    root.attrs.set(
      "viewBox",
      `${formatNum(viewBox[0])} ${formatNum(viewBox[1])} ${formatNum(viewBox[2], true)} ${formatNum(viewBox[3], true)}`,
    );
  } else {
    const vbW =
      Number.isFinite(resolvedW) && resolvedW <= MAX_SVG_DIMENSION
        ? resolvedW
        : width;
    const vbH =
      Number.isFinite(resolvedH) && resolvedH <= MAX_SVG_DIMENSION
        ? resolvedH
        : height;
    root.attrs.set(
      "viewBox",
      `0 0 ${formatNum(vbW, true)} ${formatNum(vbH, true)}`,
    );
  }

  root.attrs.set("width", String(width));
  root.attrs.set("height", String(height));
  return { width, height };
}

function splitQName(qname: string): { prefix: string; local: string } {
  const colon = qname.indexOf(":");
  if (colon === -1) return { prefix: "", local: qname };
  return { prefix: qname.slice(0, colon), local: qname.slice(colon + 1) };
}

function sanitizeElement(
  node: XmlElementNode,
  nsMap: ReadonlyMap<string, string>,
  usesXlinkRef: { used: boolean },
): XmlElementNode | null {
  // Lazy-clone namespace map only when this element actually declares xmlns / xmlns:*.
  let localNsMap: ReadonlyMap<string, string> = nsMap;
  let mutableNsMap: Map<string, string> | null = null;
  for (const [k, v] of node.attrs.entries()) {
    if (k === "xmlns" || k.startsWith("xmlns:")) {
      if (!mutableNsMap) {
        mutableNsMap = new Map(nsMap);
        localNsMap = mutableNsMap;
      }
      if (k === "xmlns") {
        mutableNsMap.set("", v.trim());
      } else {
        mutableNsMap.set(k.slice(6), v.trim());
      }
    }
  }

  const { prefix: tagPrefix, local: tagLocal } = splitQName(node.name);
  const tagNs = tagPrefix
    ? (localNsMap.get(tagPrefix) ?? "unknown")
    : (localNsMap.get("") ?? "");
  const tagLocalLower = tagLocal.toLowerCase();

  if (tagNs !== "" && tagNs !== SVG_NS) return null;
  if (BLOCKED_ELEMENTS.has(tagLocalLower)) return null;

  const cleanedAttrs = new Map<string, string>();
  for (const [rawKey, rawVal] of node.attrs.entries()) {
    if (rawKey === "xmlns" || rawKey.startsWith("xmlns:")) {
      continue;
    }
    const { prefix: attrPrefix, local: attrLocal } = splitQName(rawKey);
    const attrNs = attrPrefix ? (localNsMap.get(attrPrefix) ?? "unknown") : "";
    const attrLower = attrLocal.toLowerCase();

    if (!ALLOWED_NAMESPACES.has(attrNs)) continue;
    if (attrNs === XML_NS && !ALLOWED_XML_ATTRS.has(attrLower)) continue;
    if (attrNs === XLINK_NS && BLOCKED_XLINK_ATTRS.has(attrLower)) continue;
    if (attrLower.startsWith("on")) continue;

    if (URI_ATTRS.has(attrLower)) {
      const safeUri = sanitizeUri(tagLocalLower, rawVal);
      if (safeUri === null) continue;
      if (attrNs === XLINK_NS && attrLower === "href") {
        usesXlinkRef.used = true;
        cleanedAttrs.set("xlink:href", safeUri);
      } else {
        cleanedAttrs.set(attrLocal, safeUri);
      }
      continue;
    }

    if (attrLower === "style") {
      const safeCss = sanitizeCssText(rawVal);
      if (safeCss) cleanedAttrs.set("style", safeCss);
      continue;
    }

    if (URL_FUNC_ATTRS.has(attrLower)) {
      const safeVal = sanitizeUrlAttrValue(rawVal);
      if (safeVal !== null) cleanedAttrs.set(attrLocal, safeVal);
      continue;
    }

    if (attrNs === XML_NS) {
      cleanedAttrs.set(`xml:${attrLocal}`, rawVal);
    } else if (!attrPrefix) {
      cleanedAttrs.set(attrLocal, rawVal);
    }
  }

  if (tagLocalLower === "style") {
    const rawCss = node.children
      .filter((child): child is XmlTextNode => child.kind === "text")
      .map((child) => child.value)
      .join("");
    const safeCss = sanitizeCssText(rawCss);
    if (!safeCss) return null;
    return {
      kind: "element",
      name: "style",
      attrs: cleanedAttrs,
      children: [{ kind: "text", value: safeCss }],
    };
  }

  const keptChildren: XmlNode[] = [];
  for (const child of node.children) {
    if (child.kind === "text") {
      keptChildren.push(child);
    } else {
      const sanitized = sanitizeElement(child, localNsMap, usesXlinkRef);
      if (sanitized) keptChildren.push(sanitized);
    }
  }

  return {
    kind: "element",
    name: tagLocal,
    attrs: cleanedAttrs,
    children: keptChildren,
  };
}

/** Reject cyclic or exponential `<use href="#id">` DAG bombs in O(V+E) time without recursion. */
function validateUseExpansionBudget(root: XmlElementNode): void {
  const idMap = new Map<string, XmlElementNode>();
  const walkStack: XmlElementNode[] = [root];
  while (walkStack.length > 0) {
    const el = walkStack.pop()!;
    const elId = el.attrs.get("id") ?? el.attrs.get("xml:id");
    if (elId && !idMap.has(elId)) {
      idMap.set(elId, el);
    }
    for (let i = el.children.length - 1; i >= 0; i -= 1) {
      const child = el.children[i];
      if (child.kind === "element") walkStack.push(child);
    }
  }

  const memo = new Map<XmlElementNode, number>();
  // 1 = currently on active DFS path (cycle check), 2 = finished
  const state = new Map<XmlElementNode, 1 | 2>();
  const frames: Array<{ node: XmlElementNode; expanded: boolean }> = [
    { node: root, expanded: false },
  ];

  while (frames.length > 0) {
    const frame = frames.pop()!;
    const el = frame.node;
    if (frame.expanded) {
      let total = 1;
      if (el.name.toLowerCase() === "use") {
        const ref = el.attrs.get("href") ?? el.attrs.get("xlink:href");
        if (ref && ref.startsWith("#")) {
          const target = idMap.get(ref.slice(1));
          if (target) {
            total += memo.get(target) ?? 0;
            if (total > MAX_SVG_ELEMENTS) {
              throw new Error(
                `SVG <use> expansion exceeds element limit (${MAX_SVG_ELEMENTS})`,
              );
            }
          }
        }
      }
      for (const child of el.children) {
        if (child.kind === "element") {
          total += memo.get(child) ?? 0;
          if (total > MAX_SVG_ELEMENTS) {
            throw new Error(
              `SVG <use> expansion exceeds element limit (${MAX_SVG_ELEMENTS})`,
            );
          }
        }
      }
      memo.set(el, total);
      state.set(el, 2);
      continue;
    }

    const currentState = state.get(el);
    if (currentState === 2) continue;
    if (currentState === 1) {
      throw new Error("SVG contains cyclic <use> reference");
    }

    state.set(el, 1);
    frames.push({ node: el, expanded: true });

    for (let i = el.children.length - 1; i >= 0; i -= 1) {
      const child = el.children[i];
      if (child.kind === "element") {
        const childState = state.get(child);
        if (childState === 1) {
          throw new Error("SVG contains cyclic <use> reference");
        }
        if (childState !== 2) {
          frames.push({ node: child, expanded: false });
        }
      }
    }

    if (el.name.toLowerCase() === "use") {
      const ref = el.attrs.get("href") ?? el.attrs.get("xlink:href");
      if (ref && ref.startsWith("#")) {
        const target = idMap.get(ref.slice(1));
        if (target) {
          const targetState = state.get(target);
          if (targetState === 1) {
            throw new Error("SVG contains cyclic <use> reference");
          }
          if (targetState !== 2) {
            frames.push({ node: target, expanded: false });
          }
        }
      }
    }
  }
}

function serializeXml(node: XmlNode): string {
  if (node.kind === "text") {
    return escapeXmlText(node.value);
  }
  let attrStr = "";
  for (const [k, v] of node.attrs.entries()) {
    attrStr += ` ${k}="${escapeXmlAttr(v)}"`;
  }
  if (node.children.length === 0) {
    return `<${node.name}${attrStr}/>`;
  }
  let inner = "";
  for (const child of node.children) {
    inner += serializeXml(child);
  }
  return `<${node.name}${attrStr}>${inner}</${node.name}>`;
}

/**
 * Detect whether raw bytes look like an SVG XML document (tolerates BOM, XML
 * decl, up to 64 KB leading comments, and `<!DOCTYPE svg` so DTD-laden inputs
 * are routed to `sanitizeSvgBytes` for strict rejection instead of slipping past).
 */
export function isSvgBytes(bytes: Uint8Array): boolean {
  if (!bytes || bytes.byteLength < 4) return false;
  const sampleLen = Math.min(bytes.byteLength, SVG_SNIFF_WINDOW_BYTES);
  let start = 0;
  if (
    sampleLen >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    start = 3;
  }
  for (let i = start; i < sampleLen; i += 1) {
    if (bytes[i] === 0) return false;
  }
  const head = decodeUtf8Bytes(bytes.subarray(start, sampleLen), false);
  let pos = 0;
  const len = head.length;
  while (pos < len) {
    while (pos < len && isXmlWhitespace(head[pos])) pos += 1;
    if (head.startsWith("<!--", pos)) {
      const end = head.indexOf("-->", pos + 4);
      if (end === -1) return false;
      pos = end + 3;
      continue;
    }
    if (head.startsWith("<?", pos)) {
      const end = head.indexOf("?>", pos + 2);
      if (end === -1) return false;
      pos = end + 2;
      continue;
    }
    break;
  }
  const rest = head.slice(pos);
  if (/^<!DOCTYPE\s+svg\b/i.test(rest)) return true;
  return /^<(?:[a-zA-Z_][\w.-]*:)?svg(?=[\s/>])/i.test(rest);
}

export function isSvgDataUrl(url: string): boolean {
  return parseDataUrlHeader(url)?.mimeType === "image/svg+xml";
}

export function isSvgUrlHint(url: string): boolean {
  if (!url) return false;
  // Never trim or run `new URL()` on multi-MB `data:` payloads; inspect only the leading header.
  const dataHeader = parseDataUrlHeader(url);
  if (dataHeader) {
    return dataHeader.mimeType === "image/svg+xml";
  }
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname.toLowerCase().endsWith(".svg")) return true;
    const filename = parsed.searchParams.get("filename") ?? "";
    const format = parsed.searchParams.get("format") ?? "";
    return (
      filename.toLowerCase().endsWith(".svg") || format.toLowerCase() === "svg"
    );
  } catch {
    return /\.svg(?:$|[?#])/i.test(trimmed);
  }
}

export function extractSvgFromText(text: string): string {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("SVG text is empty");
  }
  let candidate = text.trim();
  if (candidate.startsWith("```")) {
    candidate = candidate.replace(CODE_FENCE_OPEN_RE, "");
    if (candidate.endsWith("```")) {
      candidate = candidate.slice(0, -3);
    }
    candidate = candidate.trim();
  }
  const openMatch = SVG_OPEN_TAG_RE.exec(candidate);
  if (!openMatch) {
    throw new Error("No valid <svg>...</svg> markup found");
  }
  SVG_CLOSE_TAG_RE.lastIndex = openMatch.index;
  let closeEnd = -1;
  let closeMatch: RegExpExecArray | null;
  while ((closeMatch = SVG_CLOSE_TAG_RE.exec(candidate)) !== null) {
    closeEnd = closeMatch.index + closeMatch[0].length;
  }
  if (closeEnd <= openMatch.index) {
    throw new Error("No valid <svg>...</svg> markup found");
  }
  return candidate.slice(openMatch.index, closeEnd);
}

export function sanitizeSvgText(text: string): SanitizedSvgResult {
  if (typeof text !== "string") {
    throw new Error("SVG input must be a string");
  }
  if (text.length > MAX_SVG_BYTES) {
    throw new Error(
      `SVG exceeds maximum size limit (${MAX_SVG_BYTES / (1024 * 1024)} MB)`,
    );
  }
  const rawBytes = encodeUtf8(text);
  return sanitizeSvgBytes(rawBytes);
}

export function sanitizeSvgBytes(bytes: Uint8Array): SanitizedSvgResult {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new Error("SVG payload is empty");
  }
  if (bytes.byteLength > MAX_SVG_BYTES) {
    throw new Error(
      `SVG exceeds maximum size limit (${MAX_SVG_BYTES / (1024 * 1024)} MB)`,
    );
  }
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 0) {
      throw new Error("SVG contains illegal NUL byte");
    }
  }

  let text: string;
  try {
    text = decodeUtf8Strict(bytes);
  } catch {
    throw new Error("SVG must be valid UTF-8 text");
  }
  if (text.startsWith("\ufeff")) {
    text = text.slice(1);
  }
  text = text.trim();
  if (!text) {
    throw new Error("SVG payload is empty");
  }

  const parsedRoot = parseXmlStrict(text);
  const { local: rootLocal } = splitQName(parsedRoot.name);
  if (rootLocal.toLowerCase() !== "svg") {
    throw new Error("SVG root element must be <svg>");
  }

  const initialNs = new Map<string, string>([
    ["xml", XML_NS],
    ["xlink", XLINK_NS],
  ]);
  const usesXlinkRef = { used: false };
  const sanitizedRoot = sanitizeElement(parsedRoot, initialNs, usesXlinkRef);
  if (!sanitizedRoot) {
    throw new Error("SVG root element is invalid");
  }

  validateUseExpansionBudget(sanitizedRoot);

  sanitizedRoot.attrs.set("xmlns", SVG_NS);
  if (usesXlinkRef.used) {
    sanitizedRoot.attrs.set("xmlns:xlink", XLINK_NS);
  }

  const { width, height } = normalizeRootDimensions(sanitizedRoot);
  const svg = serializeXml(sanitizedRoot);
  const sanitizedBytes = encodeUtf8(svg);
  if (sanitizedBytes.byteLength > MAX_SVG_BYTES) {
    throw new Error("Sanitized SVG exceeds maximum size limit");
  }
  return { svg, bytes: sanitizedBytes, width, height };
}
