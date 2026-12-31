// Official .hjps extension: Photoshop Layer & Canvas utility tools.

export async function runTool(ctx, toolId, params) {
  if (!ctx.ps) {
    return { success: false, message: "未获得 Photoshop 访问权限" };
  }
  const doc = ctx.ps.getActiveDocument();
  if (!doc) {
    return { success: false, message: "请先在 Photoshop 中打开一个文档" };
  }

  if (toolId === "canvas-summary") {
    const visibleCount = doc.layers.filter((l) => l.visible).length;
    const msg = `${doc.title} · ${doc.width}×${doc.height} px · 顶层图层 ${doc.layers.length} 个（可见 ${visibleCount} 个）`;
    ctx.toast(msg, "info");
    return { success: true, message: msg };
  }

  if (toolId === "rename-active-layer") {
    if (typeof ctx.ps.batchPlay !== "function") {
      return { success: false, message: "缺少 Photoshop 写入权限 (batchPlay)" };
    }
    const prefix = String(params?.prefix || "AI_Output").trim() || "AI_Output";
    const appendSize = Boolean(params?.appendSize);
    const nextName = appendSize
      ? `${prefix}_${Math.round(doc.width)}x${Math.round(doc.height)}`
      : prefix;

    await ctx.ps.batchPlay([
      {
        _obj: "set",
        _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
        to: { _obj: "layer", name: nextName },
      },
    ]);

    const msg = `已将当前图层重命名为「${nextName}」`;
    ctx.toast(msg, "success");
    return { success: true, message: msg };
  }

  return { success: false, message: `未知工具：${toolId}` };
}
