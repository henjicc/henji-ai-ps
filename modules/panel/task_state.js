// modules/panel/task_state.js
// 共享任务状态管理，用于 Edit Tab 和 Generate Tab 状态联动

const DEFAULT_ESTIMATED_SECONDS = 60;
const PROGRESS_TICK_MS = 100;
const PROGRESS_TARGET_AT_DURATION = 90;
const PROGRESS_MAX_BEFORE_COMPLETE = 99.99;
const FAST_FINISH_MS = 300;
const FAST_FINISH_TICK_MS = 50;

// 全局任务状态
let currentTaskId = null;
let savedRootNode = null;
let progressTimer = null;
let finishTimer = null;
let progressStartMs = 0;
let progressDurationMs = DEFAULT_ESTIMATED_SECONDS * 1000;
let progressTauMs = 0;
let currentProgress = 0;

/**
 * 设置根节点引用（初始化时调用）
 */
function setRootNode(root) {
    savedRootNode = root;
}

/**
 * 获取当前任务 ID
 */
function getTaskId() {
    return currentTaskId;
}

/**
 * 检查是否有任务正在进行
 */
function isGenerating() {
    return currentTaskId !== null;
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

function computeProgress(elapsedMs) {
    const expPart = 100 * (1 - Math.exp(-elapsedMs / progressTauMs));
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

function updateProgressUI(progress) {
    if (!savedRootNode) return;
    const background = buildProgressBackground(progress);
    const editBtn = savedRootNode.querySelector("#btn-generating");
    const genBtn = savedRootNode.querySelector("#gen-btn-generating");

    if (editBtn) {
        const surface = getButtonSurface(editBtn);
        editBtn.style.background = background;
        if (surface) surface.style.background = background;
        editBtn.setAttribute("aria-valuenow", String(Math.round(progress)));
    }
    if (genBtn) {
        const surface = getButtonSurface(genBtn);
        genBtn.style.background = background;
        if (surface) surface.style.background = background;
        genBtn.setAttribute("aria-valuenow", String(Math.round(progress)));
    }
}

function setProgress(progress) {
    const next = Math.max(0, Math.min(100, Number(progress)));
    currentProgress = next;
    updateProgressUI(currentProgress);
}

function startProgress(durationMs) {
    if (progressTimer) clearInterval(progressTimer);
    if (finishTimer) {
        clearInterval(finishTimer);
        finishTimer = null;
    }

    progressDurationMs = Math.max(1, durationMs);
    progressStartMs = Date.now();
    progressTauMs = calcTauMs(progressDurationMs);
    setProgress(0);

    progressTimer = setInterval(() => {
        if (!currentTaskId) {
            clearInterval(progressTimer);
            progressTimer = null;
            return;
        }
        const elapsed = Date.now() - progressStartMs;
        setProgress(computeProgress(elapsed));
    }, PROGRESS_TICK_MS);
}

function stopProgress(resetProgress = true) {
    if (progressTimer) {
        clearInterval(progressTimer);
        progressTimer = null;
    }
    if (finishTimer) {
        clearInterval(finishTimer);
        finishTimer = null;
    }
    if (resetProgress) setProgress(0);
}

/**
 * 开始新任务，返回任务 ID
 */
function startTask(options = {}) {
    const taskId = Date.now();
    currentTaskId = taskId;
    updateAllButtonsUI();
    const durationMs = resolveEstimatedDurationMs(options);
    startProgress(durationMs);
    return taskId;
}

function finishTask(taskId) {
    if (currentTaskId !== taskId) return;
    if (progressTimer) {
        clearInterval(progressTimer);
        progressTimer = null;
    }
    if (finishTimer) {
        clearInterval(finishTimer);
        finishTimer = null;
    }

    const startValue = currentProgress;
    const startMs = Date.now();

    finishTimer = setInterval(() => {
        const elapsed = Date.now() - startMs;
        const t = Math.min(1, elapsed / FAST_FINISH_MS);
        const value = startValue + (100 - startValue) * t;
        setProgress(value);
        if (t >= 1) {
            clearInterval(finishTimer);
            finishTimer = null;
            currentTaskId = null;
            updateAllButtonsUI();
            setProgress(0);
        }
    }, FAST_FINISH_TICK_MS);
}

/**
 * 结束任务（仅当任务 ID 匹配时）
 */
function endTask(taskId) {
    if (currentTaskId === taskId) {
        currentTaskId = null;
        updateAllButtonsUI();
        stopProgress();
    }
}

/**
 * 取消当前任务
 */
function cancelTask() {
    currentTaskId = null;
    updateAllButtonsUI();
    stopProgress();
}

/**
 * 更新所有 Tab 的按钮 UI
 */
function updateAllButtonsUI() {
    if (!savedRootNode) {
        console.error("[TaskState] savedRootNode is null!");
        return;
    }

    const isActive = currentTaskId !== null;
    console.log(`[TaskState] updateAllButtonsUI: isActive=${isActive}, taskId=${currentTaskId}`);

    // Edit Tab 按钮
    const editGenBtn = savedRootNode.querySelector("#btn-generate");
    const editWrapper = savedRootNode.querySelector("#generating-btn-wrapper");

    if (editGenBtn && editWrapper) {
        editGenBtn.style.display = isActive ? "none" : "";
        editWrapper.style.display = isActive ? "" : "none";
        // 强制重绘，有时候 UXP 需要
        editGenBtn.offsetHeight;
        console.log(`[TaskState] Updated Edit Tab: btn=${editGenBtn.style.display}, wrapper=${editWrapper.style.display}`);
    } else {
        console.warn("[TaskState] Edit Tab buttons not found!", {
            foundBtn: !!editGenBtn,
            foundWrapper: !!editWrapper
        });
    }

    // Generate Tab 按钮
    const genGenBtn = savedRootNode.querySelector("#gen-btn-generate");
    const genWrapper = savedRootNode.querySelector("#gen-generating-btn-wrapper");

    if (genGenBtn && genWrapper) {
        genGenBtn.style.display = isActive ? "none" : "";
        genWrapper.style.display = isActive ? "" : "none";
        genGenBtn.offsetHeight;
        console.log(`[TaskState] Updated Gen Tab: btn=${genGenBtn.style.display}, wrapper=${genWrapper.style.display}`);
    } else {
        console.warn("[TaskState] Generate Tab buttons not found!", {
            foundBtn: !!genGenBtn,
            foundWrapper: !!genWrapper
        });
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
