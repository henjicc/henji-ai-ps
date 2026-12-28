// Minimal WinterCG / Web API polyfill layer for running Henji AI's headless TS host runtime
// inside the embedded QuickJS-NG engine with direct Go-native I/O bridges (net/http,
// WebSocket, Go image.Decode/resize, OS secrets/FS/PS bridge).

export interface NativeHostBridge {
  log: (level: string, msg: string) => void;
  nowMs: () => number;
  setTimer: (id: number, delayMs: number, repeat: boolean) => void;
  clearTimer: (id: number) => void;
  randomBytesBase64: (n: number) => string;
  desktopCall: (reqId: number, method: string, argsJson: string) => void;
  postToUI: (msgJson: string) => void;
  fetchStart: (
    reqId: number,
    specJson: string,
    bodyBytes?: Uint8Array | null,
  ) => void;
  fetchAbort: (reqId: number) => void;
  wsConnect: (wsId: number, url: string, protocolsJson: string) => void;
  wsSend: (wsId: number, data: string, isBinary: boolean) => void;
  wsClose: (wsId: number, code: number, reason: string) => void;
  decodeImage: (
    reqId: number,
    data: Uint8Array | string,
    mimeType: string,
    maxEdge: number,
  ) => void;
  encodePng?: (
    pixels: Uint8Array,
    width: number,
    height: number,
    channels: number,
    level: number,
  ) => Uint8Array | null;
  encodeJpeg?: (
    pixels: Uint8Array,
    width: number,
    height: number,
    channels: number,
    quality: number,
  ) => Uint8Array | null;
  decodePng?: (bytes: Uint8Array, maxEdge?: number) => Uint8Array | null;
  boxDownscaleRgba?: (
    rgba: Uint8Array,
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
  ) => Uint8Array | null;
  convertSrgbPng?: (
    pngBytes: Uint8Array,
    targetProfileName: string,
  ) => Uint8Array | null;
  sha256Hex?: (bytes: Uint8Array) => string;
  outpaintMirrorBlur?: (
    rgba: Uint8Array,
    width: number,
    height: number,
    vL: number,
    vT: number,
    vR: number,
    vB: number,
  ) => Uint8Array | null;
  upscaleMask?: (
    mask: Uint8Array,
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
  ) => Uint8Array | null;
  inspectImage?: (bytes: Uint8Array, mimeHint?: string) => string | null;
  runPrePlacement?: (
    reqId: number,
    metaJson: string,
    imageBytes: Uint8Array,
    refData: Uint8Array,
    refValidMask: Uint8Array | null,
  ) => void;
  fsReadBinary?: (reqId: number, path: string) => void;
  fsWriteBinary?: (
    reqId: number,
    path: string,
    bytes: Uint8Array,
    append: boolean,
  ) => void;
  psCapturePixels?: (reqId: number, reqJson: string) => void;
  restoreCanvasPixels?: (
    raw: ArrayBufferView,
    metaJson: string,
  ) => Uint8Array | null;
  psPlaceCompound?: (
    reqId: number,
    reqJson: string,
    imageBytes: Uint8Array | null,
    maskBytes: Uint8Array | null,
  ) => void;
  psPutMask?: (
    reqId: number,
    isLayerMask: boolean,
    reqJson: string,
    maskBytes: Uint8Array,
  ) => void;
  bytesToBase64?: (bytes: Uint8Array) => string;
  base64ToBytes?: (b64: string, maxBytes?: number) => Uint8Array;
  utf8Encode?: (str: string) => Uint8Array;
  utf8Decode?: (bytes: Uint8Array) => string;
  notifyBoot: (ok: boolean, errMsg: string) => void;
  notifyFlushDone: (reqId: number, ok: boolean) => void;
}

export interface HeadlessHostEvents {
  fireTimer: (id: number) => void;
  resolveDesktopCall: (reqId: number, ok: boolean, payloadJson: string) => void;
  onFetchHead: (
    reqId: number,
    status: number,
    statusText: string,
    finalUrl: string,
    headersJson: string,
  ) => void;
  onFetchChunk: (reqId: number, chunkBase64: string) => void;
  onFetchChunkRaw: (reqId: number, chunk: Uint8Array) => void;
  onFetchEnd: (reqId: number, errMsg: string, errCode: string) => void;
  onWsOpen: (wsId: number, protocol: string) => void;
  onWsMessage: (wsId: number, payload: string, isBinary: boolean) => void;
  onWsError: (wsId: number, message: string) => void;
  onWsClose: (wsId: number, code: number, reason: string) => void;
  onDecodeImageDone: (reqId: number, ok: boolean, payloadJson: string) => void;
  onDecodeImageDoneRaw: (
    reqId: number,
    ok: boolean,
    width: number,
    height: number,
    sourceWidth: number,
    sourceHeight: number,
    rgba: Uint8Array | null,
  ) => void;
  onPrePlaceDoneRaw: (
    reqId: number,
    ok: boolean,
    planJson: string,
    overrideBytes: Uint8Array | null,
    autoMaskBytes: Uint8Array | null,
  ) => void;
  onBinaryCallDoneRaw: (
    reqId: number,
    ok: boolean,
    metaOrErr: string,
    rawBytes: Uint8Array | null,
  ) => void;
  onUIMessage: (msgJson: string) => void;
  onPsStatus: (statusJson: string) => void;
  onPsEvent: (eventJson: string) => void;
  flushPersistence: (reqId: number) => void;
}

export interface DecodedNativeImage {
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  rgba: Uint8Array;
}

export interface HeadlessBlobEntry {
  bytes: Uint8Array;
  type: string;
}

export interface HeadlessRuntimeEnv {
  blobStore: Map<string, HeadlessBlobEntry>;
  dispatchDesktopCall: <T = unknown>(
    method: string,
    ...args: unknown[]
  ) => Promise<T>;
  decodeImageNative: (
    bytes: Uint8Array,
    mimeType: string,
    maxEdge?: number,
  ) => Promise<DecodedNativeImage | null>;
  setTheme: (theme?: string) => void;
  setUIMessageHandler: (fn: (msg: unknown) => void) => void;
  setPsStatusHandler: (fn: (status: unknown) => void) => void;
  setPsEventHandler: (fn: (event: unknown) => void) => void;
  setFlushHandler: (fn: () => Promise<void>) => void;
}

export interface NativePrePlaceResult {
  planJson: string;
  overrideBytes: Uint8Array | null;
  autoMaskBytes: Uint8Array | null;
}

export interface NativeBinaryFsBridge {
  readBinary: (path: string) => Promise<Uint8Array>;
  writeBinary: (
    path: string,
    bytes: Uint8Array,
    append?: boolean,
  ) => Promise<void>;
}

export interface NativePsCaptureRawResult {
  metaJson: string;
  bytes: Uint8Array;
}

declare global {
  var __NATIVE__: NativeHostBridge;
  var __HOST_EVENTS__: HeadlessHostEvents;
  var __HENJI_BLOB_STORE__: Map<string, HeadlessBlobEntry> | undefined;
  var __HENJI_NATIVE_PREPLACE__:
    | ((
        metaJson: string,
        imageBytes: Uint8Array,
        refData: Uint8Array,
        refValidMask?: Uint8Array | null,
      ) => Promise<NativePrePlaceResult | null>)
    | undefined;
  var __HENJI_NATIVE_FS__: NativeBinaryFsBridge | undefined;
  var __HENJI_NATIVE_PS_CAPTURE__:
    | ((reqJson: string) => Promise<NativePsCaptureRawResult>)
    | undefined;
  var __HENJI_NATIVE_PS_PLACE__:
    | ((
        reqJson: string,
        imageBytes: Uint8Array | null,
        maskBytes?: Uint8Array | null,
      ) => Promise<string>)
    | undefined;
  var __HENJI_NATIVE_PS_PUT_MASK__:
    | ((
        isLayerMask: boolean,
        reqJson: string,
        maskBytes: Uint8Array,
      ) => Promise<string>)
    | undefined;
}

const B64_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = new Uint8Array(256);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return "";
  const nativeFn = globalThis.__NATIVE__?.bytesToBase64;
  if (typeof nativeFn === "function") {
    return nativeFn(bytes);
  }
  const chunks: string[] = [];
  const step = 3 * 4096;
  for (let start = 0; start < len; start += step) {
    const end = Math.min(len, start + step);
    let out = "";
    for (let i = start; i < end; i += 3) {
      const a = bytes[i];
      const b = i + 1 < len ? bytes[i + 1] : 0;
      const c = i + 2 < len ? bytes[i + 2] : 0;
      const triple = (a << 16) | (b << 8) | c;
      out +=
        B64_CHARS[(triple >> 18) & 63] +
        B64_CHARS[(triple >> 12) & 63] +
        (i + 1 < len ? B64_CHARS[(triple >> 6) & 63] : "=") +
        (i + 2 < len ? B64_CHARS[triple & 63] : "=");
    }
    chunks.push(out);
  }
  return chunks.join("");
}

export function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const nativeFn = globalThis.__NATIVE__?.base64ToBytes;
  if (typeof nativeFn === "function") {
    try {
      return nativeFn(b64);
    } catch {
      // Fall through to lenient pure-JS decoder below if input has non-standard characters.
    }
  }
  const clean = b64.replace(/[\r\n\s]+/g, "");
  if (!clean) return new Uint8Array(0);
  let pad = 0;
  if (clean.endsWith("==")) pad = 2;
  else if (clean.endsWith("=")) pad = 1;
  const outLen = Math.max(0, ((clean.length * 3) >> 2) - pad);
  const out = new Uint8Array(outLen);
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64_LOOKUP[clean.charCodeAt(i)] ?? 0;
    const b = B64_LOOKUP[clean.charCodeAt(i + 1)] ?? 0;
    const c = B64_LOOKUP[clean.charCodeAt(i + 2)] ?? 0;
    const d = B64_LOOKUP[clean.charCodeAt(i + 3)] ?? 0;
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    if (o < outLen) out[o++] = (triple >> 16) & 255;
    if (o < outLen) out[o++] = (triple >> 8) & 255;
    if (o < outLen) out[o++] = triple & 255;
  }
  return out;
}

export function utf8Encode(str: string): Uint8Array {
  if (str.length === 0) return new Uint8Array(0);
  const nativeFn = globalThis.__NATIVE__?.utf8Encode;
  if (typeof nativeFn === "function") {
    return nativeFn(str);
  }
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(
        0xe0 | (cp >> 12),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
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

export function utf8Decode(bytes: Uint8Array, pending?: number[]): string {
  const buf =
    pending && pending.length > 0
      ? new Uint8Array([...pending, ...bytes])
      : bytes;
  if (pending) pending.length = 0;
  if (buf.length === 0) return "";
  if (!pending) {
    const nativeFn = globalThis.__NATIVE__?.utf8Decode;
    if (typeof nativeFn === "function") {
      return nativeFn(buf);
    }
  }
  let out = "";
  let i = 0;
  const len = buf.length;
  while (i < len) {
    const b0 = buf[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i++;
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i + 1 >= len) {
        if (pending) {
          for (let k = i; k < len; k++) pending.push(buf[k]);
          break;
        }
        out += "\ufffd";
        i++;
        continue;
      }
      const cp = ((b0 & 0x1f) << 6) | (buf[i + 1] & 0x3f);
      out += String.fromCharCode(cp);
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 2 >= len) {
        if (pending) {
          for (let k = i; k < len; k++) pending.push(buf[k]);
          break;
        }
        out += "\ufffd";
        i++;
        continue;
      }
      const cp =
        ((b0 & 0x0f) << 12) | ((buf[i + 1] & 0x3f) << 6) | (buf[i + 2] & 0x3f);
      out += String.fromCharCode(cp);
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0) {
      if (i + 3 >= len) {
        if (pending) {
          for (let k = i; k < len; k++) pending.push(buf[k]);
          break;
        }
        out += "\ufffd";
        i++;
        continue;
      }
      const cp =
        ((b0 & 0x07) << 18) |
        ((buf[i + 1] & 0x3f) << 12) |
        ((buf[i + 2] & 0x3f) << 6) |
        (buf[i + 3] & 0x3f);
      const u = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (u >> 10), 0xdc00 + (u & 0x3ff));
      i += 4;
    } else {
      out += "\ufffd";
      i++;
    }
  }
  return out;
}

const THEME_PALETTES: Record<
  "darkest" | "dark" | "medium" | "light",
  {
    bg: string;
    bgHover: string;
    bgGroup: string;
    widgetBg: string;
    text: string;
    textSec: string;
    border: string;
  }
> = {
  darkest: {
    bg: "#323232",
    bgHover: "#3e3e3e",
    bgGroup: "#262626",
    widgetBg: "#1c1c1c",
    text: "#e6e6e6",
    textSec: "#a8a8a8",
    border: "#444444",
  },
  dark: {
    bg: "#535353",
    bgHover: "#606060",
    bgGroup: "#424242",
    widgetBg: "#3d3d3d",
    text: "#e8e8e8",
    textSec: "#bdbdbd",
    border: "#636363",
  },
  medium: {
    bg: "#b8b8b8",
    bgHover: "#a8a8a8",
    bgGroup: "#a6a6a6",
    widgetBg: "#c8c8c8",
    text: "#222222",
    textSec: "#464646",
    border: "#929292",
  },
  light: {
    bg: "#f0f0f0",
    bgHover: "#e2e2e2",
    bgGroup: "#e0e0e0",
    widgetBg: "#ffffff",
    text: "#1f1f1f",
    textSec: "#5c5c5c",
    border: "#cccccc",
  },
};

export function installHeadlessPolyfills(
  targetGlobal: Record<string, unknown> = globalThis as unknown as Record<
    string,
    unknown
  >,
  nativeOverride?: NativeHostBridge,
): HeadlessRuntimeEnv {
  const g = targetGlobal;
  const native = nativeOverride ?? globalThis.__NATIVE__;

  // 1. Console
  const formatArgs = (args: unknown[]) =>
    args
      .map((a) => {
        if (typeof a === "string") return a;
        if (a instanceof Error) return a.stack || a.message;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(" ");

  g.console = {
    log: (...args: unknown[]) => native.log("INFO", formatArgs(args)),
    info: (...args: unknown[]) => native.log("INFO", formatArgs(args)),
    warn: (...args: unknown[]) => native.log("WARN", formatArgs(args)),
    error: (...args: unknown[]) => native.log("ERROR", formatArgs(args)),
    debug: (...args: unknown[]) => native.log("DEBUG", formatArgs(args)),
  };

  // 2. Performance & queueMicrotask
  g.performance = { now: () => native.nowMs() };
  if (typeof g.queueMicrotask !== "function") {
    g.queueMicrotask = (fn: () => void) => {
      void Promise.resolve().then(fn);
    };
  }

  // 3. Timers
  let nextTimerId = 1;
  const timers = new Map<
    number,
    { fn: (...args: unknown[]) => void; args: unknown[]; repeat: boolean }
  >();

  const setTimerImpl = (
    repeat: boolean,
    fn: (...args: unknown[]) => void,
    ms = 0,
    ...args: unknown[]
  ): number => {
    const id = nextTimerId++;
    const delay = Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0;
    timers.set(id, { fn, args, repeat });
    native.setTimer(id, delay, repeat);
    return id;
  };
  const clearTimerImpl = (id?: number) => {
    if (typeof id !== "number") return;
    if (timers.delete(id)) {
      native.clearTimer(id);
    }
  };
  g.setTimeout = (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) =>
    setTimerImpl(false, fn, ms, ...a);
  g.clearTimeout = clearTimerImpl;
  g.setInterval = (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) =>
    setTimerImpl(true, fn, ms, ...a);
  g.clearInterval = clearTimerImpl;

  // 4. Base64 & TextEncoder/TextDecoder
  g.btoa = (str: string) => {
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i) & 0xff;
    return bytesToBase64(bytes);
  };
  g.atob = (b64: string) => {
    const bytes = base64ToBytes(b64);
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  };

  class PolyTextEncoder {
    readonly encoding = "utf-8";
    encode(input = ""): Uint8Array {
      return utf8Encode(String(input));
    }
    encodeInto(source: string, dest: Uint8Array) {
      const encoded = utf8Encode(source);
      const written = Math.min(encoded.length, dest.length);
      dest.set(encoded.subarray(0, written));
      return { read: source.length, written };
    }
  }
  class PolyTextDecoder {
    readonly encoding: string;
    readonly fatal: boolean;
    readonly ignoreBOM: boolean;
    private pending: number[] = [];
    constructor(
      label = "utf-8",
      opts?: { fatal?: boolean; ignoreBOM?: boolean },
    ) {
      this.encoding = label.toLowerCase();
      this.fatal = Boolean(opts?.fatal);
      this.ignoreBOM = Boolean(opts?.ignoreBOM);
    }
    decode(
      input?: ArrayBufferView | ArrayBuffer | null,
      options?: { stream?: boolean },
    ): string {
      const bytes = !input
        ? new Uint8Array(0)
        : input instanceof Uint8Array
          ? input
          : ArrayBuffer.isView(input)
            ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
            : new Uint8Array(input);
      if (options?.stream) {
        return utf8Decode(bytes, this.pending);
      }
      const combined =
        this.pending.length > 0
          ? new Uint8Array([...this.pending, ...bytes])
          : bytes;
      this.pending.length = 0;
      return utf8Decode(combined);
    }
  }
  g.TextEncoder = PolyTextEncoder;
  g.TextDecoder = PolyTextDecoder;

  // 5. Crypto
  g.crypto = {
    getRandomValues<T extends ArrayBufferView>(arr: T): T {
      const bytes = base64ToBytes(native.randomBytesBase64(arr.byteLength));
      new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength).set(
        bytes.subarray(0, arr.byteLength),
      );
      return arr;
    },
    randomUUID(): string {
      const b = base64ToBytes(native.randomBytesBase64(16));
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
  };

  // 6. DOMException, Event, EventTarget, AbortSignal, AbortController
  class PolyDOMException extends Error {
    constructor(message = "", name = "Error") {
      super(message);
      this.name = name;
    }
  }
  g.DOMException = PolyDOMException;

  class PolyEvent {
    readonly type: string;
    target: unknown = null;
    currentTarget: unknown = null;
    constructor(type: string) {
      this.type = type;
    }
  }
  g.Event = PolyEvent;

  class PolyEventTarget {
    private _listeners = new Map<
      string,
      Array<{ fn: (ev: unknown) => void; once: boolean }>
    >();
    addEventListener(
      type: string,
      fn: ((ev: unknown) => void) | null,
      opts?: boolean | { once?: boolean },
    ) {
      if (!fn) return;
      let list = this._listeners.get(type);
      if (!list) {
        list = [];
        this._listeners.set(type, list);
      }
      const once = typeof opts === "object" && Boolean(opts?.once);
      if (!list.some((l) => l.fn === fn)) {
        list.push({ fn, once });
      }
    }
    removeEventListener(type: string, fn: ((ev: unknown) => void) | null) {
      const list = this._listeners.get(type);
      if (!list || !fn) return;
      const idx = list.findIndex((l) => l.fn === fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(ev: PolyEvent): boolean {
      ev.target = this;
      ev.currentTarget = this;
      const list = this._listeners.get(ev.type);
      if (list) {
        for (const item of [...list]) {
          if (item.once) this.removeEventListener(ev.type, item.fn);
          item.fn(ev);
        }
      }
      return true;
    }
  }
  g.EventTarget = PolyEventTarget;

  class PolyAbortSignal extends PolyEventTarget {
    aborted = false;
    reason: unknown = undefined;
    onabort: ((ev: unknown) => void) | null = null;
    throwIfAborted() {
      if (this.aborted) throw this.reason;
    }
    _triggerAbort(reason?: unknown) {
      if (this.aborted) return;
      this.aborted = true;
      this.reason =
        reason !== undefined
          ? reason
          : new PolyDOMException("The operation was aborted.", "AbortError");
      const ev = new PolyEvent("abort");
      if (typeof this.onabort === "function") this.onabort(ev);
      this.dispatchEvent(ev);
    }
    static abort(reason?: unknown): PolyAbortSignal {
      const s = new PolyAbortSignal();
      s._triggerAbort(reason);
      return s;
    }
    static timeout(ms: number): PolyAbortSignal {
      const c = new PolyAbortController();
      (g.setTimeout as typeof setTimeout)(() => {
        c.abort(
          new PolyDOMException("The operation timed out.", "TimeoutError"),
        );
      }, ms);
      return c.signal;
    }
    static any(signals: PolyAbortSignal[]): PolyAbortSignal {
      const out = new PolyAbortSignal();
      for (const sig of signals) {
        if (!sig) continue;
        if (sig.aborted) {
          out._triggerAbort(sig.reason);
          return out;
        }
        sig.addEventListener("abort", () => out._triggerAbort(sig.reason), {
          once: true,
        });
      }
      return out;
    }
  }
  class PolyAbortController {
    readonly signal = new PolyAbortSignal();
    abort(reason?: unknown) {
      this.signal._triggerAbort(reason);
    }
  }
  g.AbortSignal = PolyAbortSignal;
  g.AbortController = PolyAbortController;

  // 7. URL & URLSearchParams + in-memory Blob store (exposed to C hqjs_read_blob)
  const blobStore = new Map<string, HeadlessBlobEntry>();
  g.__HENJI_BLOB_STORE__ = blobStore;
  let nextBlobId = 1;

  class PolyURLSearchParams {
    private entriesList: Array<[string, string]> = [];
    constructor(
      init?:
        | string
        | Record<string, string>
        | Array<[string, string]>
        | PolyURLSearchParams,
    ) {
      if (!init) return;
      if (typeof init === "string") {
        const raw = init.startsWith("?") ? init.slice(1) : init;
        if (!raw) return;
        for (const pair of raw.split("&")) {
          if (!pair) continue;
          const eq = pair.indexOf("=");
          const k = eq >= 0 ? pair.slice(0, eq) : pair;
          const v = eq >= 0 ? pair.slice(eq + 1) : "";
          this.entriesList.push([
            decodeURIComponent(k.replace(/\+/g, " ")),
            decodeURIComponent(v.replace(/\+/g, " ")),
          ]);
        }
      } else if (init instanceof PolyURLSearchParams) {
        this.entriesList = init.entriesList.map(([k, v]) => [k, v]);
      } else if (Array.isArray(init)) {
        for (const [k, v] of init) {
          this.entriesList.push([String(k), String(v)]);
        }
      } else if (typeof init === "object") {
        for (const [k, v] of Object.entries(init)) {
          this.entriesList.push([k, String(v)]);
        }
      }
    }
    append(name: string, value: string) {
      this.entriesList.push([String(name), String(value)]);
    }
    set(name: string, value: string) {
      const k = String(name);
      const v = String(value);
      let kept = false;
      this.entriesList = this.entriesList.filter(([ek]) => {
        if (ek !== k) return true;
        if (!kept) {
          kept = true;
          return true;
        }
        return false;
      });
      const idx = this.entriesList.findIndex(([ek]) => ek === k);
      if (idx >= 0) this.entriesList[idx][1] = v;
      else this.entriesList.push([k, v]);
    }
    get(name: string): string | null {
      const hit = this.entriesList.find(([k]) => k === name);
      return hit ? hit[1] : null;
    }
    getAll(name: string): string[] {
      return this.entriesList.filter(([k]) => k === name).map(([, v]) => v);
    }
    has(name: string): boolean {
      return this.entriesList.some(([k]) => k === name);
    }
    delete(name: string) {
      this.entriesList = this.entriesList.filter(([k]) => k !== name);
    }
    forEach(cb: (value: string, key: string) => void) {
      for (const [k, v] of this.entriesList) cb(v, k);
    }
    *entries(): IterableIterator<[string, string]> {
      for (const pair of this.entriesList) yield pair;
    }
    *keys(): IterableIterator<string> {
      for (const [k] of this.entriesList) yield k;
    }
    *values(): IterableIterator<string> {
      for (const [, v] of this.entriesList) yield v;
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    toString(): string {
      return this.entriesList
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join("&");
    }
  }
  g.URLSearchParams = PolyURLSearchParams;

  class PolyURL {
    protocol = "";
    username = "";
    password = "";
    hostname = "";
    port = "";
    pathname = "/";
    hash = "";
    readonly searchParams: PolyURLSearchParams;

    constructor(input: string | PolyURL, base?: string | PolyURL) {
      let raw = String(input).trim();
      const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(raw);
      if (!schemeMatch && base !== undefined) {
        const b = base instanceof PolyURL ? base : new PolyURL(String(base));
        if (raw.startsWith("//")) {
          raw = `${b.protocol}${raw}`;
        } else if (raw.startsWith("/")) {
          raw = `${b.origin}${raw}`;
        } else {
          const dir = b.pathname.replace(/[^/]*$/, "");
          raw = `${b.origin}${dir}${raw}`;
        }
      }
      const m =
        /^([a-zA-Z][a-zA-Z0-9+.-]*):(?:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^:/?#]*)(?::(\d+))?)?([^?#]*)(\?[^#]*)?(#.*)?$/.exec(
          raw,
        );
      if (!m) {
        throw new TypeError(`Invalid URL: ${input}`);
      }
      this.protocol = m[1].toLowerCase() + ":";
      this.username = m[2] ?? "";
      this.password = m[3] ?? "";
      this.hostname = (m[4] ?? "").toLowerCase();
      this.port = m[5] ?? "";
      this.pathname = m[6] || (this.hostname ? "/" : "");
      this.searchParams = new PolyURLSearchParams(m[7] ?? "");
      this.hash = m[8] ?? "";
    }
    get host(): string {
      return this.port ? `${this.hostname}:${this.port}` : this.hostname;
    }
    get origin(): string {
      if (
        this.protocol === "http:" ||
        this.protocol === "https:" ||
        this.protocol === "ws:" ||
        this.protocol === "wss:"
      ) {
        return `${this.protocol}//${this.host}`;
      }
      return "null";
    }
    get search(): string {
      const s = this.searchParams.toString();
      return s ? `?${s}` : "";
    }
    set search(v: string) {
      const next = new PolyURLSearchParams(v);
      for (const k of Array.from(this.searchParams.keys())) {
        this.searchParams.delete(k);
      }
      next.forEach((val, key) => this.searchParams.append(key, val));
    }
    get href(): string {
      const auth = this.username
        ? `${this.username}${this.password ? `:${this.password}` : ""}@`
        : "";
      const authority = this.hostname ? `//${auth}${this.host}` : "";
      return `${this.protocol}${authority}${this.pathname}${this.search}${this.hash}`;
    }
    toString(): string {
      return this.href;
    }
    toJSON(): string {
      return this.href;
    }
    static createObjectURL(blob: PolyBlob): string {
      const id = `blob:henji/${nextBlobId++}`;
      blobStore.set(id, { bytes: blob._bytes, type: blob.type });
      return id;
    }
    static revokeObjectURL(url: string): void {
      blobStore.delete(url);
    }
  }
  g.URL = PolyURL;

  // 8. Blob, File, FormData, Headers
  function concatUint8(parts: Uint8Array[]): Uint8Array {
    let total = 0;
    for (const p of parts) total += p.byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return out;
  }

  class PolyBlob {
    readonly _bytes: Uint8Array;
    readonly type: string;
    constructor(parts: unknown[] = [], options?: { type?: string }) {
      const chunks: Uint8Array[] = [];
      for (const part of parts) {
        if (part instanceof PolyBlob) chunks.push(part._bytes);
        else if (part instanceof Uint8Array) chunks.push(part);
        else if (ArrayBuffer.isView(part)) {
          chunks.push(
            new Uint8Array(part.buffer, part.byteOffset, part.byteLength),
          );
        } else if (part instanceof ArrayBuffer) {
          chunks.push(new Uint8Array(part));
        } else {
          chunks.push(utf8Encode(String(part)));
        }
      }
      this._bytes = concatUint8(chunks);
      this.type = (options?.type ?? "").toLowerCase();
    }
    get size(): number {
      return this._bytes.byteLength;
    }
    async arrayBuffer(): Promise<ArrayBuffer> {
      return this._bytes.slice().buffer;
    }
    async bytes(): Promise<Uint8Array> {
      return this._bytes.slice();
    }
    async text(): Promise<string> {
      return utf8Decode(this._bytes);
    }
    slice(start = 0, end = this._bytes.length, contentType = ""): PolyBlob {
      return new PolyBlob([this._bytes.slice(start, end)], {
        type: contentType,
      });
    }
    stream(): PolyReadableStream<Uint8Array> {
      const data = this._bytes;
      return new PolyReadableStream<Uint8Array>({
        start(controller) {
          if (data.byteLength > 0) controller.enqueue(data);
          controller.close();
        },
      });
    }
  }
  class PolyFile extends PolyBlob {
    readonly name: string;
    readonly lastModified: number;
    constructor(
      parts: unknown[],
      name: string,
      options?: { type?: string; lastModified?: number },
    ) {
      super(parts, options);
      this.name = String(name);
      this.lastModified = options?.lastModified ?? Date.now();
    }
  }
  g.Blob = PolyBlob;
  g.File = PolyFile;

  class PolyFormData {
    private _entries: Array<[string, string | PolyFile]> = [];
    append(name: string, value: string | PolyBlob, filename?: string) {
      if (value instanceof PolyBlob) {
        const fname =
          filename !== undefined
            ? String(filename)
            : value instanceof PolyFile
              ? value.name
              : "blob";
        const file =
          value instanceof PolyFile && filename === undefined
            ? value
            : new PolyFile([value._bytes], fname, { type: value.type });
        this._entries.push([String(name), file]);
      } else {
        this._entries.push([String(name), String(value)]);
      }
    }
    set(name: string, value: string | PolyBlob, filename?: string) {
      this.delete(name);
      this.append(name, value, filename);
    }
    get(name: string): string | PolyFile | null {
      const hit = this._entries.find(([k]) => k === name);
      return hit ? hit[1] : null;
    }
    getAll(name: string): Array<string | PolyFile> {
      return this._entries.filter(([k]) => k === name).map(([, v]) => v);
    }
    has(name: string): boolean {
      return this._entries.some(([k]) => k === name);
    }
    delete(name: string) {
      this._entries = this._entries.filter(([k]) => k !== name);
    }
    forEach(cb: (value: string | PolyFile, key: string) => void) {
      for (const [k, v] of this._entries) cb(v, k);
    }
    *entries(): IterableIterator<[string, string | PolyFile]> {
      for (const pair of this._entries) yield pair;
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    _encodeMultipart(): { contentType: string; bytes: Uint8Array } {
      const boundary = `----HenjiForm${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
      const chunks: Uint8Array[] = [];
      for (const [name, value] of this._entries) {
        const safeName = name.replace(/"/g, "%22");
        if (typeof value === "string") {
          chunks.push(
            utf8Encode(
              `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n${value}\r\n`,
            ),
          );
        } else {
          const safeFile = value.name.replace(/"/g, "%22");
          const mime = value.type || "application/octet-stream";
          chunks.push(
            utf8Encode(
              `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"; filename="${safeFile}"\r\nContent-Type: ${mime}\r\n\r\n`,
            ),
          );
          chunks.push(value._bytes, utf8Encode("\r\n"));
        }
      }
      chunks.push(utf8Encode(`--${boundary}--\r\n`));
      return {
        contentType: `multipart/form-data; boundary=${boundary}`,
        bytes: concatUint8(chunks),
      };
    }
  }
  g.FormData = PolyFormData;

  class PolyHeaders {
    private map = new Map<string, string>();
    constructor(
      init?:
        | PolyHeaders
        | Record<string, string>
        | Array<[string, string]>,
    ) {
      if (!init) return;
      if (init instanceof PolyHeaders) {
        init.forEach((v, k) => this.append(k, v));
      } else if (Array.isArray(init)) {
        for (const [k, v] of init) this.append(k, v);
      } else if (typeof init === "object") {
        for (const [k, v] of Object.entries(init)) {
          if (v !== undefined) this.set(k, String(v));
        }
      }
    }
    append(name: string, value: string) {
      const k = name.toLowerCase();
      const prev = this.map.get(k);
      this.map.set(k, prev ? `${prev}, ${value}` : String(value));
    }
    set(name: string, value: string) {
      this.map.set(name.toLowerCase(), String(value));
    }
    get(name: string): string | null {
      return this.map.get(name.toLowerCase()) ?? null;
    }
    has(name: string): boolean {
      return this.map.has(name.toLowerCase());
    }
    delete(name: string) {
      this.map.delete(name.toLowerCase());
    }
    forEach(cb: (value: string, key: string) => void) {
      for (const [k, v] of this.map) cb(v, k);
    }
    *entries(): IterableIterator<[string, string]> {
      for (const pair of this.map.entries()) yield pair;
    }
    *keys(): IterableIterator<string> {
      for (const k of this.map.keys()) yield k;
    }
    *values(): IterableIterator<string> {
      for (const v of this.map.values()) yield v;
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    toRecord(): Record<string, string> {
      const out: Record<string, string> = {};
      for (const [k, v] of this.map) out[k] = v;
      return out;
    }
  }
  g.Headers = PolyHeaders;

  // 9. ReadableStream, TransformStream, TextDecoderStream
  interface UnderlyingSource<T> {
    start?: (controller: {
      enqueue: (chunk: T) => void;
      close: () => void;
      error: (err: unknown) => void;
    }) => void | Promise<void>;
    pull?: (controller: {
      enqueue: (chunk: T) => void;
      close: () => void;
      error: (err: unknown) => void;
    }) => void | Promise<void>;
    cancel?: (reason?: unknown) => void | Promise<void>;
  }

  class PolyReadableStream<T = Uint8Array> {
    private queue: T[] = [];
    private waiters: Array<{
      resolve: (v: { value: T | undefined; done: boolean }) => void;
      reject: (e: unknown) => void;
    }> = [];
    private closed = false;
    private errored = false;
    private errVal: unknown = undefined;
    private cancelFn?: (reason?: unknown) => void | Promise<void>;
    private pullFn?: UnderlyingSource<T>["pull"];
    locked = false;

    readonly _controller = {
      enqueue: (chunk: T) => {
        if (this.closed || this.errored) return;
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve({ value: chunk, done: false });
        else this.queue.push(chunk);
      },
      close: () => {
        if (this.closed || this.errored) return;
        this.closed = true;
        while (this.waiters.length > 0) {
          this.waiters.shift()!.resolve({ value: undefined, done: true });
        }
      },
      error: (err: unknown) => {
        if (this.closed || this.errored) return;
        this.errored = true;
        this.errVal = err;
        while (this.waiters.length > 0) {
          this.waiters.shift()!.reject(err);
        }
      },
    };

    constructor(source?: UnderlyingSource<T>) {
      this.cancelFn = source?.cancel;
      this.pullFn = source?.pull;
      if (source?.start) {
        try {
          const res = source.start(this._controller);
          if (res && typeof (res as Promise<void>).catch === "function") {
            (res as Promise<void>).catch((e) => this._controller.error(e));
          }
        } catch (e) {
          this._controller.error(e);
        }
      }
    }

    private _readNext(): Promise<{ value: T | undefined; done: boolean }> {
      if (this.queue.length > 0) {
        return Promise.resolve({ value: this.queue.shift()!, done: false });
      }
      if (this.errored) return Promise.reject(this.errVal);
      if (this.closed) return Promise.resolve({ value: undefined, done: true });
      if (this.pullFn) {
        try {
          const res = this.pullFn(this._controller);
          if (res && typeof (res as Promise<void>).catch === "function") {
            (res as Promise<void>).catch((e) => this._controller.error(e));
          }
        } catch (e) {
          this._controller.error(e);
        }
        if (this.queue.length > 0) {
          return Promise.resolve({ value: this.queue.shift()!, done: false });
        }
        if (this.errored) return Promise.reject(this.errVal);
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
      }
      return new Promise((resolve, reject) => {
        this.waiters.push({ resolve, reject });
      });
    }

    getReader() {
      if (this.locked) throw new TypeError("ReadableStream is locked");
      this.locked = true;
      let released = false;
      return {
        read: () =>
          released
            ? Promise.reject(new TypeError("Reader has been released"))
            : this._readNext(),
        cancel: async (reason?: unknown) => {
          released = true;
          this.locked = false;
          await this.cancel(reason);
        },
        releaseLock: () => {
          released = true;
          this.locked = false;
        },
      };
    }

    async cancel(reason?: unknown): Promise<void> {
      this._controller.close();
      await this.cancelFn?.(reason);
    }

    pipeThrough<R>(transform: {
      readable: PolyReadableStream<R>;
      writable: {
        getWriter: () => {
          write: (chunk: T) => Promise<void>;
          close: () => Promise<void>;
          abort: (err: unknown) => Promise<void>;
        };
      };
    }): PolyReadableStream<R> {
      const reader = this.getReader();
      const writer = transform.writable.getWriter();
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) {
              await writer.close();
              break;
            }
            await writer.write(value as T);
          }
        } catch (err) {
          await writer.abort(err);
        }
      })();
      return transform.readable;
    }

    async *[Symbol.asyncIterator](): AsyncIterableIterator<T> {
      const reader = this.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          yield value as T;
        }
      } finally {
        reader.releaseLock();
      }
    }
  }
  g.ReadableStream = PolyReadableStream;

  class PolyTransformStream<I = unknown, O = unknown> {
    readonly readable: PolyReadableStream<O>;
    readonly writable: {
      getWriter: () => {
        write: (chunk: I) => Promise<void>;
        close: () => Promise<void>;
        abort: (err: unknown) => Promise<void>;
      };
    };
    constructor(transformer?: {
      start?: (controller: PolyReadableStream<O>["_controller"]) => void;
      transform?: (
        chunk: I,
        controller: PolyReadableStream<O>["_controller"],
      ) => void | Promise<void>;
      flush?: (
        controller: PolyReadableStream<O>["_controller"],
      ) => void | Promise<void>;
    }) {
      const readable = new PolyReadableStream<O>();
      this.readable = readable;
      const ctrl = readable._controller;
      transformer?.start?.(ctrl);
      this.writable = {
        getWriter: () => ({
          write: async (chunk: I) => {
            if (transformer?.transform) {
              await transformer.transform(chunk, ctrl);
            } else {
              ctrl.enqueue(chunk as unknown as O);
            }
          },
          close: async () => {
            if (transformer?.flush) {
              await transformer.flush(ctrl);
            }
            ctrl.close();
          },
          abort: async (err: unknown) => {
            ctrl.error(err);
          },
        }),
      };
    }
  }
  g.TransformStream = PolyTransformStream;

  class PolyTextDecoderStream extends PolyTransformStream<Uint8Array, string> {
    constructor(
      label = "utf-8",
      opts?: { fatal?: boolean; ignoreBOM?: boolean },
    ) {
      const dec = new PolyTextDecoder(label, opts);
      super({
        transform(chunk, controller) {
          const s = dec.decode(chunk, { stream: true });
          if (s) controller.enqueue(s);
        },
        flush(controller) {
          const s = dec.decode();
          if (s) controller.enqueue(s);
        },
      });
    }
  }
  g.TextDecoderStream = PolyTextDecoderStream;

  // 10. Request, Response, fetch (direct Go net/http + streaming SSE + henji-asset://)
  class PolyRequest {
    readonly url: string;
    readonly method: string;
    readonly headers: PolyHeaders;
    readonly body: unknown;
    readonly signal?: PolyAbortSignal;
    constructor(
      input: string | PolyURL | PolyRequest,
      init?: {
        method?: string;
        headers?:
          | PolyHeaders
          | Record<string, string>
          | Array<[string, string]>;
        body?: unknown;
        signal?: PolyAbortSignal;
      },
    ) {
      if (input instanceof PolyRequest) {
        this.url = input.url;
        this.method = init?.method ?? input.method;
        this.headers = new PolyHeaders(init?.headers ?? input.headers);
        this.body = init?.body !== undefined ? init.body : input.body;
        this.signal = init?.signal ?? input.signal;
      } else {
        this.url = String(input);
        this.method = (init?.method ?? "GET").toUpperCase();
        this.headers = new PolyHeaders(init?.headers);
        this.body = init?.body;
        this.signal = init?.signal;
      }
    }
  }
  g.Request = PolyRequest;

  class PolyResponse {
    readonly status: number;
    readonly statusText: string;
    readonly headers: PolyHeaders;
    readonly url: string;
    readonly body: PolyReadableStream<Uint8Array> | null;
    bodyUsed = false;

    constructor(
      body?:
        | string
        | Uint8Array
        | ArrayBuffer
        | PolyBlob
        | PolyReadableStream<Uint8Array>
        | null,
      init?: {
        status?: number;
        statusText?: string;
        headers?:
          | PolyHeaders
          | Record<string, string>
          | Array<[string, string]>;
        url?: string;
      },
    ) {
      this.status = init?.status ?? 200;
      this.statusText = init?.statusText ?? "OK";
      this.headers = new PolyHeaders(init?.headers);
      this.url = init?.url ?? "";
      if (body == null) {
        this.body = null;
      } else if (body instanceof PolyReadableStream) {
        this.body = body;
      } else {
        const bytes =
          typeof body === "string"
            ? utf8Encode(body)
            : body instanceof PolyBlob
              ? body._bytes
              : body instanceof Uint8Array
                ? body
                : new Uint8Array(body);
        this.body = new PolyReadableStream<Uint8Array>({
          start(c) {
            if (bytes.byteLength > 0) c.enqueue(bytes);
            c.close();
          },
        });
      }
    }
    get ok(): boolean {
      return this.status >= 200 && this.status < 300;
    }
    async arrayBuffer(): Promise<ArrayBuffer> {
      const b = await this.bytes();
      return b.buffer.slice(
        b.byteOffset,
        b.byteOffset + b.byteLength,
      ) as ArrayBuffer;
    }
    async bytes(): Promise<Uint8Array> {
      if (this.bodyUsed) throw new TypeError("Body already used");
      this.bodyUsed = true;
      if (!this.body) return new Uint8Array(0);
      const chunks: Uint8Array[] = [];
      for await (const chunk of this.body) chunks.push(chunk);
      return concatUint8(chunks);
    }
    async text(): Promise<string> {
      return utf8Decode(await this.bytes());
    }
    async json(): Promise<unknown> {
      return JSON.parse(await this.text());
    }
    async blob(): Promise<PolyBlob> {
      const bytes = await this.bytes();
      return new PolyBlob([bytes], {
        type: this.headers.get("content-type") ?? "",
      });
    }
  }
  g.Response = PolyResponse;

  let nextFetchId = 1;
  const activeFetches = new Map<
    number,
    {
      resolveHead: (resp: PolyResponse) => void;
      rejectHead: (err: Error) => void;
      headResolved: boolean;
      stream: PolyReadableStream<Uint8Array>;
      cleanupAbort?: () => void;
    }
  >();

  async function serializeBodyBytes(
    body: unknown,
    headers: PolyHeaders,
  ): Promise<Uint8Array | null> {
    if (body == null) return null;
    if (typeof body === "string") return utf8Encode(body);
    if (body instanceof Uint8Array) return body;
    if (ArrayBuffer.isView(body)) {
      return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    }
    if (body instanceof ArrayBuffer) {
      return new Uint8Array(body);
    }
    if (body instanceof PolyBlob) {
      if (!headers.has("content-type") && body.type) {
        headers.set("content-type", body.type);
      }
      return body._bytes;
    }
    if (body instanceof PolyFormData) {
      const { contentType, bytes } = body._encodeMultipart();
      headers.set("content-type", contentType);
      return bytes;
    }
    if (body instanceof PolyURLSearchParams) {
      if (!headers.has("content-type")) {
        headers.set(
          "content-type",
          "application/x-www-form-urlencoded;charset=UTF-8",
        );
      }
      return utf8Encode(body.toString());
    }
    return utf8Encode(String(body));
  }

  g.fetch = async (
    input: string | PolyURL | PolyRequest,
    init?: {
      method?: string;
      headers?:
        | PolyHeaders
        | Record<string, string>
        | Array<[string, string]>;
      body?: unknown;
      signal?: PolyAbortSignal;
    },
  ): Promise<PolyResponse> => {
    const req = new PolyRequest(input, init);
    if (req.signal?.aborted) {
      throw (
        req.signal.reason ??
        new PolyDOMException("The operation was aborted.", "AbortError")
      );
    }
    if (req.url.startsWith("blob:")) {
      const entry = blobStore.get(req.url);
      if (!entry) throw new TypeError(`Blob URL not found: ${req.url}`);
      return new PolyResponse(entry.bytes, {
        status: 200,
        headers: entry.type ? { "content-type": entry.type } : undefined,
        url: req.url,
      });
    }
    if (req.url.startsWith("data:")) {
      const comma = req.url.indexOf(",");
      if (comma < 0) throw new TypeError("Invalid data URL");
      const meta = req.url.slice(5, comma);
      const dataPart = req.url.slice(comma + 1);
      const isB64 = /;base64$/i.test(meta);
      const mime = meta.replace(/;base64$/i, "") || "text/plain";
      const bytes = isB64
        ? base64ToBytes(dataPart)
        : utf8Encode(decodeURIComponent(dataPart));
      return new PolyResponse(bytes, {
        status: 200,
        headers: { "content-type": mime },
        url: req.url,
      });
    }

    const reqId = nextFetchId++;
    const bodyBytes = await serializeBodyBytes(req.body, req.headers);
    const stream = new PolyReadableStream<Uint8Array>({
      cancel() {
        native.fetchAbort(reqId);
      },
    });

    return new Promise<PolyResponse>((resolve, reject) => {
      let cleanupAbort: (() => void) | undefined;
      if (req.signal) {
        const onAbort = () => {
          native.fetchAbort(reqId);
          const err =
            (req.signal?.reason as Error) ??
            new PolyDOMException("The operation was aborted.", "AbortError");
          const st = activeFetches.get(reqId);
          if (st) {
            activeFetches.delete(reqId);
            if (!st.headResolved) st.rejectHead(err);
            st.stream._controller.error(err);
          }
        };
        req.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => req.signal?.removeEventListener("abort", onAbort);
      }

      activeFetches.set(reqId, {
        resolveHead: resolve,
        rejectHead: reject,
        headResolved: false,
        stream,
        cleanupAbort,
      });

      if (native.fetchStart.length >= 3) {
        native.fetchStart(
          reqId,
          JSON.stringify({
            url: req.url,
            method: req.method,
            headers: req.headers.toRecord(),
          }),
          bodyBytes,
        );
      } else {
        native.fetchStart(
          reqId,
          JSON.stringify({
            url: req.url,
            method: req.method,
            headers: req.headers.toRecord(),
            bodyBase64:
              bodyBytes && bodyBytes.byteLength > 0
                ? bytesToBase64(bodyBytes)
                : "",
          }),
        );
      }
    });
  };

  // 11. WebSocket (Go native golang.org/x/net/websocket)
  let nextWsId = 1;
  const activeWs = new Map<number, PolyWebSocket>();

  class PolyWebSocket extends PolyEventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;

    readonly url: string;
    readyState = 0;
    protocol = "";
    binaryType: "blob" | "arraybuffer" = "blob";
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    private readonly _id: number;

    constructor(url: string | PolyURL, protocols?: string | string[]) {
      super();
      this.url = String(url);
      this._id = nextWsId++;
      activeWs.set(this._id, this);
      const protoList = Array.isArray(protocols)
        ? protocols
        : protocols
          ? [protocols]
          : [];
      native.wsConnect(this._id, this.url, JSON.stringify(protoList));
    }

    send(data: string | ArrayBuffer | ArrayBufferView | PolyBlob) {
      if (this.readyState !== 1) {
        throw new PolyDOMException("WebSocket is not open", "InvalidStateError");
      }
      if (typeof data === "string") {
        native.wsSend(this._id, data, false);
      } else if (data instanceof PolyBlob) {
        native.wsSend(this._id, bytesToBase64(data._bytes), true);
      } else if (data instanceof Uint8Array) {
        native.wsSend(this._id, bytesToBase64(data), true);
      } else if (ArrayBuffer.isView(data)) {
        native.wsSend(
          this._id,
          bytesToBase64(
            new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
          ),
          true,
        );
      } else {
        native.wsSend(this._id, bytesToBase64(new Uint8Array(data)), true);
      }
    }

    close(code = 1000, reason = "") {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      native.wsClose(this._id, code, reason);
    }

    _emit(
      kind: "open" | "message" | "error" | "close",
      payload: Record<string, unknown>,
    ) {
      const ev = Object.assign(new PolyEvent(kind), payload);
      const handler = this[`on${kind}`];
      if (typeof handler === "function") handler(ev);
      this.dispatchEvent(ev);
    }
  }
  g.WebSocket = PolyWebSocket;

  // 12. Desktop RPC & Image Decode async dispatchers
  let nextReqId = 1;
  const pendingDesktopCalls = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  const pendingImageDecodes = new Map<
    number,
    { resolve: (v: DecodedNativeImage | null) => void }
  >();
  const pendingPrePlaces = new Map<
    number,
    { resolve: (v: NativePrePlaceResult | null) => void }
  >();
  const pendingBinaryCalls = new Map<
    number,
    {
      resolve: (v: { meta: string; bytes: Uint8Array }) => void;
      reject: (e: Error) => void;
    }
  >();
  if (typeof native.runPrePlacement === "function") {
    g.__HENJI_NATIVE_PREPLACE__ = (
      metaJson: string,
      imageBytes: Uint8Array,
      refData: Uint8Array,
      refValidMask?: Uint8Array | null,
    ): Promise<NativePrePlaceResult | null> => {
      const id = nextReqId++;
      return new Promise((resolve) => {
        pendingPrePlaces.set(id, { resolve });
        try {
          native.runPrePlacement!(
            id,
            metaJson,
            imageBytes,
            refData,
            refValidMask ?? null,
          );
        } catch {
          pendingPrePlaces.delete(id);
          resolve(null);
        }
      });
    };
  }
  if (
    typeof native.fsReadBinary === "function" &&
    typeof native.fsWriteBinary === "function"
  ) {
    g.__HENJI_NATIVE_FS__ = {
      readBinary(path: string): Promise<Uint8Array> {
        const id = nextReqId++;
        return new Promise<Uint8Array>((resolve, reject) => {
          pendingBinaryCalls.set(id, {
            resolve: (v) => resolve(v.bytes),
            reject,
          });
          native.fsReadBinary!(id, path);
        });
      },
      writeBinary(
        path: string,
        bytes: Uint8Array,
        append = false,
      ): Promise<void> {
        const id = nextReqId++;
        return new Promise<void>((resolve, reject) => {
          pendingBinaryCalls.set(id, {
            resolve: () => resolve(),
            reject,
          });
          native.fsWriteBinary!(id, path, bytes, Boolean(append));
        });
      },
    };
  }
  if (typeof native.psCapturePixels === "function") {
    g.__HENJI_NATIVE_PS_CAPTURE__ = (
      reqJson: string,
    ): Promise<NativePsCaptureRawResult> => {
      const id = nextReqId++;
      return new Promise<NativePsCaptureRawResult>((resolve, reject) => {
        pendingBinaryCalls.set(id, {
          resolve: (v) => resolve({ metaJson: v.meta, bytes: v.bytes }),
          reject,
        });
        native.psCapturePixels!(id, reqJson);
      });
    };
  }
  if (typeof native.psPlaceCompound === "function") {
    g.__HENJI_NATIVE_PS_PLACE__ = (
      reqJson: string,
      imageBytes: Uint8Array | null,
      maskBytes?: Uint8Array | null,
    ): Promise<string> => {
      const id = nextReqId++;
      return new Promise<string>((resolve, reject) => {
        pendingBinaryCalls.set(id, {
          resolve: (v) => resolve(v.meta),
          reject,
        });
        native.psPlaceCompound!(id, reqJson, imageBytes, maskBytes ?? null);
      });
    };
  }
  if (typeof native.psPutMask === "function") {
    g.__HENJI_NATIVE_PS_PUT_MASK__ = (
      isLayerMask: boolean,
      reqJson: string,
      maskBytes: Uint8Array,
    ): Promise<string> => {
      const id = nextReqId++;
      return new Promise<string>((resolve, reject) => {
        pendingBinaryCalls.set(id, {
          resolve: (v) => resolve(v.meta),
          reject,
        });
        native.psPutMask!(id, isLayerMask, reqJson, maskBytes);
      });
    };
  }

  let uiMessageHandler: ((msg: unknown) => void) | null = null;
  let psStatusHandler: ((status: unknown) => void) | null = null;
  let psEventHandler: ((ev: unknown) => void) | null = null;
  let flushHandler: (() => Promise<void>) | null = null;

  // 13. Minimal window/document/theme shims for theme.ts & host.ts
  g.window = g;
  g.self = g;
  g.location = {
    href: "https://henji.local/",
    origin: "https://henji.local",
    protocol: "https:",
    host: "henji.local",
    hostname: "henji.local",
  };
  g.addEventListener = () => {};
  g.removeEventListener = () => {};
  try {
    if (!g.navigator) {
      Object.defineProperty(g, "navigator", {
        value: { language: "zh-CN", userAgent: "HenjiNativeHost/1.0" },
        configurable: true,
        writable: true,
      });
    }
  } catch {
    // Some runtimes expose a non-configurable navigator.
  }

  let currentTheme: "darkest" | "dark" | "medium" | "light" = "dark";
  const themeListeners = new Set<() => void>();
  const themeVars: Record<string, string> = {};
  const applyThemeVars = (t: "darkest" | "dark" | "medium" | "light") => {
    const p = THEME_PALETTES[t] ?? THEME_PALETTES.dark;
    themeVars["--uxp-host-background-color"] = p.bg;
    themeVars["--uxp-host-background-color-hover"] = p.bgHover;
    themeVars["--uxp-host-background-color-group"] = p.bgGroup;
    themeVars["--uxp-host-widget-background-color"] = p.widgetBg;
    themeVars["--uxp-host-text-color"] = p.text;
    themeVars["--uxp-host-text-color-secondary"] = p.textSec;
    themeVars["--uxp-host-border-color"] = p.border;
  };
  applyThemeVars(currentTheme);

  const setTheme = (next?: string) => {
    if (
      next !== "darkest" &&
      next !== "dark" &&
      next !== "medium" &&
      next !== "light"
    ) {
      return;
    }
    if (next === currentTheme) return;
    currentTheme = next;
    applyThemeVars(currentTheme);
    for (const cb of themeListeners) {
      try {
        cb();
      } catch {
        // Ignore individual listener failures.
      }
    }
  };

  const makeStyle = () => ({
    setProperty: (k: string, v: string) => {
      themeVars[k] = v;
    },
    getPropertyValue: (k: string) => themeVars[k] ?? "",
  });
  const docEl = { style: makeStyle(), setAttribute: () => {} };
  const bodyEl = { style: makeStyle() };
  g.document = {
    documentElement: docEl,
    body: bodyEl,
    theme: {
      getCurrent: () => currentTheme,
      onUpdated: {
        addListener: (cb: () => void) => themeListeners.add(cb),
        removeListener: (cb: () => void) => themeListeners.delete(cb),
      },
    },
  };
  g.getComputedStyle = () => ({
    getPropertyValue: (k: string) => themeVars[k] ?? "",
  });

  // 14. Inbound Go -> JS event dispatcher
  const hostEvents: HeadlessHostEvents = {
    fireTimer(id: number) {
      const entry = timers.get(id);
      if (!entry) return;
      if (!entry.repeat) timers.delete(id);
      entry.fn(...entry.args);
    },
    resolveDesktopCall(reqId: number, ok: boolean, payloadJson: string) {
      const p = pendingDesktopCalls.get(reqId);
      if (!p) return;
      pendingDesktopCalls.delete(reqId);
      if (ok) {
        p.resolve(payloadJson ? JSON.parse(payloadJson) : undefined);
      } else {
        p.reject(new Error(payloadJson || "DesktopHost call failed"));
      }
    },
    onFetchHead(
      reqId: number,
      status: number,
      statusText: string,
      finalUrl: string,
      headersJson: string,
    ) {
      const st = activeFetches.get(reqId);
      if (!st || st.headResolved) return;
      st.headResolved = true;
      const hdrs = headersJson ? JSON.parse(headersJson) : {};
      const resp = new PolyResponse(st.stream, {
        status,
        statusText,
        headers: hdrs,
        url: finalUrl,
      });
      st.resolveHead(resp);
    },
    onFetchChunk(reqId: number, chunkBase64: string) {
      const st = activeFetches.get(reqId);
      if (!st) return;
      if (chunkBase64) {
        st.stream._controller.enqueue(base64ToBytes(chunkBase64));
      }
    },
    onFetchChunkRaw(reqId: number, chunk: Uint8Array) {
      const st = activeFetches.get(reqId);
      if (!st) return;
      if (chunk && chunk.byteLength > 0) {
        st.stream._controller.enqueue(chunk);
      }
    },
    onFetchEnd(reqId: number, errMsg: string, errCode: string) {
      const st = activeFetches.get(reqId);
      if (!st) return;
      activeFetches.delete(reqId);
      st.cleanupAbort?.();
      if (errMsg) {
        const err = new TypeError(errMsg) as TypeError & { code?: string };
        if (errCode) err.code = errCode;
        if (!st.headResolved) st.rejectHead(err);
        st.stream._controller.error(err);
      } else {
        st.stream._controller.close();
      }
    },
    onWsOpen(wsId: number, protocol: string) {
      const ws = activeWs.get(wsId);
      if (!ws) return;
      ws.readyState = 1;
      ws.protocol = protocol;
      ws._emit("open", {});
    },
    onWsMessage(wsId: number, payload: string, isBinary: boolean) {
      const ws = activeWs.get(wsId);
      if (!ws) return;
      let data: unknown = payload;
      if (isBinary) {
        const bytes = base64ToBytes(payload);
        data =
          ws.binaryType === "arraybuffer"
            ? bytes.buffer.slice(
                bytes.byteOffset,
                bytes.byteOffset + bytes.byteLength,
              )
            : new PolyBlob([bytes]);
      }
      ws._emit("message", { data });
    },
    onWsError(wsId: number, message: string) {
      const ws = activeWs.get(wsId);
      if (!ws) return;
      ws._emit("error", { message });
    },
    onWsClose(wsId: number, code: number, reason: string) {
      const ws = activeWs.get(wsId);
      if (!ws) return;
      activeWs.delete(wsId);
      ws.readyState = 3;
      ws._emit("close", { code, reason, wasClean: code === 1000 });
    },
    onDecodeImageDone(reqId: number, ok: boolean, payloadJson: string) {
      const p = pendingImageDecodes.get(reqId);
      if (!p) return;
      pendingImageDecodes.delete(reqId);
      if (!ok || !payloadJson) {
        p.resolve(null);
        return;
      }
      try {
        const parsed = JSON.parse(payloadJson) as {
          width: number;
          height: number;
          sourceWidth: number;
          sourceHeight: number;
          rgbaBase64: string;
        };
        const rgba = base64ToBytes(parsed.rgbaBase64);
        if (rgba.byteLength !== parsed.width * parsed.height * 4) {
          p.resolve(null);
          return;
        }
        p.resolve({
          width: parsed.width,
          height: parsed.height,
          sourceWidth: parsed.sourceWidth || parsed.width,
          sourceHeight: parsed.sourceHeight || parsed.height,
          rgba,
        });
      } catch {
        p.resolve(null);
      }
    },
    onDecodeImageDoneRaw(
      reqId: number,
      ok: boolean,
      width: number,
      height: number,
      sourceWidth: number,
      sourceHeight: number,
      rgba: Uint8Array | null,
    ) {
      const p = pendingImageDecodes.get(reqId);
      if (!p) return;
      pendingImageDecodes.delete(reqId);
      if (!ok || !rgba || rgba.byteLength !== width * height * 4) {
        p.resolve(null);
        return;
      }
      p.resolve({
        width,
        height,
        sourceWidth: sourceWidth || width,
        sourceHeight: sourceHeight || height,
        rgba,
      });
    },
    onPrePlaceDoneRaw(
      reqId: number,
      ok: boolean,
      planJson: string,
      overrideBytes: Uint8Array | null,
      autoMaskBytes: Uint8Array | null,
    ) {
      const p = pendingPrePlaces.get(reqId);
      if (!p) return;
      pendingPrePlaces.delete(reqId);
      if (!ok || !planJson) {
        p.resolve(null);
        return;
      }
      p.resolve({
        planJson,
        overrideBytes:
          overrideBytes && overrideBytes.byteLength > 0 ? overrideBytes : null,
        autoMaskBytes:
          autoMaskBytes && autoMaskBytes.byteLength > 0 ? autoMaskBytes : null,
      });
    },
    onBinaryCallDoneRaw(
      reqId: number,
      ok: boolean,
      metaOrErr: string,
      rawBytes: Uint8Array | null,
    ) {
      const p = pendingBinaryCalls.get(reqId);
      if (!p) return;
      pendingBinaryCalls.delete(reqId);
      if (!ok) {
        p.reject(new Error(metaOrErr || "Native binary call failed"));
        return;
      }
      p.resolve({
        meta: metaOrErr || "",
        bytes: rawBytes ?? new Uint8Array(0),
      });
    },
    onUIMessage(msgJson: string) {
      if (!uiMessageHandler) return;
      try {
        uiMessageHandler(JSON.parse(msgJson));
      } catch (err) {
        native.log("ERROR", `onUIMessage error: ${String(err)}`);
      }
    },
    onPsStatus(statusJson: string) {
      if (!psStatusHandler) return;
      try {
        psStatusHandler(JSON.parse(statusJson));
      } catch (err) {
        native.log("ERROR", `onPsStatus error: ${String(err)}`);
      }
    },
    onPsEvent(eventJson: string) {
      if (!psEventHandler) return;
      try {
        psEventHandler(JSON.parse(eventJson));
      } catch (err) {
        native.log("ERROR", `onPsEvent error: ${String(err)}`);
      }
    },
    flushPersistence(reqId: number) {
      if (!flushHandler) {
        native.notifyFlushDone(reqId, true);
        return;
      }
      void flushHandler()
        .then(() => native.notifyFlushDone(reqId, true))
        .catch(() => native.notifyFlushDone(reqId, false));
    },
  };
  g.__HOST_EVENTS__ = hostEvents;

  return {
    blobStore,
    dispatchDesktopCall<T = unknown>(
      method: string,
      ...args: unknown[]
    ): Promise<T> {
      const id = nextReqId++;
      return new Promise<T>((resolve, reject) => {
        pendingDesktopCalls.set(id, {
          resolve: resolve as (v: unknown) => void,
          reject,
        });
        native.desktopCall(id, method, JSON.stringify(args));
      });
    },
    decodeImageNative(
      bytes: Uint8Array,
      mimeType: string,
      maxEdge?: number,
    ): Promise<DecodedNativeImage | null> {
      const id = nextReqId++;
      return new Promise((resolve) => {
        pendingImageDecodes.set(id, { resolve });
        native.decodeImage(
          id,
          bytes,
          mimeType || "image/png",
          maxEdge && maxEdge > 0 ? Math.round(maxEdge) : 0,
        );
      });
    },
    setTheme,
    setUIMessageHandler(fn) {
      uiMessageHandler = fn;
    },
    setPsStatusHandler(fn) {
      psStatusHandler = fn;
    },
    setPsEventHandler(fn) {
      psEventHandler = fn;
    },
    setFlushHandler(fn) {
      flushHandler = fn;
    },
  };
}
