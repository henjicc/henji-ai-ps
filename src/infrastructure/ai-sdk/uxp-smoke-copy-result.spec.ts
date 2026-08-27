import { describe, expect, it, vi } from "vitest";

import { copySmokeResult } from "../../../smoke/uxp/copy-result";

describe("UXP smoke result clipboard", () => {
  it("copies the exact formatted JSON through the UXP clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const json = JSON.stringify(
      { passed: true, checks: { sdk: "passed" } },
      null,
      2,
    );

    await expect(copySmokeResult(json, { writeText })).resolves.toEqual({
      status: "copied",
      message: "已复制完整验收 JSON。",
    });
    expect(writeText).toHaveBeenCalledWith({ "text/plain": json });
  });

  it("reports that the result is not ready without touching the clipboard", async () => {
    const writeText = vi.fn();

    await expect(copySmokeResult(undefined, { writeText })).resolves.toEqual({
      status: "empty",
      message: "暂无可复制结果，请等待验收运行完成。",
    });
    expect(writeText).not.toHaveBeenCalled();
  });

  it("reports a visible failure when all UXP clipboard writes fail", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("permission denied"));
    const setContent = vi
      .fn()
      .mockRejectedValue(new Error("permission denied"));

    await expect(
      copySmokeResult('{"passed":false}', { writeText, setContent }),
    ).resolves.toEqual({
      status: "failed",
      message: "复制失败：请检查 UXP 剪贴板权限后重试。",
    });
    expect(setContent).toHaveBeenCalledWith({
      "text/plain": '{"passed":false}',
    });
  });

  it("falls back to setContent when writeText is unavailable", async () => {
    const setContent = vi.fn().mockResolvedValue(undefined);

    await expect(
      copySmokeResult('{"passed":true}', { setContent }),
    ).resolves.toMatchObject({ status: "copied" });
    expect(setContent).toHaveBeenCalledWith({
      "text/plain": '{"passed":true}',
    });
  });
});
