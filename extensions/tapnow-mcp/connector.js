// Official .hjps extension: TapNow Remote MCP (Streamable HTTP + OAuth 2.1 PKCE).

function parseMcpResponseBody(res) {
  const ct = String(res.headers?.["content-type"] || "").toLowerCase();
  const text = String(res.text || "").trim();
  if (!text) return null;

  if (ct.includes("text/event-stream") || text.startsWith("event:") || text.startsWith("data:")) {
    let lastJson = null;
    for (const block of text.split(/\r?\n\r?\n/)) {
      let dataStr = "";
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          dataStr += line.slice(5).trim();
        }
      }
      if (!dataStr || dataStr === "[DONE]") continue;
      try {
        const parsed = JSON.parse(dataStr);
        if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
          lastJson = parsed;
        }
      } catch {
        // Ignore non-JSON SSE heartbeat frames
      }
    }
    if (lastJson) return lastJson;
  }

  return JSON.parse(text);
}

async function mcpPost(ctx, mcpUrl, sessionId, payload, timeoutMs = 120000) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId;
  }

  const res = await ctx.http.fetch(mcpUrl, {
    method: "POST",
    headers,
    body: payload,
    useOAuthToken: true,
    timeoutMs,
  });

  if (res.status === 401 || res.status === 403) {
    throw new Error("TapNow MCP 授权未通过或已过期，请在管理器「服务与扩展 → TapNow MCP」中点击「授权登录」");
  }
  if (!res.ok) {
    throw new Error(`TapNow MCP 返回 HTTP ${res.status}：${String(res.text || res.statusText).slice(0, 260)}`);
  }

  const nextSession =
    res.headers?.["mcp-session-id"] ||
    res.headers?.["Mcp-Session-Id"] ||
    sessionId ||
    "";

  const parsed = parseMcpResponseBody(res);
  if (parsed?.error) {
    throw new Error(parsed.error.message || JSON.stringify(parsed.error));
  }
  return { sessionId: nextSession, result: parsed?.result ?? parsed };
}

async function openMcpSession(ctx) {
  const mcpUrl = String(ctx.config.mcpUrl || "https://platform.tapnow.plus/mcp").trim();
  const init = await mcpPost(
    ctx,
    mcpUrl,
    "",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "henji-ai-ps", version: "0.4.0" },
      },
    },
    30000,
  );

  // Send initialized notification (best effort; some MCP servers return 202 with empty body).
  try {
    await mcpPost(
      ctx,
      mcpUrl,
      init.sessionId,
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      15000,
    );
  } catch {
    // Ignore 202/empty notification responses
  }

  const listRes = await mcpPost(
    ctx,
    mcpUrl,
    init.sessionId,
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    30000,
  );
  const tools = Array.isArray(listRes.result?.tools) ? listRes.result.tools : [];
  return { mcpUrl, sessionId: listRes.sessionId || init.sessionId, tools };
}

function pickImageGenerationTool(tools) {
  const scored = tools
    .map((tool) => {
      const name = String(tool?.name || "").toLowerCase();
      const desc = String(tool?.description || "").toLowerCase();
      let score = 0;
      if (name.includes("image") && (name.includes("gen") || name.includes("create") || name.includes("draw"))) score += 100;
      else if (name.includes("generate_image") || name.includes("text_to_image") || name.includes("create_image")) score += 120;
      else if (name.includes("image") && !name.includes("video") && !name.includes("audio") && !name.includes("list") && !name.includes("search")) score += 50;
      if (desc.includes("generate") && desc.includes("image")) score += 30;
      if (desc.includes("生成图片") || desc.includes("生图")) score += 40;
      if (name.includes("video") || name.includes("audio") || name.includes("music")) score -= 80;
      return { tool, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored[0]?.tool || null;
}

function buildToolArgsFromSchema(tool, req, modelHint) {
  const props = tool?.inputSchema?.properties || {};
  const keys = Object.keys(props);
  const args = {};

  // Map prompt field
  const promptKey =
    keys.find((k) => k === "prompt") ||
    keys.find((k) => k.toLowerCase().includes("prompt")) ||
    keys.find((k) => k.toLowerCase().includes("description")) ||
    "prompt";
  args[promptKey] = req.prompt;

  // Map aspect ratio field if declared
  if (req.aspectRatio) {
    const ratioKey = keys.find((k) => {
      const lk = k.toLowerCase();
      return lk === "aspect_ratio" || lk === "aspectratio" || lk === "ratio";
    });
    if (ratioKey) args[ratioKey] = req.aspectRatio;
  }

  // Map optional model hint if declared
  if (modelHint) {
    const modelKey = keys.find((k) => {
      const lk = k.toLowerCase();
      return lk === "model" || lk === "model_id" || lk === "modelid" || lk === "model_name";
    });
    if (modelKey) args[modelKey] = modelHint;
  }

  // Map public URL reference images if declared
  const publicRefs = (req.inputImages || []).filter((u) => /^https?:\/\//i.test(String(u || "")));
  if (publicRefs.length > 0) {
    const refArrKey = keys.find((k) => {
      const lk = k.toLowerCase();
      return lk.includes("reference") || lk.includes("image_urls") || lk === "images";
    });
    if (refArrKey) {
      const schemaType = props[refArrKey]?.type;
      args[refArrKey] = schemaType === "string" ? publicRefs[0] : publicRefs;
    }
  }

  return args;
}

function extractImageUrlsFromMcpResult(result) {
  const urls = [];
  const seen = new Set();
  const push = (u) => {
    const clean = String(u || "").trim().replace(/[),.;]+$/, "");
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    urls.push(clean);
  };

  const scanText = (txt) => {
    if (!txt) return;
    try {
      const obj = JSON.parse(txt);
      scanValue(obj);
      if (urls.length > 0) return;
    } catch {
      // Plain text / markdown
    }
    const mdMatches = txt.match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g) || [];
    for (const m of mdMatches) {
      const inner = m.match(/\((https?:\/\/[^)\s]+)\)/);
      if (inner?.[1]) push(inner[1]);
    }
    const rawMatches = txt.match(/https?:\/\/[^\s"'<>)\]]+/g) || [];
    for (const u of rawMatches) {
      if (/\.(png|jpe?g|webp|gif)(\?|$)/i.test(u) || u.includes("image") || u.includes("oss") || u.includes("cdn") || u.includes("tos")) {
        if (!u.includes("tapnow.plus/canvas") && !u.includes("tapnow.ai/canvas")) {
          push(u);
        }
      }
    }
  };

  const scanValue = (val) => {
    if (!val) return;
    if (typeof val === "string") {
      if (/^data:image\//i.test(val) || /^https?:\/\//i.test(val)) {
        if (/\.(png|jpe?g|webp|gif)(\?|$)/i.test(val) || /^data:image\//i.test(val) || val.includes("cdn") || val.includes("image")) {
          push(val);
        }
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) scanValue(item);
      return;
    }
    if (typeof val === "object") {
      if (val.type === "image" && typeof val.data === "string") {
        const mime = val.mimeType || "image/png";
        push(`data:${mime};base64,${val.data}`);
      }
      if (val.type === "text" && typeof val.text === "string") {
        scanText(val.text);
      }
      for (const [k, v] of Object.entries(val)) {
        const lk = k.toLowerCase();
        if (typeof v === "string" && (lk.includes("image_url") || lk === "url" || lk === "imageurl") && /^https?:\/\//i.test(v)) {
          if (!v.includes("/canvas/")) push(v);
        } else if (typeof v === "object" && v !== null) {
          scanValue(v);
        }
      }
    }
  };

  scanValue(result);
  return urls;
}

export async function generateImage(ctx, req) {
  const prompt = String(req.prompt || "").trim();
  if (!prompt) throw new Error("请输入提示词");

  const { mcpUrl, sessionId, tools } = await openMcpSession(ctx);
  const imgTool = pickImageGenerationTool(tools);
  if (!imgTool) {
    const names = tools.map((t) => t.name).join(", ");
    throw new Error(`未在 TapNow MCP 中找到生图工具（当前工具：${names || "无"}）`);
  }

  const modelHint = String(ctx.config.modelHint || "").trim();
  const toolArgs = buildToolArgsFromSchema(imgTool, req, modelHint);

  const callRes = await mcpPost(
    ctx,
    mcpUrl,
    sessionId,
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: imgTool.name, arguments: toolArgs },
    },
    180000,
  );

  if (callRes.result?.isError) {
    const errText = (callRes.result.content || [])
      .map((c) => c.text || "")
      .join(" ")
      .trim();
    throw new Error(errText || "TapNow MCP 生图返回错误");
  }

  const urls = extractImageUrlsFromMcpResult(callRes.result);
  if (urls.length === 0) {
    const snippet = JSON.stringify(callRes.result).slice(0, 260);
    throw new Error(`TapNow 已返回响应但未解析出图片链接：${snippet}`);
  }
  return urls;
}

export async function runTool(ctx, toolId) {
  if (toolId === "tapnow-inspect") {
    const { tools } = await openMcpSession(ctx);
    const names = tools.map((t) => t.name).join("、");
    const msg = `TapNow MCP 连接成功，已发现 ${tools.length} 个工具：${names || "无"}`;
    ctx.toast(msg, "success");
    return { success: true, message: msg };
  }
  return { success: false, message: `未知工具：${toolId}` };
}
