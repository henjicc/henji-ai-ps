import { useState } from "react";
import { useHistoryHealth } from "../../store/history-health";
import {
  initializeTaskHistoryPersistence,
  useTaskStore,
} from "../../store/task-store";
import { persistTaskHistoryImmediately } from "../../store/task-persistence";
import { t } from "../../i18n";

export function HistoryStatus() {
  const issue = useHistoryHealth((state) => state.issue);
  const [busy, setBusy] = useState(false);
  if (!issue) return null;
  const retry = async () => {
    setBusy(true);
    try {
      if (issue === "restore") await initializeTaskHistoryPersistence();
      else await persistTaskHistoryImmediately(useTaskStore.getState().tasks);
    } catch (error) {
      console.warn("[TaskHistory] retry failed", error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="task-history-banner" role="status">
      <span className="task-history-banner-text">
        {t(`history_issue_${issue}`)}
      </span>
      <sp-action-button
        size="s"
        disabled={busy}
        onClick={() => void retry()}
      >
        {t("history_retry")}
      </sp-action-button>
    </div>
  );
}
