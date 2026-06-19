const TaskStore = require("./document_task_store.js");

const DEFAULT_ESTIMATED_SECONDS = 60;
const PROGRESS_TICK_MS = 100;
const PROGRESS_TARGET_AT_DURATION = 90;
const PROGRESS_MAX_BEFORE_COMPLETE = 99.99;

let savedRootNode = null;
const progressTimers = new Map();

function setRootNode(root) {
    savedRootNode = root;
}

function resolveEstimatedDurationMs(options = {}) {
    let estimatedMs = 0;
    if (Number.isFinite(options.estimatedMs)) {
        estimatedMs = options.estimatedMs;
    } else if (Number.isFinite(options.estimatedSeconds)) {
        estimatedMs = options.estimatedSeconds * 1000;
    }

    if (!Number.isFinite(estimatedMs) || estimatedMs <= 0) {
        estimatedMs = DEFAULT_ESTIMATED_SECONDS * 1000;
    }

    return estimatedMs;
}

function calcTauMs(durationMs) {
    const target = Math.min(99, Math.max(1, PROGRESS_TARGET_AT_DURATION));
    const ratio = 1 - target / 100;
    return Math.max(1, -durationMs / Math.log(ratio));
}

function computeProgress(elapsedMs, tauMs) {
    const expPart = 100 * (1 - Math.exp(-elapsedMs / tauMs));
    return Math.min(PROGRESS_MAX_BEFORE_COMPLETE, expPart);
}

function getButtonSurface(el) {
    if (!el) return null;
    const root = el.shadowRoot;
    if (!root) return el;
    return root.querySelector("button")
        || root.querySelector("[part='button']")
        || el;
}

function buildProgressBackground(progress) {
    const value = `${progress.toFixed(2)}%`;
    return `linear-gradient(90deg, #23db53 0%, #23db53 ${value}, #8a8a8a ${value}, #8a8a8a 100%)`;
}

function clearButtonProgress(button) {
    if (!button) return;
    const surface = getButtonSurface(button);
    button.style.background = "";
    if (surface) surface.style.background = "";
    button.setAttribute("aria-valuenow", "0");
}

function updateProgressUI(progress) {
    if (!savedRootNode) return;

    const background = buildProgressBackground(progress);
    const editBtn = savedRootNode.querySelector("#btn-generating");
    const genBtn = savedRootNode.querySelector("#gen-btn-generating");

    [editBtn, genBtn].forEach(button => {
        if (!button) return;
        const surface = getButtonSurface(button);
        button.style.background = background;
        if (surface) surface.style.background = background;
        button.setAttribute("aria-valuenow", String(Math.round(progress)));
    });
}

function startTask(documentId, options = {}) {
    const durationMs = resolveEstimatedDurationMs(options);
    const tauMs = calcTauMs(durationMs);
    const timerState = {
        startedAt: Date.now(),
        tauMs
    };

    stopProgress(documentId);
    progressTimers.set(documentId, timerState);

    timerState.intervalId = setInterval(() => {
        const task = TaskStore.getRunningTaskForDocument(documentId);
        if (!task) {
            stopProgress(documentId);
            return;
        }

        const elapsed = Date.now() - timerState.startedAt;
        const progress = computeProgress(elapsed, timerState.tauMs);
        TaskStore.updateTaskProgress(task.taskId, progress);

        if (TaskStore.getActiveDocumentId() === documentId) {
            updateProgressUI(progress);
        }
    }, PROGRESS_TICK_MS);
}

function stopProgress(documentId) {
    const timerState = progressTimers.get(documentId);
    if (timerState?.intervalId) {
        clearInterval(timerState.intervalId);
    }
    progressTimers.delete(documentId);
}

function finishTask(taskId) {
    const task = TaskStore.getTask(taskId);
    if (!task) return;
    stopProgress(task.documentId);
}

function endTask(taskId) {
    const task = TaskStore.getTask(taskId);
    if (!task) return;
    stopProgress(task.documentId);
}

function isGenerating(documentId) {
    const targetId = documentId || TaskStore.getActiveDocumentId();
    if (!targetId) return false;
    return TaskStore.hasRunningTaskForDocument(targetId);
}

function getTaskId(documentId) {
    const task = TaskStore.getRunningTaskForDocument(documentId || TaskStore.getActiveDocumentId());
    return task?.taskId || null;
}

function cancelTask(documentId) {
    const task = TaskStore.getRunningTaskForDocument(documentId || TaskStore.getActiveDocumentId());
    if (!task) return null;
    stopProgress(task.documentId);
    return TaskStore.cancelTask(task.taskId);
}

function updateAllButtonsUI() {
    if (!savedRootNode) return;

    const activeDocumentId = TaskStore.getActiveDocumentId();
    const activeTask = activeDocumentId ? TaskStore.getRunningTaskForDocument(activeDocumentId) : null;
    const isActive = Boolean(activeTask);

    const editGenBtn = savedRootNode.querySelector("#btn-generate");
    const editWrapper = savedRootNode.querySelector("#generating-btn-wrapper");
    const genGenBtn = savedRootNode.querySelector("#gen-btn-generate");
    const genWrapper = savedRootNode.querySelector("#gen-generating-btn-wrapper");

    if (editGenBtn && editWrapper) {
        editGenBtn.style.display = isActive ? "none" : "";
        editWrapper.style.display = isActive ? "" : "none";
        editGenBtn.offsetHeight;
    }

    if (genGenBtn && genWrapper) {
        genGenBtn.style.display = isActive ? "none" : "";
        genWrapper.style.display = isActive ? "" : "none";
        genGenBtn.offsetHeight;
    }

    if (activeTask) {
        updateProgressUI(activeTask.progress || 0);
    } else {
        clearButtonProgress(savedRootNode.querySelector("#btn-generating"));
        clearButtonProgress(savedRootNode.querySelector("#gen-btn-generating"));
    }
}

module.exports = {
    setRootNode,
    getTaskId,
    isGenerating,
    startTask,
    finishTask,
    endTask,
    cancelTask,
    updateAllButtonsUI
};
