// Official .hjps extension: OpenAI-compatible /v1/images/generations connector.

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

export async function generateImage(ctx, req) {
  const baseUrl = String(ctx.config.baseUrl || "https://api.openai.com/v1")
    .trim()
    .replace(/\/+$/, "");
  const model = String(ctx.config.model || "gpt-image-1").trim();
  const apiKey = await ctx.secrets.get("apiKey");

  if (!apiKey) {
    throw new Error("请先在「痕迹AI - PS版」管理器的「服务与扩展」中填写 API Key");
  }
  const prompt = String(req.prompt || "").trim();
  if (!prompt) {
    throw new Error("请输入提示词");
  }

  const endpoint = baseUrl.endsWith("/images/generations")
    ? baseUrl
    : `${baseUrl}/images/generations`;

  const body = {
    model,
    prompt,
    n: 1,
    size: resolveSize(req.aspectRatio),
  };

  const data = await ctx.http.fetchJson(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body,
    timeoutMs: 120000,
  });

  const items = Array.isArray(data?.data) ? data.data : [];
  const results = [];
  for (const item of items) {
    if (typeof item?.url === "string" && item.url.trim()) {
      results.push(item.url.trim());
    } else if (typeof item?.b64_json === "string" && item.b64_json.trim()) {
      results.push(`data:image/png;base64,${item.b64_json.trim()}`);
    }
  }
  if (results.length === 0) {
    throw new Error("接口未返回有效图片数据");
  }
  return results;
}
