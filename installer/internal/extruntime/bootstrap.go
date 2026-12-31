package extruntime

import "regexp"

var (
	reExportDefault       = regexp.MustCompile(`(?m)^\s*export\s+default\s+`)
	reExportAsyncFunction = regexp.MustCompile(`(?m)^\s*export\s+async\s+function\s+([A-Za-z_$][\w$]*)`)
	reExportFunction      = regexp.MustCompile(`(?m)^\s*export\s+function\s+([A-Za-z_$][\w$]*)`)
	reExportVar           = regexp.MustCompile(`(?m)^\s*export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=`)
)

// transpileSimpleEsmToCjs mirrors src/infrastructure/extensions/runtime.ts so existing
// connectors using module.exports, export default, export [async] function, and export const load unchanged.
func transpileSimpleEsmToCjs(source string) string {
	code := source
	code = reExportDefault.ReplaceAllString(code, "module.exports = ")
	code = reExportAsyncFunction.ReplaceAllString(code, "exports.$1 = async function $1")
	code = reExportFunction.ReplaceAllString(code, "exports.$1 = function $1")
	code = reExportVar.ReplaceAllString(code, "$1 $2 = exports.$2 =")
	return code
}

// bootstrapJS runs once per isolated QuickJS engine before any extension code is evaluated.
// Security is enforced in Go's NativeCallback allowlist; deleting __NATIVE__ here only
// narrows the surface area and must not be relied upon as the sole boundary.
const bootstrapJS = `
(function () {
  "use strict";

  const g = globalThis;
  const native = g.__NATIVE__;
  const bootRaw = g.__EXT_BOOT_JSON__ || "{}";
  delete g.__EXT_BOOT_JSON__;
  delete g.__NATIVE__;

  const boot = JSON.parse(bootRaw);

  const natLog = native.log;
  const natNowMs = native.nowMs;
  const natSetTimer = native.setTimer;
  const natClearTimer = native.clearTimer;
  const natRandomB64 = native.randomBytesBase64;
  const natDesktopCall = native.desktopCall;
  const natBytesToB64 = native.bytesToBase64;
  const natB64ToBytes = native.base64ToBytes;
  const natUtf8Encode = native.utf8Encode;
  const natUtf8Decode = native.utf8Decode;

  const jsonStringify = JSON.stringify;
  const jsonParse = JSON.parse;

  // --- Standard globals ---

  function formatArgs(args) {
    const parts = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (typeof a === "string") parts.push(a);
      else if (a instanceof Error) parts.push(a.stack || a.message);
      else {
        try {
          parts.push(jsonStringify(a));
        } catch (_) {
          parts.push(String(a));
        }
      }
    }
    return parts.join(" ");
  }

  g.console = {
    log: (...args) => natLog("INFO", formatArgs(args)),
    info: (...args) => natLog("INFO", formatArgs(args)),
    warn: (...args) => natLog("WARN", formatArgs(args)),
    error: (...args) => natLog("ERROR", formatArgs(args)),
    debug: (...args) => natLog("DEBUG", formatArgs(args)),
  };

  g.performance = { now: () => natNowMs() };
  if (typeof g.queueMicrotask !== "function") {
    g.queueMicrotask = (fn) => {
      Promise.resolve().then(fn);
    };
  }

  // Timers
  let nextTimerId = 1;
  const timers = new Map();

  function scheduleTimer(repeat, fn, ms, args) {
    if (typeof fn !== "function") {
      throw new TypeError("Timer callback must be a function");
    }
    const id = nextTimerId++;
    const delay = Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0;
    timers.set(id, { fn, args, repeat });
    natSetTimer(id, delay, repeat);
    return id;
  }

  function cancelTimer(id) {
    if (typeof id !== "number") return;
    if (timers.delete(id)) {
      natClearTimer(id);
    }
  }

  g.setTimeout = (fn, ms, ...args) => scheduleTimer(false, fn, ms, args);
  g.clearTimeout = cancelTimer;
  g.setInterval = (fn, ms, ...args) => scheduleTimer(true, fn, ms, args);
  g.clearInterval = cancelTimer;

  // Base64 (backed by native C helpers in henji_qjs)
  g.btoa = (str) => {
    const s = String(str);
    const bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      if (code > 0xff) {
        throw new Error("InvalidCharacterError: string contains characters outside Latin1 range");
      }
      bytes[i] = code;
    }
    return natBytesToB64(bytes);
  };

  g.atob = (b64) => {
    const bytes = natB64ToBytes(String(b64));
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  };

  // TextEncoder / TextDecoder (backed by native C UTF-8 helpers)
  class TextEncoder {
    constructor() {
      this.encoding = "utf-8";
    }
    encode(input = "") {
      return natUtf8Encode(String(input));
    }
    encodeInto(source, dest) {
      const encoded = natUtf8Encode(String(source));
      const written = Math.min(encoded.length, dest.length);
      dest.set(encoded.subarray(0, written));
      return { read: String(source).length, written };
    }
  }

  class TextDecoder {
    constructor(label = "utf-8", opts) {
      this.encoding = String(label || "utf-8").toLowerCase();
      this.fatal = Boolean(opts && opts.fatal);
      this.ignoreBOM = Boolean(opts && opts.ignoreBOM);
    }
    decode(input) {
      if (!input) return "";
      let bytes;
      if (input instanceof Uint8Array) {
        bytes = input;
      } else if (ArrayBuffer.isView(input)) {
        bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      } else {
        bytes = new Uint8Array(input);
      }
      if (bytes.length === 0) return "";
      let text = natUtf8Decode(bytes);
      if (!this.ignoreBOM && text.charCodeAt(0) === 0xfeff) {
        text = text.slice(1);
      }
      return text;
    }
  }

  g.TextEncoder = TextEncoder;
  g.TextDecoder = TextDecoder;

  // Crypto helpers
  g.crypto = {
    getRandomValues(arr) {
      const bytes = natB64ToBytes(natRandomB64(arr.byteLength));
      new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength).set(
        bytes.subarray(0, arr.byteLength),
      );
      return arr;
    },
    randomUUID() {
      const b = natB64ToBytes(natRandomB64(16));
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      let hex = "";
      for (let i = 0; i < b.length; i++) {
        hex += b[i].toString(16).padStart(2, "0");
      }
      return (
        hex.slice(0, 8) + "-" +
        hex.slice(8, 12) + "-" +
        hex.slice(12, 16) + "-" +
        hex.slice(16, 20) + "-" +
        hex.slice(20)
      );
    },
  };

  // URL & URLSearchParams (matches src/companion/headless-polyfills.ts)
  class URLSearchParams {
    constructor(init) {
      this._entries = [];
      if (!init) return;
      if (typeof init === "string") {
        const raw = init.startsWith("?") ? init.slice(1) : init;
        if (!raw) return;
        for (const pair of raw.split("&")) {
          if (!pair) continue;
          const eq = pair.indexOf("=");
          const k = eq >= 0 ? pair.slice(0, eq) : pair;
          const v = eq >= 0 ? pair.slice(eq + 1) : "";
          this._entries.push([
            decodeURIComponent(k.replace(/\+/g, " ")),
            decodeURIComponent(v.replace(/\+/g, " ")),
          ]);
        }
      } else if (init instanceof URLSearchParams) {
        this._entries = init._entries.map(([k, v]) => [k, v]);
      } else if (Array.isArray(init)) {
        for (const [k, v] of init) {
          this._entries.push([String(k), String(v)]);
        }
      } else if (typeof init === "object") {
        for (const [k, v] of Object.entries(init)) {
          this._entries.push([k, String(v)]);
        }
      }
    }
    append(name, value) {
      this._entries.push([String(name), String(value)]);
    }
    set(name, value) {
      const k = String(name);
      const v = String(value);
      let kept = false;
      this._entries = this._entries.filter(([ek]) => {
        if (ek !== k) return true;
        if (!kept) {
          kept = true;
          return true;
        }
        return false;
      });
      const idx = this._entries.findIndex(([ek]) => ek === k);
      if (idx >= 0) this._entries[idx][1] = v;
      else this._entries.push([k, v]);
    }
    get(name) {
      const hit = this._entries.find(([k]) => k === name);
      return hit ? hit[1] : null;
    }
    getAll(name) {
      return this._entries.filter(([k]) => k === name).map(([, v]) => v);
    }
    has(name) {
      return this._entries.some(([k]) => k === name);
    }
    delete(name) {
      this._entries = this._entries.filter(([k]) => k !== name);
    }
    forEach(cb) {
      for (const [k, v] of this._entries) cb(v, k, this);
    }
    *entries() {
      for (const pair of this._entries) yield pair;
    }
    *keys() {
      for (const [k] of this._entries) yield k;
    }
    *values() {
      for (const [, v] of this._entries) yield v;
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    toString() {
      return this._entries
        .map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v))
        .join("&");
    }
  }

  class URL {
    constructor(input, base) {
      let raw = String(input).trim();
      const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(raw);
      if (!schemeMatch && base !== undefined) {
        const b = base instanceof URL ? base : new URL(String(base));
        if (raw.startsWith("//")) {
          raw = b.protocol + raw;
        } else if (raw.startsWith("/")) {
          raw = b.origin + raw;
        } else {
          const dir = b.pathname.replace(/[^/]*$/, "");
          raw = b.origin + dir + raw;
        }
      }
      const m =
        /^([a-zA-Z][a-zA-Z0-9+.-]*):(?:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^:/?#]*)(?::(\d+))?)?([^?#]*)(\?[^#]*)?(#.*)?$/.exec(
          raw,
        );
      if (!m) {
        throw new TypeError("Invalid URL: " + input);
      }
      this.protocol = m[1].toLowerCase() + ":";
      this.username = m[2] || "";
      this.password = m[3] || "";
      this.hostname = (m[4] || "").toLowerCase();
      this.port = m[5] || "";
      this.pathname = m[6] || (this.hostname ? "/" : "");
      this.searchParams = new URLSearchParams(m[7] || "");
      this.hash = m[8] || "";
    }
    get host() {
      return this.port ? this.hostname + ":" + this.port : this.hostname;
    }
    get origin() {
      if (
        this.protocol === "http:" ||
        this.protocol === "https:" ||
        this.protocol === "ws:" ||
        this.protocol === "wss:"
      ) {
        return this.protocol + "//" + this.host;
      }
      return "null";
    }
    get search() {
      const s = this.searchParams.toString();
      return s ? "?" + s : "";
    }
    set search(v) {
      const next = new URLSearchParams(v);
      for (const k of Array.from(this.searchParams.keys())) {
        this.searchParams.delete(k);
      }
      next.forEach((val, key) => this.searchParams.append(key, val));
    }
    get href() {
      const auth = this.username
        ? this.username + (this.password ? ":" + this.password : "") + "@"
        : "";
      const authority = this.hostname ? "//" + auth + this.host : "";
      return this.protocol + authority + this.pathname + this.search + this.hash;
    }
    toString() {
      return this.href;
    }
    toJSON() {
      return this.href;
    }
  }

  g.URLSearchParams = URLSearchParams;
  g.URL = URL;

  // --- Host RPC bridge (internal, closure-private) ---

  let nextAsyncReqId = 1;
  const pendingAsync = new Map();
  const cancelledCalls = new Set();

  function asyncHostCall(callId, method, payloadObj) {
    return new Promise((resolve, reject) => {
      const reqId = nextAsyncReqId++;
      pendingAsync.set(reqId, { callId, resolve, reject });
      const body = jsonStringify({ callId, payload: payloadObj });
      const immediate = natDesktopCall(reqId, method, body);
      if (typeof immediate === "string" && immediate.length > 0) {
        pendingAsync.delete(reqId);
        let parsed;
        try {
          parsed = jsonParse(immediate);
        } catch (_) {
          reject(new Error(immediate));
          return;
        }
        if (parsed && parsed.ok) {
          resolve(parsed.value);
        } else {
          reject(new Error((parsed && parsed.error) || "host call rejected"));
        }
      }
    });
  }

  function syncHostCall(callId, method, payloadObj) {
    const raw = natDesktopCall(callId, method, jsonStringify({ callId, payload: payloadObj }));
    if (typeof raw !== "string" || raw.length === 0) {
      throw new Error("host call denied: " + method);
    }
    const parsed = jsonParse(raw);
    if (!parsed || !parsed.ok) {
      throw new Error((parsed && parsed.error) || ("host call failed: " + method));
    }
    return parsed.value;
  }

  function isCallCancelled(callId) {
    if (cancelledCalls.has(callId)) return true;
    const raw = natDesktopCall(callId, "ext.isCancelled", "");
    if (raw === "1") {
      cancelledCalls.add(callId);
      return true;
    }
    return false;
  }

  function reportDone(callId, ok, resultJson, errMsg) {
    cancelledCalls.delete(callId);
    natDesktopCall(
      callId,
      "ext.invoke.done",
      jsonStringify({ ok: Boolean(ok), resultJson: resultJson || "", error: errMsg || "" }),
    );
  }

  const frozenManifest = Object.freeze(boot.manifest || {});
  const frozenConfig = Object.freeze(Object.assign({}, boot.config || {}));

  const storageApi = Object.freeze({
    get(key) {
      const val = syncHostCall(0, "ext.storage.get", { key: String(key ?? "") });
      return val === null || val === undefined ? null : String(val);
    },
    set(key, value) {
      syncHostCall(0, "ext.storage.set", {
        key: String(key ?? ""),
        value: String(value ?? ""),
      });
    },
    remove(key) {
      syncHostCall(0, "ext.storage.remove", { key: String(key ?? "") });
    },
  });

  function makeCallContext(callId) {
    const doFetch = async (url, init) => {
      const opts = init && typeof init === "object" ? init : {};
      const headers = {};
      if (opts.headers && typeof opts.headers === "object") {
        for (const [k, v] of Object.entries(opts.headers)) {
          if (v !== undefined && v !== null) headers[String(k)] = String(v);
        }
      }
      let bodyText = "";
      if (typeof opts.body === "string") {
        bodyText = opts.body;
      } else if (opts.body !== undefined && opts.body !== null && typeof opts.body === "object") {
        bodyText = jsonStringify(opts.body);
        const hasCT = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
        if (!hasCT) headers["Content-Type"] = "application/json";
      }
      const raw = await asyncHostCall(callId, "ext.fetch", {
        url: String(url ?? ""),
        method: opts.method ? String(opts.method) : "GET",
        headers,
        bodyText,
        bodyBase64: opts.bodyBase64 ? String(opts.bodyBase64) : "",
        timeoutMs: typeof opts.timeoutMs === "number" ? opts.timeoutMs : 0,
        useSessionCookies: Boolean(opts.useSessionCookies),
        useOAuthToken: Boolean(opts.useOAuthToken),
        responseType: opts.responseType ? String(opts.responseType) : "auto",
      });
      const text = raw && typeof raw.bodyText === "string" ? raw.bodyText : "";
      const status = Number(raw && raw.status ? raw.status : 0);
      return {
        ok: status >= 200 && status < 300,
        status,
        statusText: (raw && raw.statusText) || "",
        headers: (raw && raw.headers) || {},
        text,
        base64: (raw && raw.bodyBase64) || "",
        isBinary: Boolean(raw && raw.isBinary),
        json() {
          return jsonParse(text);
        },
      };
    };

    const ctxObj = {
      id: boot.id,
      manifest: frozenManifest,
      config: frozenConfig,
      hasWebSession: Boolean(boot.hasWebSession),
      secrets: Object.freeze({
        get(key) {
          return asyncHostCall(callId, "ext.secret.get", { key: String(key ?? "") }).then((v) =>
            v == null ? "" : String(v),
          );
        },
        set(key, value) {
          return asyncHostCall(callId, "ext.secret.set", {
            key: String(key ?? ""),
            value: String(value ?? ""),
          }).then(() => undefined);
        },
      }),
      storage: storageApi,
      http: Object.freeze({
        fetch: doFetch,
        async fetchJson(url, init) {
          const res = await doFetch(url, init);
          if (!res.ok) {
            throw new Error("HTTP " + res.status + ": " + (res.text.slice(0, 240) || res.statusText));
          }
          return res.json();
        },
      }),
      toast(message, kind) {
        natDesktopCall(
          0,
          "ext.toast",
          jsonStringify({ message: String(message ?? ""), kind: String(kind || "info") }),
        );
      },
    };

    if (boot.psAvailable) {
      const psObj = {};
      if (boot.psCanRead) {
        psObj.getActiveDocument = () =>
          syncHostCall(callId, "ext.ps.sync", {
            method: "getActiveDocument",
            args: [],
          });
        psObj.getLayers = () =>
          asyncHostCall(callId, "ext.ps.async", {
            method: "getLayers",
            args: [],
          });
        psObj.exportLayer = (layerId) =>
          asyncHostCall(callId, "ext.ps.async", {
            method: "exportLayer",
            args: [layerId],
          });
      }
      if (boot.psCanBatchPlay) {
        psObj.batchPlay = (descriptors, options) =>
          asyncHostCall(callId, "ext.ps.async", {
            method: "batchPlay",
            args: [descriptors ?? [], options ?? {}],
          });
      }
      if (boot.psCanWrite) {
        psObj.placeImage = (dataUrl, options) =>
          asyncHostCall(callId, "ext.ps.async", {
            method: "placeImage",
            args: [dataUrl, options ?? {}],
          });
      }
      ctxObj.ps = Object.freeze(psObj);
    }

    return Object.freeze(ctxObj);
  }

  let extModule = null;
  let moduleLoaded = false;

  const hostEvents = Object.freeze({
    loadModule(cjsSource) {
      if (moduleLoaded) {
        throw new Error("extension module already loaded");
      }
      moduleLoaded = true;
      const mod = { exports: {} };
      const fn = new Function("module", "exports", '"use strict";\n' + cjsSource + "\n");
      fn(mod, mod.exports);
      const exported =
        mod.exports && typeof mod.exports === "object" && mod.exports.default
          ? mod.exports.default
          : mod.exports;
      if (!exported || typeof exported !== "object") {
        throw new Error("扩展未导出有效对象");
      }
      extModule = exported;
      const names = [];
      for (const k of Object.keys(exported)) {
        if (typeof exported[k] === "function") {
          names.push(k);
        }
      }
      natDesktopCall(0, "ext.exports", jsonStringify(names));
    },

    fireTimer(id) {
      const entry = timers.get(id);
      if (!entry) return;
      if (!entry.repeat) timers.delete(id);
      try {
        entry.fn.apply(undefined, entry.args);
      } catch (err) {
        const msg = err instanceof Error ? (err.stack || err.message) : String(err);
        natLog("ERROR", "timer callback error: " + msg);
      }
    },

    resolveCall(reqId, ok, payloadOrErr) {
      const entry = pendingAsync.get(reqId);
      if (!entry) return;
      pendingAsync.delete(reqId);
      if (ok) {
        try {
          const val = payloadOrErr ? jsonParse(payloadOrErr) : undefined;
          entry.resolve(val);
        } catch (err) {
          entry.reject(err);
        }
      } else {
        entry.reject(new Error(payloadOrErr || "host call failed"));
      }
    },

    cancelCall(callId) {
      cancelledCalls.add(callId);
    },

    abortCall(callId) {
      cancelledCalls.delete(callId);
      for (const [reqId, entry] of pendingAsync.entries()) {
        if (entry && entry.callId === callId) {
          pendingAsync.delete(reqId);
          entry.reject(new Error("调用收尾超时已强制终止"));
        }
      }
    },

    invoke(callId, fnName, argsJson) {
      if (!extModule || typeof extModule[fnName] !== "function") {
        reportDone(callId, false, "", "扩展未导出函数：" + fnName);
        return;
      }
      let args = [];
      if (typeof argsJson === "string" && argsJson.trim().length > 0 && argsJson.trim() !== "null") {
        try {
          const parsed = jsonParse(argsJson);
          args = Array.isArray(parsed) ? parsed : [parsed];
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          reportDone(callId, false, "", "参数 JSON 解析失败：" + msg);
          return;
        }
      }
      if (
        args.length >= 1 &&
        args[0] &&
        typeof args[0] === "object" &&
        !Array.isArray(args[0]) &&
        typeof args[0].isCancelled !== "function"
      ) {
        args[0].isCancelled = () => isCallCancelled(callId);
      }
      const callCtx = makeCallContext(callId);
      Promise.resolve()
        .then(() => extModule[fnName](callCtx, ...args))
        .then(
          (val) => {
            let outJson = "null";
            if (val !== undefined) {
              const s = jsonStringify(val);
              outJson = s === undefined ? "null" : s;
            }
            reportDone(callId, true, outJson, "");
          },
          (err) => {
            const msg = err instanceof Error ? (err.message || String(err)) : String(err);
            reportDone(callId, false, "", msg);
          },
        );
    },
  });

  Object.defineProperty(g, "__HOST_EVENTS__", {
    value: hostEvents,
    writable: false,
    configurable: false,
    enumerable: false,
  });
})();
`
