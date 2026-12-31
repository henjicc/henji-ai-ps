// OpenAI-compatible image generation connector.

function resolveSize(aspectRatio) {
  switch (String(aspectRatio || "").trim()) {
    case "16:9":
    case "4:3":
    case "3:2":
      return "1536x1024";
    case "9:16":
    case "3:4":
    case "2:3":
      return "1024x1536";
    default:
      return "1024x1024";
  }
}

function readErrorDetail(text) {
  if (!text) return "";
  try {
    const parsed = JSON.parse(text);
    const msg = parsed && parsed.error && parsed.error.message;
    if (typeof msg === "string" && msg.trim()) {
      return msg.trim().slice(0, 160);
    }
    return "";
  } catch {
    return "";
  }
}

export async function generateImage(ctx, req) {
  if (req && typeof req.isCancelled === "function" && req.isCancelled()) {
    throw new Error("已取消");
  }

  const baseUrl = String(ctx.config.baseUrl || "https://api.openai.com/v1")
    .trim()
    .replace(/\/+$/, "");
  const model = String(ctx.config.model || "gpt-image-1").trim();
  const apiKey = String((await ctx.secrets.get("apiKey")) || "").trim();

  if (!apiKey) {
    throw new Error("请先在管理器的「服务与扩展」中填写服务密钥");
  }
  const prompt = String((req && req.prompt) || "").trim();
  if (!prompt) {
    throw new Error("请先输入画面描述");
  }

  const endpoint = baseUrl.endsWith("/images/generations")
    ? baseUrl
    : baseUrl + "/images/generations";

  const body = {
    model,
    prompt,
    n: 1,
    size: resolveSize(req && req.aspectRatio),
  };

  const res = await ctx.http.fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
    },
    body,
    timeoutMs: 120000,
  });

  if (req && typeof req.isCancelled === "function" && req.isCancelled()) {
    throw new Error("已取消");
  }

  if (res.status === 401) {
    throw new Error("密钥无效或已失效，请在管理器的「服务与扩展」中重新填写");
  }
  if (res.status === 403) {
    throw new Error("当前账号无权使用该模型或余额不足，请检查服务商账号状态");
  }
  if (res.status === 429) {
    throw new Error("请求过于频繁或额度不足，请稍后再试");
  }
  if (!res.ok) {
    const detail = readErrorDetail(res.text);
    throw new Error(
      detail
        ? "生成失败：" + detail
        : "生成失败，请检查服务地址和模型名称后重试",
    );
  }

  const data = res.json();
  const items = Array.isArray(data && data.data) ? data.data : [];
  const results = [];
  for (const item of items) {
    if (typeof (item && item.url) === "string" && item.url.trim()) {
      results.push(item.url.trim());
    } else if (typeof (item && item.b64_json) === "string" && item.b64_json.trim()) {
      results.push("data:image/png;base64," + item.b64_json.trim());
    }
  }
  if (results.length === 0) {
    throw new Error("未收到生成的图片，请修改描述或更换模型后重试");
  }
  return results;
}
