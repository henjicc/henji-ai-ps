export interface UxpClipboard {
  writeText?: (data: { "text/plain": string }) => Promise<unknown>;
  setContent?: (data: { "text/plain": string }) => Promise<unknown>;
}

export type CopyResultFeedback =
  | { status: "copied"; message: string }
  | { status: "empty"; message: string }
  | { status: "failed"; message: string };

async function writeClipboard(
  clipboard: UxpClipboard,
  text: string,
): Promise<void> {
  const content = { "text/plain": text };
  if (clipboard.writeText) {
    try {
      await clipboard.writeText(content);
      return;
    } catch (error) {
      if (!clipboard.setContent) throw error;
    }
  }
  if (clipboard.setContent) {
    await clipboard.setContent(content);
    return;
  }
  throw new Error("UXP clipboard write API is unavailable");
}

export async function copySmokeResult(
  resultJson: string | undefined,
  clipboard: UxpClipboard | undefined,
): Promise<CopyResultFeedback> {
  if (!resultJson) {
    return {
      status: "empty",
      message: "暂无可复制结果，请等待验收运行完成。",
    };
  }
  if (!clipboard) {
    return {
      status: "failed",
      message: "复制失败：当前 UXP 环境未提供剪贴板写入能力。",
    };
  }
  try {
    await writeClipboard(clipboard, resultJson);
    return { status: "copied", message: "已复制完整验收 JSON。" };
  } catch {
    return {
      status: "failed",
      message: "复制失败：请检查 UXP 剪贴板权限后重试。",
    };
  }
}
