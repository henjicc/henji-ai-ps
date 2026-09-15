export interface UxpClipboard {
  writeText?: (data: { "text/plain": string }) => Promise<unknown>;
  setContent?: (data: { "text/plain": string }) => Promise<unknown>;
}

export async function writeClipboard(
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

export async function copyText(text: string) {
  const navigatorClipboard = (
    globalThis as typeof globalThis & {
      navigator?: { clipboard?: UxpClipboard };
    }
  ).navigator?.clipboard;
  const documentClipboard = (
    document as typeof document & { clipboard?: UxpClipboard }
  ).clipboard;
  const clipboard = navigatorClipboard ?? documentClipboard;
  if (!clipboard) throw new Error("UXP clipboard is unavailable");
  await writeClipboard(clipboard, text);
}
