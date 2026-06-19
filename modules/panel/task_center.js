const { t } = require("../localization.js");
const TaskStore = require("./document_task_store.js");

function createTaskCenter(root) {
    const summary = root.querySelector("#task-center-summary");
    const panel = root.querySelector("#task-center-panel");
    const list = root.querySelector("#task-center-list");

    if (!summary || !panel || !list) {
        console.warn("[TaskCenter] Missing task center elements");
        return {
            render() { },
            bindActions() { }
        };
    }

    summary.addEventListener("click", () => {
        panel.classList.toggle("open");
    });

    function getStatusLabel(task) {
        if (task.status === TaskStore.TASK_STATUS_RUNNING) return t("task_status_running");
        if (task.status === TaskStore.TASK_STATUS_COMPLETED && !task.isOpen) return t("task_status_doc_closed");
        if (task.status === TaskStore.TASK_STATUS_COMPLETED) return t("task_status_completed");
        if (task.status === TaskStore.TASK_STATUS_FAILED) return t("task_status_failed");
        if (task.status === TaskStore.TASK_STATUS_CANCELLED) return t("task_status_cancelled");
        return task.status;
    }

    function getMetaText(task) {
        if (task.status === TaskStore.TASK_STATUS_RUNNING) {
            return `${Math.round(task.progress || 0)}%`;
        }
        if (task.status === TaskStore.TASK_STATUS_COMPLETED) {
            return t("task_result_count", { count: task.resultUrls.length });
        }
        return task.tabType === TaskStore.TAB_EDIT ? "Edit" : "Generate";
    }

    function renderTaskRow(task) {
        const row = document.createElement("div");
        row.className = "task-center-item";

        const info = document.createElement("div");
        info.className = "task-center-info";

        const title = document.createElement("div");
        title.className = "task-center-title";
        title.textContent = `${task.documentName} · ${task.tabType === TaskStore.TAB_EDIT ? "Edit" : "Generate"}`;
        info.appendChild(title);

        const meta = document.createElement("div");
        meta.className = "task-center-meta";
        meta.textContent = `${getStatusLabel(task)} · ${getMetaText(task)}`;
        if (task.status === TaskStore.TASK_STATUS_COMPLETED && task.hasPendingPlacement) {
            meta.classList.add("pending");
        }
        info.appendChild(meta);

        const actions = document.createElement("div");
        actions.className = "task-center-actions";

        if (task.status === TaskStore.TASK_STATUS_RUNNING) {
            const cancelBtn = document.createElement("sp-action-button");
            cancelBtn.size = "s";
            cancelBtn.textContent = t("btn_cancel_generate");
            cancelBtn.dataset.taskAction = "cancel";
            cancelBtn.dataset.taskId = task.taskId;
            actions.appendChild(cancelBtn);
        } else if (task.status === TaskStore.TASK_STATUS_COMPLETED && task.isOpen) {
            const switchBtn = document.createElement("sp-action-button");
            switchBtn.size = "s";
            switchBtn.textContent = t("btn_switch_document");
            switchBtn.dataset.taskAction = "switch";
            switchBtn.dataset.taskId = task.taskId;
            actions.appendChild(switchBtn);
        } else {
            const clearBtn = document.createElement("sp-action-button");
            clearBtn.size = "s";
            clearBtn.textContent = t("btn_clear_task");
            clearBtn.dataset.taskAction = "clear";
            clearBtn.dataset.taskId = task.taskId;
            actions.appendChild(clearBtn);
        }

        row.appendChild(info);
        row.appendChild(actions);
        return row;
    }

    function render() {
        const summaryData = TaskStore.getTaskSummary();
        const taskList = TaskStore.getTasks();
        const hasTasks = summaryData.totalCount > 0;

        const wrapper = root.querySelector("#task-center");
        if (wrapper) {
            wrapper.style.display = hasTasks ? "flex" : "none";
        }

        if (!hasTasks) {
            panel.classList.remove("open");
            list.innerHTML = "";
            summary.textContent = "";
            return;
        }

        if (summaryData.pendingResultsCount > 0) {
            summary.textContent = t("task_summary_pending", {
                running: summaryData.runningCount,
                pending: summaryData.pendingResultsCount
            });
            summary.classList.add("has-pending");
        } else if (summaryData.runningCount > 0) {
            summary.textContent = t("task_summary_running", {
                running: summaryData.runningCount
            });
            summary.classList.remove("has-pending");
        } else {
            summary.textContent = t("task_summary_idle", {
                total: summaryData.totalCount
            });
            summary.classList.remove("has-pending");
        }

        list.innerHTML = "";
        taskList.forEach(task => {
            list.appendChild(renderTaskRow(task));
        });
    }

    function bindActions({ onCancel, onSwitch, onClear }) {
        list.addEventListener("click", async (event) => {
            const button = event.target.closest("[data-task-action]");
            if (!button) return;

            const { taskAction, taskId } = button.dataset;
            if (!taskId) return;

            if (taskAction === "cancel" && onCancel) {
                await onCancel(taskId);
            } else if (taskAction === "switch" && onSwitch) {
                await onSwitch(taskId);
            } else if (taskAction === "clear" && onClear) {
                await onClear(taskId);
            }
        });
    }

    return { render, bindActions };
}

module.exports = {
    createTaskCenter
};
