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
    <div role="status" style={{ padding: "8px" }}>
      <p>{t(`history_issue_${issue}`)}</p>
      <sp-button disabled={busy} onClick={() => void retry()}>
        {t("history_retry")}
      </sp-button>
    </div>
  );
}
