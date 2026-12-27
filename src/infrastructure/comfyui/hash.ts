import type {
  ComfyApiPrompt,
  ComfyWorkflowBinding,
} from "../../core/types/comfyui";

// FIPS 180-4 SHA-256 round constants (pure JS so UXP works without WebCrypto/Node).
const SHA256_K = new Uint32Array([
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
]);

/**
 * Pure JS UTF-8 encoder (no TextEncoder / Node Buffer assumption).
 * Replaces unpaired surrogates with U+FFFD to match WHATWG UTF-8 encoding.
 */
export function encodeUtf8(text: string): Uint8Array {
  if (text.length === 0) return new Uint8Array(0);
  const nativeFn = (
    globalThis as { __NATIVE__?: { utf8Encode?: (s: string) => Uint8Array } }
  ).__NATIVE__?.utf8Encode;
  if (typeof nativeFn === "function") {
    return nativeFn(text);
  }
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        bytes.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
        i += 1;
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes.push(0xef, 0xbf, 0xbd);
    } else {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Pure JS UTF-8 decoder (no TextDecoder / Node Buffer assumption).
 */
export function decodeUtf8(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const nativeFn = (
    globalThis as { __NATIVE__?: { utf8Decode?: (b: Uint8Array) => string } }
  ).__NATIVE__?.utf8Decode;
  if (typeof nativeFn === "function") {
    return nativeFn(bytes);
  }
  const chunks: string[] = [];
  let current = "";
  let i = 0;
  const len = bytes.length;

  const pushChar = (ch: string) => {
    current += ch;
    if (current.length >= 4096) {
      chunks.push(current);
      current = "";
    }
  };

  while (i < len) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      pushChar(String.fromCharCode(b0));
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < len) {
      const b1 = bytes[i + 1];
      if ((b1 & 0xc0) === 0x80) {
        const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
        pushChar(cp >= 0x80 ? String.fromCharCode(cp) : "\ufffd");
        i += 2;
      } else {
        pushChar("\ufffd");
        i += 1;
      }
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < len) {
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80) {
        const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
        if (cp >= 0x800 && (cp < 0xd800 || cp > 0xdfff)) {
          pushChar(String.fromCharCode(cp));
        } else {
          pushChar("\ufffd");
        }
        i += 3;
      } else {
        pushChar("\ufffd");
        i += 1;
      }
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < len) {
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if (
        (b1 & 0xc0) === 0x80 &&
        (b2 & 0xc0) === 0x80 &&
        (b3 & 0xc0) === 0x80
      ) {
        const cp =
          ((b0 & 0x07) << 18) |
          ((b1 & 0x3f) << 12) |
          ((b2 & 0x3f) << 6) |
          (b3 & 0x3f);
        if (cp >= 0x10000 && cp <= 0x10ffff) {
          const adjusted = cp - 0x10000;
          pushChar(
            String.fromCharCode(
              0xd800 | (adjusted >> 10),
              0xdc00 | (adjusted & 0x3ff),
            ),
          );
        } else {
          pushChar("\ufffd");
        }
        i += 4;
      } else {
        pushChar("\ufffd");
        i += 1;
      }
    } else {
      pushChar("\ufffd");
      i += 1;
    }
  }

  if (current.length > 0) chunks.push(current);
  return chunks.join("");
}

/**
 * Pure JS SHA-256 returning lowercase 64-character hex digest.
 * Streams full 64-byte blocks directly from `bytes` without copying multi-MB media buffers.
 */
export function sha256Hex(bytes: Uint8Array): string {
  const nativeSha = (
    globalThis as { __NATIVE__?: { sha256Hex?: (b: Uint8Array) => string } }
  ).__NATIVE__?.sha256Hex;
  if (typeof nativeSha === "function") {
    const h = nativeSha(bytes);
    if (h && h.length === 64) return h;
  }
  const byteLen = bytes.byteLength;
  const fullBlocksLen = byteLen & ~63;
  const rem = byteLen - fullBlocksLen;
  const tailLen = rem + 9 <= 64 ? 64 : 128;
  const tail = new Uint8Array(tailLen);
  if (rem > 0) {
    tail.set(bytes.subarray(fullBlocksLen), 0);
  }
  tail[rem] = 0x80;

  const bitLen = byteLen * 8;
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  tail[tailLen - 8] = (highBits >>> 24) & 0xff;
  tail[tailLen - 7] = (highBits >>> 16) & 0xff;
  tail[tailLen - 6] = (highBits >>> 8) & 0xff;
  tail[tailLen - 5] = highBits & 0xff;
  tail[tailLen - 4] = (lowBits >>> 24) & 0xff;
  tail[tailLen - 3] = (lowBits >>> 16) & 0xff;
  tail[tailLen - 2] = (lowBits >>> 8) & 0xff;
  tail[tailLen - 1] = lowBits & 0xff;

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  const compressBlock = (src: Uint8Array, offset: number) => {
    for (let i = 0; i < 16; i += 1) {
      const idx = offset + i * 4;
      w[i] =
        ((src[idx] << 24) |
          (src[idx + 1] << 16) |
          (src[idx + 2] << 8) |
          src[idx + 3]) >>>
        0;
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 =
        ((w15 >>> 7) | (w15 << 25)) ^
        ((w15 >>> 18) | (w15 << 14)) ^
        (w15 >>> 3);
      const s1 =
        ((w2 >>> 17) | (w2 << 15)) ^
        ((w2 >>> 19) | (w2 << 13)) ^
        (w2 >>> 10);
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
  };

  for (let offset = 0; offset < fullBlocksLen; offset += 64) {
    compressBlock(bytes, offset);
  }
  for (let offset = 0; offset < tailLen; offset += 64) {
    compressBlock(tail, offset);
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

export function sha256StringHex(text: string): string {
  return sha256Hex(encodeUtf8(text));
}

function normalizeEndpointForFingerprint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${cleanPath}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * One-way non-reversible fingerprint of a ComfyUI server endpoint + optional bearer token.
 * Matches checkpoint verification semantics without storing secrets in task history.
 */
export function computeComfyEndpointFingerprint(
  baseUrl: string,
  token?: string | null,
): string {
  const normalizedUrl = normalizeEndpointForFingerprint(baseUrl);
  const normalizedToken = token?.trim() ?? "";
  return `sha256:${sha256StringHex(`ps-ai-comfy-v1:${normalizedUrl}:${normalizedToken}`).slice(0, 32)}`;
}

/**
 * Deterministic canonical JSON serialization matching Python:
 * `json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  const type = typeof value;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "number") {
    if (!Number.isFinite(value)) return "null";
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (type === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    const pairs = keys.map(
      (key) => `${JSON.stringify(key)}:${canonicalJsonStringify(record[key])}`,
    );
    return `{${pairs.join(",")}}`;
  }
  return "null";
}

/**
 * Deterministic workflow content hash matching Python `protocol.py`'s `canonical_content_hash`.
 */
export function canonicalWorkflowHash(
  prompt: ComfyApiPrompt,
  binding: ComfyWorkflowBinding,
): string {
  return sha256StringHex(canonicalJsonStringify({ prompt, binding }));
}
