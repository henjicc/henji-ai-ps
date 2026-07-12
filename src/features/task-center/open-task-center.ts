import { uxp } from "../../globals";
import { t } from "../../i18n";
import { app } from "../../photoshop/host";

const TASK_CENTER_PANEL_ID = "task-center-panel";

class TaskCenterPanelApiUnavailableError extends Error {}

/** Ask Photoshop to reveal the task center entrypoint. */
export async function openTaskCenterPanel(): Promise<void> {
  const pluginManager = uxp.pluginManager;
  if (!pluginManager?.plugins) {
    throw new TaskCenterPanelApiUnavailableError();
  }

  const pluginId = uxp.entrypoints._pluginInfo.id as string;
  const plugin = [...pluginManager.plugins].find(
    (candidate) => candidate.id === pluginId,
  );

  if (!plugin) {
    throw new Error(`Plugin ${pluginId} is not available in Plugin Manager`);
  }

  await plugin.showPanel(TASK_CENTER_PANEL_ID);
}

/** Open the panel and surface host failures to the user. */
export async function showTaskCenterPanel(): Promise<void> {
  try {
    await openTaskCenterPanel();
  } catch (error) {
    if (error instanceof TaskCenterPanelApiUnavailableError) {
      await app.showAlert(t("error_open_task_center_unavailable"));
      return;
    }

    await app.showAlert(
      `${t("error_open_task_center_failed")}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
