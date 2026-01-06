// modules/panel/task_state.js
// 共享任务状态管理，用于 Edit Tab 和 Generate Tab 状态联动

// 全局任务状态
let currentTaskId = null;
let savedRootNode = null;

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

/**
 * 开始新任务，返回任务 ID
 */
function startTask() {
    const taskId = Date.now();
    currentTaskId = taskId;
    updateAllButtonsUI();
    return taskId;
}

/**
 * 结束任务（仅当任务 ID 匹配时）
 */
function endTask(taskId) {
    if (currentTaskId === taskId) {
        currentTaskId = null;
        updateAllButtonsUI();
    }
}

/**
 * 取消当前任务
 */
function cancelTask() {
    currentTaskId = null;
    updateAllButtonsUI();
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
    endTask,
    cancelTask,
    updateAllButtonsUI
};
