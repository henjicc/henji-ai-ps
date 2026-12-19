/**
 * Zero-dependency pure TypeScript RFC 8032 Ed25519 strict signature verification + SHA-512.
 *
 * Why pure TS instead of `crypto.subtle` or `node:crypto`:
 * Photoshop UXP runs in a sandboxed JS runtime without `node:crypto`, and WebCrypto Ed25519
 * support varies across UXP/Photoshop builds. Pure ES2020 BigInt arithmetic guarantees
 * identical strict verification in UXP, WebView, and Node test environments.
 */

const MASK64 = 0xffffffffffffffffn;

const SHA512_K = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | ((x << (64n - n)) & MASK64)) & MASK64;
}

export function sha512(input: Uint8Array): Uint8Array {
  const len = input.length;
  const padLen = ((len + 17 + 127) >> 7) << 7;
  const buf = new Uint8Array(padLen);
  buf.set(input);
  buf[len] = 0x80;
  const bitLen = BigInt(len) * 8n;
  const view = new DataView(buf.buffer);
  view.setBigUint64(padLen - 16, bitLen >> 64n, false);
  view.setBigUint64(padLen - 8, bitLen & MASK64, false);

  let h0 = 0x6a09e667f3bcc908n;
  let h1 = 0xbb67ae8584caa73bn;
  let h2 = 0x3c6ef372fe94f82bn;
  let h3 = 0xa54ff53a5f1d36f1n;
  let h4 = 0x510e527fade682d1n;
  let h5 = 0x9b05688c2b3e6c1fn;
  let h6 = 0x1f83d9abfb41bd6bn;
  let h7 = 0x5be0cd19137e2179n;

  const w = new Array<bigint>(80);
  for (let offset = 0; offset < padLen; offset += 128) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getBigUint64(offset + i * 8, false);
    }
    for (let i = 16; i < 80; i += 1) {
      const s0 = rotr64(w[i - 15], 1n) ^ rotr64(w[i - 15], 8n) ^ (w[i - 15] >> 7n);
      const s1 = rotr64(w[i - 2], 19n) ^ rotr64(w[i - 2], 61n) ^ (w[i - 2] >> 6n);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & MASK64;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 80; i += 1) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ (~e & MASK64 & g);
      const temp1 = (h + S1 + ch + SHA512_K[i] + w[i]) & MASK64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) & MASK64;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & MASK64;
    }

    h0 = (h0 + a) & MASK64;
    h1 = (h1 + b) & MASK64;
    h2 = (h2 + c) & MASK64;
    h3 = (h3 + d) & MASK64;
    h4 = (h4 + e) & MASK64;
    h5 = (h5 + f) & MASK64;
    h6 = (h6 + g) & MASK64;
    h7 = (h7 + h) & MASK64;
  }

  const out = new Uint8Array(64);
  const outView = new DataView(out.buffer);
  const hs = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i += 1) {
    outView.setBigUint64(i * 8, hs[i], false);
  }
  return out;
}

// Ed25519 curve constants
const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const I_SQRT_M1 = 19681161376707505956807079304988542015446066515923890162744021073123829784752n;
const BX = 15112221349535400772501151409588531511454012693041857206046113283949847762202n;
const BY = 46316835694926478169428394003475163141307993866256225615783033603165251855960n;

interface ExtPoint {
  x: bigint;
  y: bigint;
  z: bigint;
  t: bigint;
}

const IDENTITY: ExtPoint = { x: 0n, y: 1n, z: 1n, t: 0n };
const BASE: ExtPoint = { x: BX, y: BY, z: 1n, t: mod(BX * BY, P) };

function mod(a: bigint, m: bigint): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

function bytesToLeBigInt(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) {
    result = (result << 8n) | BigInt(bytes[i]);
  }
  return result;
}

function pointAdd(p1: ExtPoint, p2: ExtPoint): ExtPoint {
  const a = mod((p1.y - p1.x) * (p2.y - p2.x), P);
  const b = mod((p1.y + p1.x) * (p2.y + p2.x), P);
  const c = mod(p1.t * 2n * D * p2.t, P);
  const d = mod(p1.z * 2n * p2.z, P);
  const e = mod(b - a, P);
  const f = mod(d - c, P);
  const g = mod(d + c, P);
  const h = mod(b + a, P);
  return {
    x: mod(e * f, P),
    y: mod(g * h, P),
    z: mod(f * g, P),
    t: mod(e * h, P),
  };
}

function pointMul(scalar: bigint, point: ExtPoint): ExtPoint {
  let acc = IDENTITY;
  let cur = point;
  let s = scalar;
  while (s > 0n) {
    if ((s & 1n) === 1n) acc = pointAdd(acc, cur);
    cur = pointAdd(cur, cur);
    s >>= 1n;
  }
  return acc;
}

function pointEqual(p1: ExtPoint, p2: ExtPoint): boolean {
  if (mod(p1.x * p2.z - p2.x * p1.z, P) !== 0n) return false;
  if (mod(p1.y * p2.z - p2.y * p1.z, P) !== 0n) return false;
  return true;
}

function decodePoint(bytes: Uint8Array): ExtPoint | null {
  if (bytes.length !== 32) return null;
  const copy = new Uint8Array(bytes);
  const sign = (copy[31] & 0x80) !== 0 ? 1n : 0n;
  copy[31] &= 0x7f;
  const y = bytesToLeBigInt(copy);
  if (y >= P) return null;

  const y2 = mod(y * y, P);
  const u = mod(y2 - 1n, P);
  const v = mod(D * y2 + 1n, P);
  const v3 = mod(v * v * v, P);
  const v7 = mod(v3 * v3 * v, P);
  let x = mod(u * v3 * modPow(u * v7, (P - 5n) / 8n, P), P);

  const check = mod(v * x * x, P);
  if (check !== u) {
    if (check === mod(-u, P)) {
      x = mod(x * I_SQRT_M1, P);
    } else {
      return null;
    }
  }
  if (x === 0n && sign === 1n) return null;
  if ((x & 1n) !== sign) x = mod(P - x, P);

  return { x, y, z: 1n, t: mod(x * y, P) };
}

/**
 * Strictly verify an Ed25519 signature per RFC 8032.
 * Rejects non-canonical S (>= L), invalid point encodings, and low-order public keys.
 */
export function verifyEd25519Signature(
  message: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  if (signature.length !== 64 || publicKey.length !== 32) return false;

  const A = decodePoint(publicKey);
  if (!A) return false;
  // Reject small-order public keys (A * 8 == identity).
  const a8 = pointMul(8n, A);
  if (pointEqual(a8, IDENTITY)) return false;

  const rBytes = signature.subarray(0, 32);
  const sBytes = signature.subarray(32, 64);
  const R = decodePoint(rBytes);
  if (!R) return false;

  const S = bytesToLeBigInt(sBytes);
  if (S >= L) return false;

  const hashInput = new Uint8Array(64 + message.length);
  hashInput.set(rBytes, 0);
  hashInput.set(publicKey, 32);
  hashInput.set(message, 64);

  const h = bytesToLeBigInt(sha512(hashInput)) % L;
  const lhs = pointMul(S, BASE);
  const rhs = pointAdd(R, pointMul(h, A));
  return pointEqual(lhs, rhs);
}
