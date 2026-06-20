const photoshop = require("photoshop");
const app = photoshop.app;
const core = photoshop.core;

const TAB_EDIT = "edit";
const TAB_GENERATE = "generate";
const TASK_STATUS_RUNNING = "running";
const TASK_STATUS_COMPLETED = "completed";
const TASK_STATUS_FAILED = "failed";
const TASK_STATUS_CANCELLED = "cancelled";

const sessions = new Map();
const tasks = new Map();
const listeners = new Set();

function cloneBounds(bounds) {
    return bounds ? { ...bounds } : null;
}

function getDocumentName(doc) {
    if (!doc) return "";
    return doc.name || doc.title || `Document ${doc.id}`;
}

function getActiveDocument() {
    return app.activeDocument || null;
}

function getActiveDocumentId() {
    return getActiveDocument()?.id || null;
}

function getDocumentById(documentId) {
    if (!documentId) return null;
    return app.documents.find(doc => doc.id === documentId) || null;
}

function ensureSession(documentId, documentName) {
    if (!documentId) return null;

    if (!sessions.has(documentId)) {
        sessions.set(documentId, {
            documentId,
            documentName: documentName || `Document ${documentId}`,
            isOpen: true,
            runningTaskId: null,
            latestResultsByTab: {
                [TAB_EDIT]: null,
                [TAB_GENERATE]: null
            }
        });
    }

    const session = sessions.get(documentId);
    if (documentName) {
        session.documentName = documentName;
    }
    return session;
}

function notifyListeners() {
    listeners.forEach(listener => {
        try {
            listener();
        } catch (error) {
            console.error("[DocumentTaskStore] Listener failed:", error);
        }
    });
}

function addListener(listener) {
    listeners.add(listener);
}

function removeListener(listener) {
    listeners.delete(listener);
}

function getCurrentDocumentContext() {
    const doc = getActiveDocument();
    if (!doc) return null;

    ensureSession(doc.id, getDocumentName(doc));

    return {
        documentId: doc.id,
        documentName: getDocumentName(doc)
    };
}

function hasRunningTaskForDocument(documentId) {
    const session = sessions.get(documentId);
    return Boolean(session?.runningTaskId);
}

function getRunningTaskForDocument(documentId) {
    const session = sessions.get(documentId);
    if (!session?.runningTaskId) return null;
    return tasks.get(session.runningTaskId) || null;
}

function createTask({
    documentId,
    documentName,
    tabType,
    modelId,
    prompt,
    selectionBounds,
    feather,
    maskMode,
    estimatedSeconds
}) {
    if (!documentId) {
        throw new Error("No active document");
    }

    const session = ensureSession(documentId, documentName);
    if (session.runningTaskId) {
        return null;
    }

    const taskId = `${documentId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const task = {
        taskId,
        documentId,
        documentName: documentName || session.documentName,
        tabType,
        modelId,
        prompt,
        status: TASK_STATUS_RUNNING,
        progress: 0,
        estimatedSeconds: Number.isFinite(estimatedSeconds) ? estimatedSeconds : 60,
        createdAt: Date.now(),
        completedAt: null,
        errorMessage: "",
        resultUrls: [],
        selectionBounds: cloneBounds(selectionBounds),
        feather: Number.isFinite(feather) ? feather : 0,
        maskMode: maskMode || "selection",
        lastPlacedLayerId: null,
        currentSelectedUrl: null,
        hasPendingPlacement: false,
        isOpen: true
    };

    tasks.set(taskId, task);
    session.runningTaskId = taskId;
    notifyListeners();
    return task;
}

function updateTaskProgress(taskId, progress) {
    const task = tasks.get(taskId);
    if (!task || task.status !== TASK_STATUS_RUNNING) return;
    task.progress = Math.max(0, Math.min(99.99, Number(progress) || 0));
    notifyListeners();
}

function completeTask(taskId, resultUrls) {
    const task = tasks.get(taskId);
    if (!task) return null;

    task.status = TASK_STATUS_COMPLETED;
    task.progress = 100;
    task.completedAt = Date.now();
    task.resultUrls = Array.isArray(resultUrls) ? resultUrls.slice() : [];
    task.hasPendingPlacement = true;
    task.currentSelectedUrl = task.resultUrls[0] || null;

    const session = ensureSession(task.documentId, task.documentName);
    session.runningTaskId = null;
    session.latestResultsByTab[task.tabType] = {
        taskId: task.taskId,
        documentId: task.documentId,
        documentName: task.documentName,
        tabType: task.tabType,
        prompt: task.prompt,
        resultUrls: task.resultUrls.slice(),
        selectionBounds: cloneBounds(task.selectionBounds),
        feather: task.feather,
        maskMode: task.maskMode,
        lastPlacedLayerId: null,
        currentSelectedUrl: task.currentSelectedUrl,
        hasPendingPlacement: true,
        completedAt: task.completedAt
    };

    notifyListeners();
    return task;
}

function failTask(taskId, errorMessage) {
    const task = tasks.get(taskId);
    if (!task) return null;

    task.status = TASK_STATUS_FAILED;
    task.completedAt = Date.now();
    task.errorMessage = errorMessage || "";

    const session = ensureSession(task.documentId, task.documentName);
    if (session.runningTaskId === taskId) {
        session.runningTaskId = null;
    }

    notifyListeners();
    return task;
}

function cancelTask(taskId) {
    const task = tasks.get(taskId);
    if (!task) return null;

    task.status = TASK_STATUS_CANCELLED;
    task.completedAt = Date.now();

    const session = ensureSession(task.documentId, task.documentName);
    if (session.runningTaskId === taskId) {
        session.runningTaskId = null;
    }

    notifyListeners();
    return task;
}

function clearTask(taskId) {
    const task = tasks.get(taskId);
    if (!task) return;

    const session = sessions.get(task.documentId);
    if (session?.runningTaskId === taskId) {
        session.runningTaskId = null;
    }

    if (session?.latestResultsByTab[task.tabType]?.taskId === taskId) {
        session.latestResultsByTab[task.tabType] = null;
    }

    tasks.delete(taskId);
    notifyListeners();
}

function updatePlacementState(taskId, { layerId, selectedUrl, clearPendingPlacement }) {
    const task = tasks.get(taskId);
    if (!task) return null;

    if (layerId !== undefined) {
        task.lastPlacedLayerId = layerId;
    }
    if (selectedUrl !== undefined) {
        task.currentSelectedUrl = selectedUrl;
    }
    if (clearPendingPlacement) {
        task.hasPendingPlacement = false;
    }

    const session = sessions.get(task.documentId);
    const resultState = session?.latestResultsByTab?.[task.tabType];
    if (resultState && resultState.taskId === taskId) {
        if (layerId !== undefined) {
            resultState.lastPlacedLayerId = layerId;
        }
        if (selectedUrl !== undefined) {
            resultState.currentSelectedUrl = selectedUrl;
        }
        if (clearPendingPlacement) {
            resultState.hasPendingPlacement = false;
        }
    }

    notifyListeners();
    return task;
}

function markDocumentClosed(documentId) {
    const session = sessions.get(documentId);
    if (!session) return;

    session.isOpen = false;
    if (session.runningTaskId) {
        const task = tasks.get(session.runningTaskId);
        if (task) {
            task.isOpen = false;
        }
    }

    tasks.forEach(task => {
        if (task.documentId === documentId) {
            task.isOpen = false;
        }
    });

    notifyListeners();
}

function syncOpenDocuments(options = {}) {
    const { silent = false } = options;
    const openIds = new Set(app.documents.map(doc => doc.id));
    let changed = false;

    app.documents.forEach(doc => {
        const session = ensureSession(doc.id, getDocumentName(doc));
        if (session.documentName !== getDocumentName(doc)) {
            session.documentName = getDocumentName(doc);
            changed = true;
        }
        if (session.isOpen !== true) {
            changed = true;
        }
        session.isOpen = true;
    });

    sessions.forEach(session => {
        if (!openIds.has(session.documentId)) {
            if (session.isOpen !== false) {
                changed = true;
            }
            session.isOpen = false;
        }
    });

    tasks.forEach(task => {
        const nextIsOpen = openIds.has(task.documentId);
        if (task.isOpen !== nextIsOpen) {
            changed = true;
            task.isOpen = nextIsOpen;
        }
    });

    if (changed && !silent) {
        notifyListeners();
    }
}

function activateDocument(documentId) {
    const target = getDocumentById(documentId);
    if (!target) {
        throw new Error("Target document is not open");
    }

    return core.executeAsModal(async () => {
        app.activeDocument = target;
        notifyListeners();
        return target;
    }, { commandName: "Switch Document" });
}

function getTask(taskId) {
    return tasks.get(taskId) || null;
}

function getTasks() {
    return Array.from(tasks.values()).sort((a, b) => b.createdAt - a.createdAt);
}

function getTaskSummary() {
    let runningCount = 0;
    let pendingResultsCount = 0;

    tasks.forEach(task => {
        if (task.status === TASK_STATUS_RUNNING) runningCount += 1;
        if (task.status === TASK_STATUS_COMPLETED && task.hasPendingPlacement) {
            pendingResultsCount += 1;
        }
    });

    return {
        runningCount,
        pendingResultsCount,
        totalCount: tasks.size
    };
}

function getResultState(documentId, tabType) {
    const session = sessions.get(documentId);
    return session?.latestResultsByTab?.[tabType] || null;
}

function getSession(documentId) {
    return sessions.get(documentId) || null;
}

module.exports = {
    TAB_EDIT,
    TAB_GENERATE,
    TASK_STATUS_RUNNING,
    TASK_STATUS_COMPLETED,
    TASK_STATUS_FAILED,
    TASK_STATUS_CANCELLED,
    addListener,
    removeListener,
    getCurrentDocumentContext,
    getActiveDocumentId,
    getDocumentById,
    hasRunningTaskForDocument,
    getRunningTaskForDocument,
    createTask,
    updateTaskProgress,
    completeTask,
    failTask,
    cancelTask,
    clearTask,
    updatePlacementState,
    markDocumentClosed,
    syncOpenDocuments,
    activateDocument,
    getTask,
    getTasks,
    getTaskSummary,
    getResultState,
    getSession
};
