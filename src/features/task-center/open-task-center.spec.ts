import { beforeEach, describe, expect, it, vi } from "vitest";

const { showPanel, plugins, uxpRuntime } = vi.hoisted(() => {
  const currentShowPanel = vi.fn();
  const currentPlugins = new Set([
    { id: "another-plugin", showPanel: vi.fn() },
    { id: "plugin-id", showPanel: currentShowPanel },
  ]);
  return {
    showPanel: currentShowPanel,
    plugins: currentPlugins,
    uxpRuntime: {
      entrypoints: { _pluginInfo: { id: "plugin-id" } },
      pluginManager: { plugins: currentPlugins },
    } as {
      entrypoints: { _pluginInfo: { id: string } };
      pluginManager?: { plugins: typeof currentPlugins };
    },
  };
});

vi.mock("../../globals", () => ({
  uxp: uxpRuntime,
}));

vi.mock("../../photoshop/host", () => ({
  app: { showAlert: vi.fn() },
}));

import { openTaskCenterPanel } from "./open-task-center";

describe("openTaskCenterPanel", () => {
  beforeEach(() => {
    showPanel.mockReset();
    uxpRuntime.pluginManager = { plugins };
  });

  it("opens the task center through the current plugin", async () => {
    await openTaskCenterPanel();

    expect(showPanel).toHaveBeenCalledWith("task-center-panel");
  });

  it("fails clearly when the current plugin is unavailable", async () => {
    const currentPlugin = [...plugins].find(
      (plugin) => plugin.id === "plugin-id",
    );
    plugins.delete(currentPlugin!);

    await expect(openTaskCenterPanel()).rejects.toThrow(
      "Plugin plugin-id is not available in Plugin Manager",
    );

    plugins.add(currentPlugin!);
  });

  it("fails safely when Plugin Manager is unavailable", async () => {
    delete uxpRuntime.pluginManager;

    await expect(openTaskCenterPanel()).rejects.toThrow();
  });
});
