import { useEffect, useState } from "react";
import type { Task } from "../../store/task-store";
import { t } from "../../i18n";

/** Providers do not expose a consistent percentage; show actual stage and elapsed time. */
export function TaskProgress({ task }: { task: Task }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="task-progress-row" role="status">
      <span>
        {t(
          task.checkpoint
            ? "task_stage_poll"
            : task.stage === "generate"
              ? "task_stage_generate"
              : "task_stage_capture",
        )}
      </span>
      <span>
        {t("task_elapsed", {
          seconds: Math.max(0, Math.floor((now - task.createdAt) / 1000)),
        })}
      </span>
    </div>
  );
}
