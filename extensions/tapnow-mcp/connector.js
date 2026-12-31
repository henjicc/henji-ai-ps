const DEFAULT_SERVICE_URL = "https://platform.tapnow.plus/mcp";
const PROTOCOL_VERSION = "2025-03-26";
const CLIENT_INFO = { name: "henji-ai-ps", version: "2.1.0" };

const SCHEMA_STORAGE_KEY = "tapnow_schema_summaries_v1";
const SCHEMA_CONCURRENCY = 4;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const SUBMIT_MAX_RETRIES = 2;
const POLL_WAIT_SECONDS = 20;
const POLL_FETCH_TIMEOUT_MS = 45000;
const POLL_MAX_DURATION_MS = 10 * 60 * 1000;
const POLL_MAX_CONSECUTIVE_ERRORS = 6;
const DOWNLOAD_MAX_RETRIES = 1;
const CANCEL_TIMEOUT_MS = 3500;
const CANCEL_STILL_CHARGING_MSG = "已取消，但 TapNow 已开始生成，仍会扣费";
const CANCEL_MAY_CHARGE_MSG = "已取消，但 TapNow 可能仍会扣费";

const HOSTED_FILE_HOSTS = new Set(["files.tapnow.media", "files.tapnow.plus"]);
const AUTO_VALUES = new Set(["", "auto", "自动", "default", "默认"]);
const TERMINAL_STATUSES = new Set([
  "succeeded",
  "completed",
  "failed",
  "error",
  "canceled",
  "cancelled",
  "input_required",
]);

let rpcIdSeq = 0;
const sessionByUrl = new Map();

class AuthExpiredError extends Error {
  constructor(message = "TapNow 登录已失效，请重新登录") {
    super(message);
    this.name = "AuthExpiredError";
  }
}

class SessionExpiredError extends Error {
  constructor(message = "connection expired") {
    super(message);
    this.name = "SessionExpiredError";
  }
}

class TapNowToolError extends Error {
  constructor(message) {
    super(message);
    this.name = "TapNowToolError";
  }
}

class CancelledError extends Error {
  constructor(message = "已取消生成") {
    super(message);
    this.name = "CancelledError";
  }
}

function getServiceUrl(ctx) {
  return String(ctx?.config?.mcpUrl || DEFAULT_SERVICE_URL).trim() || DEFAULT_SERVICE_URL;
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v != null) return String(v);
  }
  return "";
}

function sanitizeUserText(raw) {
  if (typeof raw !== "string") return "";
  const text = raw.trim();
  if (!text) return "";
  return text
    .replace(/\b(?:mcp|oauth|pkce|bearer|cookie|cdp)\b/gi, "服务")
    .replace(/\brfc\s+\d+/gi, "协议")
    .replace(/\b(?:access[_\s-]?token|refresh[_\s-]?token|id[_\s-]?token|token)\b/gi, "登录凭据")
    .replace(/\bsession(?:[_\s-]?id)?\b/gi, "连接")
    .replace(/授权/g, "登录")
    .replace(/会话/g, "连接")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function pickErrorText(obj) {
  if (typeof obj === "string") return obj.trim();
  if (!obj || typeof obj !== "object") return "";
  for (const key of ["message", "detail", "error_description", "error"]) {
    if (typeof obj[key] === "string" && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  if (obj.error && typeof obj.error === "object") {
    return pickErrorText(obj.error);
  }
  return "";
}

function extractHttpErrorReason(res) {
  const text = String(res?.text || "").trim();
  if (!text || /^<!doctype|<html/i.test(text)) return "";
  try {
    return sanitizeUserText(pickErrorText(JSON.parse(text)));
  } catch {
    return sanitizeUserText(text);
  }
}

function isSessionExpiredText(text) {
  const lower = String(text || "").toLowerCase();
  return (
    lower.includes("session not found") ||
    lower.includes("invalid session") ||
    lower.includes("session expired") ||
    lower.includes("unknown session") ||
    lower.includes("missing session") ||
    lower.includes("mcp-session-id")
  );
}

function isCancelError(err) {
  if (!err) return false;
  if (err instanceof CancelledError) return true;
  const lower = String(err.message || err).toLowerCase();
  return (
    lower.includes("cancel") ||
    lower.includes("abort") ||
    lower.includes("已取消") ||
    lower.includes("调用已取消")
  );
}

function isTimeoutError(err) {
  if (!err) return false;
  const lower = String(err.message || err).toLowerCase();
  return (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("deadline exceeded") ||
    lower.includes("超时")
  );
}

function isRetriableError(err) {
  if (
    !err ||
    err instanceof AuthExpiredError ||
    err instanceof SessionExpiredError ||
    err instanceof TapNowToolError ||
    isCancelError(err)
  ) {
    return false;
  }
  return err.retriable !== false;
}

function parseFiniteNumber(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string" && val.trim() !== "") {
    const num = Number(val);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function parseMoneyField(raw, defaultCurrency = "TAPIES") {
  if (raw == null) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const amount = parseFiniteNumber(raw.amount);
    if (amount === null) return null;
    const currency =
      typeof raw.currency === "string" && raw.currency.trim()
        ? raw.currency.trim()
        : defaultCurrency;
    return { amount, currency };
  }
  const amount = parseFiniteNumber(raw);
  if (amount === null) return null;
  return { amount, currency: defaultCurrency };
}

function formatMoney(money) {
  const num = Number.isInteger(money.amount)
    ? String(money.amount)
    : String(Number(money.amount.toFixed(2)));
  return `${num} ${money.currency}`;
}

function withDetail(prefix, detail) {
  return detail ? `${prefix}（${detail}）` : prefix;
}

function formatServiceError(errObj, fallbackPrefix = "TapNow 请求失败") {
  const code = String(errObj?.code || "").toLowerCase();
  const rawMsg = pickErrorText(errObj);
  const lowerMsg = rawMsg.toLowerCase();
  const clean = sanitizeUserText(rawMsg);

  if (
    /insufficient_(?:balance|credit|fund)/.test(code) ||
    lowerMsg.includes("insufficient balance") ||
    lowerMsg.includes("not enough tapies") ||
    rawMsg.includes("余额不足")
  ) {
    return new TapNowToolError(withDetail("TapNow 余额不足，请充值后重试", clean));
  }

  if (
    /paid_plan|plan_required|subscription|upgrade_required|entitlement/.test(code) ||
    /paid plan|requires a paid|upgrade your plan/.test(lowerMsg) ||
    rawMsg.includes("付费套餐")
  ) {
    return new TapNowToolError(
      withDetail("该模型需要 TapNow 付费套餐才能使用，请升级套餐或切换其他模型", clean),
    );
  }

  if (
    /safety|moderation|content_policy|policy_violation|nsfw|sensitive|blocked/.test(code) ||
    /content policy|safety|moderation|nsfw|policy violation/.test(lowerMsg) ||
    /审核|违规/.test(rawMsg)
  ) {
    return new TapNowToolError(
      withDetail("内容未通过安全审核，请修改提示词或更换参考图后重试", clean),
    );
  }

  if (code.includes("invalid_input") || code.includes("validation")) {
    const fieldDetails = Array.isArray(errObj?.errors)
      ? errObj.errors
          .map((item) => {
            if (typeof item === "string") return item;
            if (item && typeof item === "object") {
              const path = item.path || item.field || "";
              const m = item.message || item.reason || "";
              return path && m ? `${path}: ${m}` : m || path;
            }
            return "";
          })
          .filter(Boolean)
          .slice(0, 3)
          .join("；")
      : "";
    const detail = sanitizeUserText(fieldDetails) || clean;
    return new TapNowToolError(
      detail ? `请求参数无效：${detail}` : "当前参数不受该模型支持，请调整比例或分辨率后重试",
    );
  }

  if (code.includes("rate_limit") || code.includes("too_many_requests") || lowerMsg.includes("rate limit")) {
    return new TapNowToolError("请求过于频繁，请稍后再试");
  }

  if (code.includes("timeout") || lowerMsg.includes("timed out") || lowerMsg.includes("timeout")) {
    return new TapNowToolError("TapNow 生成超时，请稍后重试");
  }

  if (`${code} ${lowerMsg}`.includes("not_found") && `${code} ${lowerMsg}`.includes("capability")) {
    return new TapNowToolError("所选模型当前不可用，请刷新模型列表后重试");
  }

  return new TapNowToolError(clean ? `${fallbackPrefix}：${clean}` : `${fallbackPrefix}，请稍后重试`);
}

function toUserFacingError(err, fallback = "TapNow 请求失败，请稍后重试") {
  if (!err) return new Error(fallback);
  if (
    err instanceof AuthExpiredError ||
    err instanceof CancelledError ||
    err instanceof TapNowToolError
  ) {
    return err;
  }
  if (err instanceof SessionExpiredError) return new Error("TapNow 连接已断开，请稍后重试");
  if (isCancelError(err)) return new CancelledError("已取消生成");
  if (isTimeoutError(err)) return new Error("连接 TapNow 超时，请稍后重试");
  const clean = sanitizeUserText(err.message || String(err));
  return new Error(clean || fallback);
}

function sleepInterruptible(ms, isCancelled) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (isCancelled?.()) {
      reject(new CancelledError("已取消生成"));
      return;
    }
    const deadline = Date.now() + ms;
    const step = () => {
      if (isCancelled?.()) {
        reject(new CancelledError("已取消生成"));
        return;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        resolve();
        return;
      }
      setTimeout(step, Math.min(left, 100));
    };
    setTimeout(step, Math.min(ms, 100));
  });
}

function parseRpcBody(res, expectedId) {
  const ct = getHeader(res.headers, "content-type").toLowerCase();
  const text = String(res.text || "").trim();
  if (!text) return null;

  if (ct.includes("text/event-stream") || text.startsWith("event:") || text.startsWith("data:")) {
    let matched = null;
    let lastRpc = null;
    for (const block of text.split(/\r?\n\r?\n/)) {
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
        }
      }
      const dataStr = dataLines.join("\n").trim();
      if (!dataStr || dataStr === "[DONE]") continue;
      try {
        const parsed = JSON.parse(dataStr);
        if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
          lastRpc = parsed;
          if (expectedId !== undefined && parsed.id === expectedId) {
            matched = parsed;
          }
        }
      } catch {
        // Ignore non-JSON SSE heartbeat frames
      }
    }
    if (matched) return matched;
    if (lastRpc) return lastRpc;
  }

  return JSON.parse(text);
}

function extractToolPayload(rpcResult) {
  if (!rpcResult || typeof rpcResult !== "object") return null;
  if (rpcResult.structuredContent != null) {
    return rpcResult.structuredContent;
  }
  if (Array.isArray(rpcResult.content)) {
    const joined = rpcResult.content
      .filter((item) => item?.type === "text" && typeof item.text === "string")
      .map((item) => item.text)
      .join("\n")
      .trim();
    if (!joined) return null;
    try {
      return JSON.parse(joined);
    } catch {
      return { message: joined };
    }
  }
  return rpcResult;
}

async function postRpc(ctx, serviceUrl, sessionId, payload, timeoutMs) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId;
  }

  let res;
  try {
    res = await ctx.http.fetch(serviceUrl, {
      method: "POST",
      headers,
      body: payload,
      useOAuthToken: true,
      timeoutMs,
    });
  } catch (err) {
    if (isCancelError(err)) throw new CancelledError("已取消生成");
    const wrapped = new Error(err?.message || "网络请求失败");
    wrapped.retriable = true;
    throw wrapped;
  }

  if (res.status === 401) {
    throw new AuthExpiredError("TapNow 登录已失效，请重新登录");
  }

  if (res.status === 403) {
    const reason = extractHttpErrorReason(res);
    throw new TapNowToolError(
      reason ? `没有权限或需要套餐：${reason}` : "没有权限或需要套餐，请检查账号权限或套餐",
    );
  }

  if (sessionId && (res.status === 404 || res.status === 410)) {
    throw new SessionExpiredError(`HTTP ${res.status}`);
  }

  if (sessionId && res.status === 400 && isSessionExpiredText(res.text)) {
    throw new SessionExpiredError(res.text);
  }

  if (!res.ok) {
    const err = new Error(`服务返回异常（HTTP ${res.status}）`);
    err.retriable = res.status === 408 || res.status === 502 || res.status === 503 || res.status === 504;
    throw err;
  }

  const nextSessionId = getHeader(res.headers, "mcp-session-id") || sessionId || "";
  if (res.status === 202 && !String(res.text || "").trim()) {
    return { sessionId: nextSessionId, result: null };
  }

  let parsed;
  try {
    parsed = parseRpcBody(res, payload.id);
  } catch {
    const err = new Error("服务返回了无法解析的数据");
    err.retriable = true;
    throw err;
  }

  if (parsed?.error) {
    const msg = pickErrorText(parsed.error);
    if (sessionId && isSessionExpiredText(msg)) {
      throw new SessionExpiredError(msg);
    }
    throw formatServiceError(parsed.error, "TapNow 服务返回错误");
  }

  return { sessionId: nextSessionId, result: parsed?.result ?? parsed };
}

function getSessionEntry(serviceUrl) {
  let entry = sessionByUrl.get(serviceUrl);
  if (!entry) {
    entry = { sessionId: "", initPromise: null };
    sessionByUrl.set(serviceUrl, entry);
  }
  return entry;
}

async function initializeSession(ctx, serviceUrl) {
  const initRes = await postRpc(
    ctx,
    serviceUrl,
    "",
    {
      jsonrpc: "2.0",
      id: ++rpcIdSeq,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
    },
    30000,
  );
  const sessionId = initRes.sessionId || "";

  try {
    await postRpc(
      ctx,
      serviceUrl,
      sessionId,
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      15000,
    );
  } catch (err) {
    if (err instanceof AuthExpiredError || err instanceof CancelledError) throw err;
  }

  return sessionId;
}

async function ensureSession(ctx, serviceUrl, failedSessionId = "") {
  const entry = getSessionEntry(serviceUrl);
  if (entry.sessionId && entry.sessionId !== failedSessionId) {
    return entry.sessionId;
  }
  if (!entry.initPromise) {
    if (failedSessionId && entry.sessionId === failedSessionId) {
      entry.sessionId = "";
    }
    entry.initPromise = initializeSession(ctx, serviceUrl)
      .then((sid) => {
        entry.sessionId = sid;
        return sid;
      })
      .finally(() => {
        entry.initPromise = null;
      });
  }
  return entry.initPromise;
}

async function callTool(ctx, serviceUrl, toolName, args, opts = {}) {
  const timeoutMs = opts.timeoutMs || 60000;
  let sessionId = await ensureSession(ctx, serviceUrl);

  const invokeOnce = async (sid) => {
    if (opts.isCancelled?.()) throw new CancelledError("已取消生成");
    opts.onBeforeSend?.();
    const res = await postRpc(
      ctx,
      serviceUrl,
      sid,
      {
        jsonrpc: "2.0",
        id: ++rpcIdSeq,
        method: "tools/call",
        params: { name: toolName, arguments: args || {} },
      },
      timeoutMs,
    );
    if (res.sessionId && res.sessionId !== sid) {
      getSessionEntry(serviceUrl).sessionId = res.sessionId;
    }
    return res.result;
  };

  let rpcResult;
  try {
    rpcResult = await invokeOnce(sessionId);
  } catch (err) {
    if (!(err instanceof SessionExpiredError)) throw err;
    opts.onSessionExpired?.();
    sessionId = await ensureSession(ctx, serviceUrl, sessionId);
    rpcResult = await invokeOnce(sessionId);
  }

  const payload = extractToolPayload(rpcResult);
  if (rpcResult?.isError) {
    const errObj =
      payload && typeof payload === "object"
        ? payload.error && typeof payload.error === "object"
          ? { ...payload.error, errors: payload.errors || payload.error.errors }
          : payload
        : { message: String(payload || "") };
    throw formatServiceError(errObj, "TapNow 请求失败");
  }

  return payload;
}

function dedupeStrings(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const s = String(item ?? "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function dedupeResolutions(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const indexByKey = new Map();
  for (const item of list) {
    const s = String(item ?? "").trim();
    if (!s) continue;
    const key = s.toLowerCase();
    const existingIdx = indexByKey.get(key);
    if (existingIdx === undefined) {
      indexByKey.set(key, out.length);
      out.push(s);
    } else if (s === s.toUpperCase() && out[existingIdx] !== out[existingIdx].toUpperCase()) {
      out[existingIdx] = s;
    }
  }
  return out;
}

function matchAllowedValue(raw, allowedValues) {
  const s = String(raw ?? "").trim();
  if (AUTO_VALUES.has(s.toLowerCase()) || !Array.isArray(allowedValues)) return null;
  if (allowedValues.includes(s)) return s;
  const lower = s.toLowerCase();
  return allowedValues.find((v) => String(v).toLowerCase() === lower) ?? null;
}

function buildSummaryFromSchema(schemaDoc, quickInput) {
  const base = {
    fields: ["prompt"],
    aspectRatios: [],
    resolutions: [],
    defaultResolution: "",
    referenceImagesType: "array",
    maxRefImages: null,
    minOutputs: 1,
    maxOutputs: 4,
    complete: false,
  };

  const props = schemaDoc?.input_schema?.properties;
  if (props && typeof props === "object") {
    const refProp = props.reference_images;
    const numProp = props.num_outputs;
    return {
      ...base,
      fields: Object.keys(props),
      aspectRatios: dedupeStrings(props.aspect_ratio?.enum),
      resolutions: dedupeStrings(props.resolution?.enum),
      defaultResolution:
        typeof props.resolution?.default === "string" ? props.resolution.default.trim() : "",
      referenceImagesType: refProp?.type || "array",
      maxRefImages:
        typeof refProp?.maxItems === "number" && refProp.maxItems > 0 ? refProp.maxItems : null,
      minOutputs: typeof numProp?.minimum === "number" ? numProp.minimum : 1,
      maxOutputs: typeof numProp?.maximum === "number" ? numProp.maximum : 4,
      complete: true,
    };
  }

  const qFields = quickInput?.fields;
  if (qFields && typeof qFields === "object") {
    return {
      ...base,
      fields: Object.keys(qFields),
      aspectRatios: dedupeStrings(qFields.aspect_ratio),
      resolutions: dedupeStrings(qFields.resolution),
      defaultResolution:
        typeof quickInput?.example?.resolution === "string"
          ? quickInput.example.resolution.trim()
          : "",
    };
  }

  return base;
}

function buildModelEntry(cap, summary) {
  const fieldSet = new Set(summary.fields || []);
  const supportedRatios = summary.aspectRatios || [];
  const resolutionOptions = dedupeResolutions(summary.resolutions || []);
  const supportsRef = fieldSet.has("reference_images");
  const maxRefs = summary.maxRefImages || 4;

  const entry = {
    id: String(cap.id).trim(),
    name: String(cap.title || cap.name || cap.id).trim(),
    kind: "image",
    capabilities: {
      generate: true,
      edit: supportsRef,
      ref_images: supportsRef,
      ref_images_generate: supportsRef,
      maxRefImages: supportsRef ? maxRefs : 0,
      maxRefImagesGenerate: supportsRef ? maxRefs : 0,
      resolution: resolutionOptions.length > 0,
      negative_prompt: fieldSet.has("negative_prompt"),
      google_search: fieldSet.has("enable_google_search"),
    },
  };

  if (supportedRatios.length > 0) {
    entry.supportedRatios = supportedRatios;
  }
  if (resolutionOptions.length > 0) {
    entry.resolutionOptions = resolutionOptions;
    const matchedDefault = matchAllowedValue(summary.defaultResolution, resolutionOptions);
    if (matchedDefault) {
      entry.defaultParams = { resolution: matchedDefault };
    }
  }
  return entry;
}

function extractModelSlug(capId) {
  const clean = String(capId || "").trim().toLowerCase();
  const slash = clean.lastIndexOf("/");
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

function parseVersionString(raw) {
  if (!raw) return null;
  const parts = String(raw)
    .split(".")
    .map((p) => Number(p));
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return null;
  return parts;
}

function compareVersions(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const na = a[i] ?? 0;
    const nb = b[i] ?? 0;
    if (na !== nb) return na - nb;
  }
  return 0;
}

function extractLeadingVersion(tail) {
  const match = /(?:^|[-_])v?(\d+(?:\.\d+)*)(?=$|[-_])/i.exec(tail);
  return match ? parseVersionString(match[1]) : null;
}

function classifyTapNowModel(capId) {
  const slug = extractModelSlug(capId);
  if (!slug) return { series: "", version: null };

  if (/^tap-image(?:$|[-_])/.test(slug)) {
    const rest = slug.slice("tap-image".length);
    return { series: "tap-image", version: extractLeadingVersion(rest) };
  }

  if (/^tap-nano(?:$|[-_])/.test(slug)) {
    const rest = slug.slice("tap-nano".length);
    return { series: "tap-nano", version: extractLeadingVersion(rest) };
  }

  if (/^youchuan-niji(?:$|[-_\d])/.test(slug)) {
    const rest = slug.slice("youchuan-niji".length);
    const m = /^[-_]?v?(\d+(?:\.\d+)*)(?=$|[-_])/.exec(rest);
    return { series: "youchuan-niji", version: m ? parseVersionString(m[1]) : null };
  }

  if (/^youchuan-v(?:\d|$|[-_])/.test(slug)) {
    const rest = slug.slice("youchuan-v".length);
    const m = /^[-_]?(\d+(?:\.\d+)*)(?=$|[-_])/.exec(rest);
    return { series: "youchuan-v", version: m ? parseVersionString(m[1]) : null };
  }

  if (/^ideogram(?:$|[-_])/.test(slug)) {
    const rest = slug.slice("ideogram".length);
    return { series: "ideogram", version: extractLeadingVersion(rest) };
  }

  if (/^seedream(?:$|[-_])/.test(slug)) {
    const rest = slug.slice("seedream".length);
    const isFlash = /(?:^|[-_])flash(?:$|[-_])/.test(rest);
    return {
      series: isFlash ? "seedream-flash" : "seedream",
      version: extractLeadingVersion(rest),
    };
  }

  const tokens = slug.split(/[-_]+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const vMatch = /^v?(\d+(?:\.\d+)*)$/.exec(tokens[i]);
    if (vMatch) {
      const seriesTokens = tokens.filter((_, idx) => idx !== i);
      return {
        series: seriesTokens.length > 0 ? seriesTokens.join("-") : slug,
        version: parseVersionString(vMatch[1]),
      };
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    const pvMatch = /^([a-z])(\d+(?:\.\d+)*)$/.exec(tokens[i]);
    if (pvMatch) {
      const seriesTokens = tokens.map((tok, idx) => (idx === i ? pvMatch[1] : tok));
      return {
        series: seriesTokens.join("-"),
        version: parseVersionString(pvMatch[2]),
      };
    }
  }
  return { series: slug, version: null };
}

function applyTapNowDefaultHidden(models) {
  const classified = models.map((model) => ({
    model,
    info: classifyTapNowModel(model.id),
  }));

  const maxVersionBySeries = new Map();
  for (const { info } of classified) {
    if (!info.series || !info.version) continue;
    const prev = maxVersionBySeries.get(info.series);
    if (!prev || compareVersions(info.version, prev) > 0) {
      maxVersionBySeries.set(info.series, info.version);
    }
  }

  return classified.map(({ model, info }) => {
    const maxVer = info.series ? maxVersionBySeries.get(info.series) : null;
    if (!maxVer) return model;
    if (!info.version || compareVersions(info.version, maxVer) < 0) {
      return { ...model, defaultHidden: true };
    }
    return model;
  });
}

function readSchemaCache(ctx) {
  try {
    const raw = ctx.storage.get(SCHEMA_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed?.schemas && typeof parsed.schemas === "object" ? parsed.schemas : {};
  } catch {
    return {};
  }
}

function writeSchemaCache(ctx, schemas) {
  try {
    ctx.storage.set(SCHEMA_STORAGE_KEY, JSON.stringify({ updatedAt: Date.now(), schemas }));
  } catch {
    // Cache write failure does not block model listing or generation
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  let fatalError = null;

  const runWorker = async () => {
    while (!fatalError) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (err) {
        if (err instanceof AuthExpiredError || err instanceof CancelledError) {
          fatalError = err;
          return;
        }
        results[idx] = null;
      }
    }
  };

  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, runWorker));
  if (fatalError) throw fatalError;
  return results;
}

function isHostedTapNowUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      HOSTED_FILE_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function parseDataUrl(input) {
  const match = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]+)$/i.exec(input);
  if (!match) return null;
  const contentType = String(match[1] || "image/png").trim().toLowerCase() || "image/png";
  const base64 = match[2].replace(/\s+/g, "");
  return { contentType, base64 };
}

function base64ByteLength(b64) {
  if (!b64) return 0;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function extensionFromMime(mime) {
  const lower = String(mime || "").toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("gif")) return "gif";
  return "png";
}

function inferImageMime(headerCt, base64, artifactMeta, sourceUrl) {
  const mainHeader = String(headerCt || "").split(";")[0].trim().toLowerCase();
  if (mainHeader.startsWith("image/")) return mainHeader;

  if (base64.startsWith("iVBORw0KGgo")) return "image/png";
  if (base64.startsWith("/9j/")) return "image/jpeg";
  if (base64.startsWith("UklGR")) return "image/webp";
  if (base64.startsWith("R0lGOD")) return "image/gif";

  const metaCt = String(artifactMeta?.content_type || "").split(";")[0].trim().toLowerCase();
  if (metaCt.startsWith("image/")) return metaCt;

  const cleanUrl = String(sourceUrl || "").split(/[?#]/)[0].toLowerCase();
  if (cleanUrl.endsWith(".jpg") || cleanUrl.endsWith(".jpeg")) return "image/jpeg";
  if (cleanUrl.endsWith(".webp")) return "image/webp";
  if (cleanUrl.endsWith(".gif")) return "image/gif";
  return "image/png";
}

async function uploadReferenceImages(ctx, serviceUrl, images, maxRefImages, isCancelled) {
  const limit = maxRefImages > 0 ? Math.min(images.length, maxRefImages) : images.length;
  const uploaded = [];

  for (let i = 0; i < limit; i++) {
    if (isCancelled()) throw new CancelledError("已取消生成");
    const raw = images[i];

    if (isHostedTapNowUrl(raw)) {
      uploaded.push(raw);
      continue;
    }

    let uploadArgs;
    if (/^https?:\/\//i.test(raw)) {
      uploadArgs = { source_url: raw };
    } else {
      const parsed = parseDataUrl(raw);
      if (!parsed || !parsed.base64) {
        throw new TapNowToolError("参考图格式无效，请重新选择图片后重试");
      }
      if (base64ByteLength(parsed.base64) > MAX_UPLOAD_BYTES) {
        throw new TapNowToolError("参考图大小超过 10 MiB 限制，请压缩图片或缩小选区后重试");
      }
      uploadArgs = {
        data_base64: parsed.base64,
        filename: `reference-${i + 1}.${extensionFromMime(parsed.contentType)}`,
        content_type: parsed.contentType,
      };
    }

    const res = await callTool(ctx, serviceUrl, "upload_file", uploadArgs, { timeoutMs: 60000 });
    const fileUrl = String(res?.url || res?.file?.url || "").trim();
    if (!fileUrl) {
      throw new TapNowToolError("参考图上传失败，未返回有效图片地址");
    }
    uploaded.push(fileUrl);
  }

  return uploaded;
}

function buildGenerateInput(req, summary, referenceUrls) {
  const allowed = new Set(summary.fields || ["prompt"]);
  const input = { prompt: String(req.prompt || "").trim() };

  if (allowed.has("aspect_ratio") && req.aspectRatio) {
    if (summary.aspectRatios?.length > 0) {
      const matched = matchAllowedValue(req.aspectRatio, summary.aspectRatios);
      if (matched) input.aspect_ratio = matched;
    } else {
      const clean = String(req.aspectRatio).trim();
      if (!AUTO_VALUES.has(clean.toLowerCase())) {
        input.aspect_ratio = clean;
      }
    }
  }

  if (allowed.has("resolution") && req.resolution && summary.resolutions?.length > 0) {
    const matched = matchAllowedValue(req.resolution, summary.resolutions);
    if (matched) input.resolution = matched;
  }

  if (allowed.has("reference_images") && referenceUrls.length > 0) {
    input.reference_images =
      summary.referenceImagesType === "string" ? referenceUrls[0] : referenceUrls;
  }

  const extra = req.params && typeof req.params === "object" ? req.params : {};
  if (allowed.has("negative_prompt") && typeof extra.negativePrompt === "string") {
    const neg = extra.negativePrompt.trim();
    if (neg) input.negative_prompt = neg;
  }

  if (allowed.has("enable_google_search") && typeof extra.googleSearch === "boolean") {
    input.enable_google_search = extra.googleSearch;
  }

  if (allowed.has("num_outputs")) {
    const rawCount = extra.count ?? extra.quantity;
    if (typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount > 1) {
      input.num_outputs = Math.min(
        summary.maxOutputs || 4,
        Math.max(summary.minOutputs || 1, Math.round(rawCount)),
      );
    }
  }

  return input;
}

function unwrapTaskObject(raw) {
  if (!raw || typeof raw !== "object") return {};
  return raw.task && typeof raw.task === "object" && !raw.status ? raw.task : raw;
}

function extractImageArtifacts(task) {
  const list = Array.isArray(task.artifacts)
    ? task.artifacts
    : Array.isArray(task.outputs)
      ? task.outputs
      : [];

  const out = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      out.push({ url: item.trim(), meta: null });
    } else if (item && typeof item === "object" && typeof item.url === "string" && item.url.trim()) {
      if (String(item.type || "image").toLowerCase() === "image") {
        out.push({ url: item.url.trim(), meta: item.meta || null });
      }
    }
  }
  return out;
}

async function downloadArtifactAsDataUrl(ctx, artifact, isCancelled) {
  const url = artifact.url;
  if (/^data:image\//i.test(url)) return url;

  let lastErr = null;
  for (let attempt = 0; attempt <= DOWNLOAD_MAX_RETRIES; attempt++) {
    if (isCancelled()) throw new CancelledError("已取消生成");
    try {
      const res = await ctx.http.fetch(url, {
        method: "GET",
        responseType: "base64",
        timeoutMs: 60000,
      });
      if (!res.ok) {
        const err = new Error(`下载生成图片失败（HTTP ${res.status}）`);
        err.retriable = res.status >= 500 || res.status === 408;
        throw err;
      }
      const base64 = String(res.base64 || "").trim();
      if (!base64) {
        throw new Error("下载生成图片失败：返回内容为空");
      }
      const mime = inferImageMime(getHeader(res.headers, "content-type"), base64, artifact.meta, url);
      return `data:${mime};base64,${base64}`;
    } catch (err) {
      if (isCancelled() || isCancelError(err)) throw new CancelledError("已取消生成");
      lastErr = err;
      if (attempt < DOWNLOAD_MAX_RETRIES && isRetriableError(err)) {
        await sleepInterruptible(800, isCancelled);
        continue;
      }
      break;
    }
  }

  throw toUserFacingError(lastErr, "下载生成图片失败，请稍后重试");
}

function formatSpendConfirmationError(task) {
  const question = task?.question && typeof task.question === "object" ? task.question : null;
  const cleanText = sanitizeUserText(typeof question?.text === "string" ? question.text : "");
  const money = parseMoneyField(question?.estimate ?? question?.cost);
  const detail = cleanText || (money ? `预计花费 ${formatMoney(money)}` : "");

  if (question?.kind === "spend_confirmation") {
    return new TapNowToolError(
      detail
        ? `TapNow 需要确认此次生成费用，已自动取消任务（未扣费）：${detail}`
        : "TapNow 需要确认此次生成费用，已自动取消任务（未扣费）",
    );
  }
  return new TapNowToolError(
    detail ? `该任务需要额外确认，已自动取消：${detail}` : "该任务需要额外确认，已自动取消",
  );
}

export async function listModels(ctx) {
  const serviceUrl = getServiceUrl(ctx);
  try {
    const searchData = await callTool(
      ctx,
      serviceUrl,
      "search_capabilities",
      { modality: "image", kind: "model", limit: 100 },
      { timeoutMs: 30000 },
    );

    const caps = Array.isArray(searchData?.capabilities)
      ? searchData.capabilities.filter((c) => c && typeof c.id === "string" && c.id.trim())
      : [];

    if (caps.length === 0) {
      throw new TapNowToolError("未获取到可用模型列表，请稍后重试");
    }

    const schemaMap = {};
    const mapped = await mapWithConcurrency(caps, SCHEMA_CONCURRENCY, async (cap) => {
      const capId = cap.id.trim();
      let summary;
      try {
        const schemaDoc = await callTool(
          ctx,
          serviceUrl,
          "get_capability_schema",
          { capability: capId },
          { timeoutMs: 25000 },
        );
        summary = buildSummaryFromSchema(schemaDoc, cap.quick_input);
      } catch (err) {
        if (err instanceof AuthExpiredError || err instanceof CancelledError) throw err;
        summary = buildSummaryFromSchema(null, cap.quick_input);
      }
      schemaMap[capId] = summary;
      return buildModelEntry(cap, summary);
    });

    writeSchemaCache(ctx, schemaMap);
    const models = applyTapNowDefaultHidden(mapped.filter(Boolean));
    if (models.length === 0) {
      throw new TapNowToolError("未能解析出可用模型，请稍后重试");
    }
    return models;
  } catch (err) {
    throw toUserFacingError(err, "获取 TapNow 模型列表失败，请稍后重试");
  }
}

export async function generateImage(ctx, req) {
  const prompt = String(req?.prompt || "").trim();
  if (!prompt) throw new Error("请输入提示词");

  const modelId = String(req?.modelId || "").trim();
  if (!modelId) throw new Error("请先选择模型");

  const isCancelled = typeof req?.isCancelled === "function" ? req.isCancelled : () => false;
  if (isCancelled()) throw new CancelledError("已取消生成");

  const serviceUrl = getServiceUrl(ctx);
  let taskId = "";
  let taskTerminal = false;
  let taskSucceeded = false;
  let cancelSent = false;
  let submitAttempted = false;
  let cancelWarningShown = false;

  const warnOnce = (message) => {
    if (cancelWarningShown) return;
    cancelWarningShown = true;
    try {
      if (typeof ctx?.toast === "function") {
        ctx.toast(message, "warning");
      }
    } catch {
      // 提示失败不得影响取消结果
    }
  };

  // 宿主取消后提供 5 秒收尾时间；cancel_task 直接单次短超时发送，失败不影响取消结果
  const cancelTaskOnce = async ({ notifyUser = false } = {}) => {
    if (!taskId || taskTerminal || cancelSent) return;
    cancelSent = true;
    try {
      const rpcRes = await postRpc(
        ctx,
        serviceUrl,
        getSessionEntry(serviceUrl).sessionId,
        {
          jsonrpc: "2.0",
          id: ++rpcIdSeq,
          method: "tools/call",
          params: { name: "cancel_task", arguments: { task_id: taskId } },
        },
        CANCEL_TIMEOUT_MS,
      );
      if (rpcRes.sessionId) {
        getSessionEntry(serviceUrl).sessionId = rpcRes.sessionId;
      }
      const rpcResult = rpcRes.result;
      if (!rpcResult || typeof rpcResult !== "object") {
        if (notifyUser) warnOnce(CANCEL_MAY_CHARGE_MSG);
        return;
      }
      const payload = extractToolPayload(rpcResult);
      if (rpcResult.isError) {
        if (notifyUser) {
          const errText = pickErrorText(payload);
          warnOnce(
            errText && isTimeoutError({ message: errText })
              ? CANCEL_MAY_CHARGE_MSG
              : CANCEL_STILL_CHARGING_MSG,
          );
        }
        return;
      }
      const task = unwrapTaskObject(payload);
      const status = String(task?.status || "").trim().toLowerCase();
      if (status === "canceled" || status === "cancelled") {
        return;
      }
      if (notifyUser) {
        warnOnce(status ? CANCEL_STILL_CHARGING_MSG : CANCEL_MAY_CHARGE_MSG);
      }
    } catch (err) {
      if (notifyUser) {
        const msg =
          err instanceof TapNowToolError &&
          /already started|cannot be stopped|cannot be cancel|cannot cancel/i.test(err.message)
            ? CANCEL_STILL_CHARGING_MSG
            : CANCEL_MAY_CHARGE_MSG;
        warnOnce(msg);
      }
    }
  };

  try {
    // 1. 读取参数定义缓存，缺失或降级缓存时补查一次 schema
    const cachedSchemas = readSchemaCache(ctx);
    let summary = cachedSchemas[modelId];
    if (!summary || !summary.complete) {
      const schemaDoc = await callTool(
        ctx,
        serviceUrl,
        "get_capability_schema",
        { capability: modelId },
        { timeoutMs: 25000 },
      );
      summary = buildSummaryFromSchema(schemaDoc, null);
      cachedSchemas[modelId] = summary;
      writeSchemaCache(ctx, cachedSchemas);
    }

    if (isCancelled()) throw new CancelledError("已取消生成");

    // 2. 上传参考图（仅当模型声明了 reference_images 字段）
    const inputImages = Array.isArray(req.inputImages)
      ? req.inputImages.map((u) => (typeof u === "string" ? u.trim() : "")).filter(Boolean)
      : [];
    let referenceUrls = [];
    if (inputImages.length > 0) {
      if ((summary.fields || []).includes("reference_images")) {
        referenceUrls = await uploadReferenceImages(
          ctx,
          serviceUrl,
          inputImages,
          summary.maxRefImages,
          isCancelled,
        );
      } else if (req.isEditMode) {
        throw new TapNowToolError("当前模型不支持参考图或改图，请切换支持参考图的模型");
      }
    }

    if (isCancelled()) throw new CancelledError("已取消生成");

    // 3. 提交任务（网络重试复用同一 idempotency_key，新的触发用新 UUID）
    const input = buildGenerateInput(req, summary, referenceUrls);
    const idempotencyKey = crypto.randomUUID();

    let task = null;
    for (let attempt = 0; attempt <= SUBMIT_MAX_RETRIES; attempt++) {
      if (isCancelled()) throw new CancelledError("已取消生成");
      try {
        const submitted = await callTool(
          ctx,
          serviceUrl,
          "submit_task",
          { capability: modelId, input, idempotency_key: idempotencyKey },
          {
            timeoutMs: 45000,
            isCancelled,
            onBeforeSend: () => {
              submitAttempted = true;
            },
            onSessionExpired: () => {
              submitAttempted = false;
            },
          },
        );
        task = unwrapTaskObject(submitted);
        break;
      } catch (err) {
        if (isCancelled() || isCancelError(err)) throw new CancelledError("已取消生成");
        if (attempt < SUBMIT_MAX_RETRIES && isRetriableError(err)) {
          await sleepInterruptible(800 * (attempt + 1), isCancelled);
          continue;
        }
        throw err;
      }
    }

    taskId = String(task?.task_id || task?.id || "").trim();
    if (!taskId) {
      throw new TapNowToolError("TapNow 未返回任务编号，请稍后重试");
    }

    // 4. 拿到 task_id 后只轮询 get_task，绝不重复提交
    const deadline = Date.now() + POLL_MAX_DURATION_MS;
    let consecutiveErrors = 0;

    while (true) {
      const status = String(task?.status || "").toLowerCase();

      if (status === "succeeded" || status === "completed") {
        taskTerminal = true;
        taskSucceeded = true;
        break;
      }

      if (status === "failed" || status === "error") {
        taskTerminal = true;
        const errObj =
          task?.error && typeof task.error === "object"
            ? task.error
            : { message: pickErrorText(task) };
        throw formatServiceError(errObj, "TapNow 生成失败");
      }

      if (status === "canceled" || status === "cancelled") {
        taskTerminal = true;
        throw new CancelledError("生成任务已取消");
      }

      if (status === "input_required") {
        await cancelTaskOnce({ notifyUser: false });
        taskTerminal = true;
        throw formatSpendConfirmationError(task);
      }

      if (isCancelled()) {
        await cancelTaskOnce({ notifyUser: true });
        throw new CancelledError("已取消生成");
      }

      if (Date.now() >= deadline) {
        await cancelTaskOnce({ notifyUser: false });
        taskTerminal = true;
        throw new TapNowToolError("TapNow 生成超时，请稍后重试");
      }

      const startedAt = Date.now();
      try {
        const polled = await callTool(
          ctx,
          serviceUrl,
          "get_task",
          { task_id: taskId, wait_seconds: POLL_WAIT_SECONDS },
          { timeoutMs: POLL_FETCH_TIMEOUT_MS },
        );
        consecutiveErrors = 0;
        task = unwrapTaskObject(polled);
      } catch (err) {
        if (isCancelled() || isCancelError(err)) {
          await cancelTaskOnce({ notifyUser: true });
          throw new CancelledError("已取消生成");
        }
        if (err instanceof AuthExpiredError || err instanceof TapNowToolError) throw err;
        consecutiveErrors += 1;
        if (!isRetriableError(err) || consecutiveErrors > POLL_MAX_CONSECUTIVE_ERRORS) {
          throw toUserFacingError(err, "查询生成进度失败，请稍后重试");
        }
        await sleepInterruptible(Math.min(5000, 1000 * consecutiveErrors), isCancelled);
        continue;
      }

      if (isCancelled()) {
        await cancelTaskOnce({ notifyUser: true });
        throw new CancelledError("已取消生成");
      }

      const nextStatus = String(task?.status || "").toLowerCase();
      if (!TERMINAL_STATUSES.has(nextStatus) && Date.now() - startedAt < 300) {
        await sleepInterruptible(500, isCancelled);
      }
    }

    // 5. 产物链接会过期，完成后立即下载
    const artifacts = extractImageArtifacts(task);
    if (artifacts.length === 0) {
      throw new TapNowToolError("生成完成但未返回图片结果");
    }

    const dataUrls = [];
    for (const artifact of artifacts) {
      dataUrls.push(await downloadArtifactAsDataUrl(ctx, artifact, isCancelled));
    }
    return dataUrls;
  } catch (err) {
    if (isCancelled() || isCancelError(err)) {
      if (taskId) {
        if (!taskTerminal) {
          await cancelTaskOnce({ notifyUser: true });
        } else if (taskSucceeded && isCancelled()) {
          warnOnce(CANCEL_STILL_CHARGING_MSG);
        }
      } else if (submitAttempted) {
        warnOnce(CANCEL_MAY_CHARGE_MSG);
      }
      throw new CancelledError("已取消生成");
    }
    throw toUserFacingError(err, "TapNow 生图失败，请稍后重试");
  }
}

export async function runProviderAction(ctx, actionId) {
  if (actionId !== "balance") {
    return { success: false, message: "不支持的操作" };
  }

  const serviceUrl = getServiceUrl(ctx);
  try {
    const data = await callTool(ctx, serviceUrl, "get_balance", {}, { timeoutMs: 25000 });
    const money = parseMoneyField(data?.available ?? data?.total);
    if (!money) {
      return { success: false, message: "未能获取余额信息，请稍后重试" };
    }

    return {
      success: true,
      details: [{ label: "余额", value: formatMoney(money) }],
    };
  } catch (err) {
    if (err instanceof AuthExpiredError) {
      return {
        success: false,
        authExpired: true,
        message: err.message,
      };
    }
    const friendly = toUserFacingError(err, "获取余额失败，请稍后重试");
    return { success: false, message: friendly.message };
  }
}
