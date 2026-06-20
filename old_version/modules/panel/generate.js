// modules/panel/generate.js
// Edit Tab 生成逻辑

const app = require("photoshop").app;
const { ModelManager } = require("../model_manager.js");
const { getApiKey, isAdjustRatioEnabled } = require("../storage.js");
const { getSelectionBounds, getSelectionBase64, setSelection, selectAll, clearSelection } = require("../photoshop/selection.js");
const { adaptSizeForApi } = require("../utils.js");
const { t } = require("../localization.js");
const { findClosestRatio, expandToRatio, calculateAutoSizeDimensions } = require("./size_utils.js");
const { renderResults } = require("./results.js");
const TaskState = require("./task_state.js");
const TaskStore = require("./document_task_store.js");

/**
 * 移除 sp-button 的焦点边框（注入样式到 Shadow DOM）
 * @param {HTMLElement} btn - sp-button 元素
 */
function removeFocusRing(btn) {
    if (!btn || !btn.shadowRoot) return;

    // 检查是否已经注入过样式
    if (btn.shadowRoot.querySelector('#no-focus-ring-style')) return;

    const style = document.createElement('style');
    style.id = 'no-focus-ring-style';
    style.textContent = `
        :host(:focus), :host(:focus-visible), :host(:focus-within) {
            outline: none !important;
            box-shadow: none !important;
        }
        :host::after, :host::before {
            display: none !important;
        }
        button:focus, button:focus-visible {
            outline: none !important;
            box-shadow: none !important;
        }
        .focus-ring {
            display: none !important;
        }
    `;
    btn.shadowRoot.appendChild(style);
}

/**
 * 显示取消确认对话框
 * @returns {Promise<boolean>} 用户是否确认取消
 */
function showCancelConfirmation() {
    return new Promise((resolve) => {
        const dialog = document.createElement('dialog');
        dialog.className = 'confirm-dialog';

        const container = document.createElement('div');
        container.className = 'confirm-dialog-container';

        // 标题
        const title = document.createElement('sp-label');
        title.textContent = t("confirm_cancel_title");
        title.className = 'confirm-dialog-title';
        container.appendChild(title);

        // 消息
        const message = document.createElement('sp-label');
        message.textContent = t("confirm_cancel_message");
        message.className = 'confirm-dialog-message';
        container.appendChild(message);

        // 按钮容器
        const buttonContainer = document.createElement('div');
        buttonContainer.className = 'confirm-dialog-buttons';

        // 取消按钮（继续生成）
        const cancelBtn = document.createElement('sp-button');
        cancelBtn.textContent = t("btn_back");
        cancelBtn.variant = "secondary";
        cancelBtn.className = 'confirm-dialog-btn';
        cancelBtn.addEventListener('click', () => {
            cancelBtn.blur(); // 关闭前失焦
            dialog.close();
            document.body.removeChild(dialog);
            resolve(false);  // 用户选择继续生成
        });
        buttonContainer.appendChild(cancelBtn);

        // 确认按钮（确认取消生成）
        const confirmBtn = document.createElement('sp-button');
        confirmBtn.textContent = t("btn_confirm");
        confirmBtn.variant = "cta";
        confirmBtn.className = 'confirm-dialog-btn';
        confirmBtn.addEventListener('click', () => {
            confirmBtn.blur(); // 关闭前失焦
            dialog.close();
            document.body.removeChild(dialog);
            resolve(true);  // 用户确认取消
        });
        buttonContainer.appendChild(confirmBtn);

        container.appendChild(buttonContainer);
        dialog.appendChild(container);

        document.body.appendChild(dialog);
        dialog.showModal();
    });
}

/**
 * Edit Tab 生成函数
 * @param {HTMLElement} root - DOM 根节点
 * @param {string} currentModelId - 当前选中的模型 ID
 * @param {Function} getRefImages - 获取参考图的函数
 */
async function generate(root, currentModelId, getRefImages) {
    console.log("Generate called");

    const docContext = TaskStore.getCurrentDocumentContext();
    if (!docContext) {
        await app.showAlert(t("error_no_doc"));
        return;
    }

    // 检测是否正在生成中 → 由取消按钮处理，生成按钮不应该触发
    if (TaskState.isGenerating(docContext.documentId)) {
        console.log("[Generate] Already generating, ignoring");
        return;
    }

    // Get Current Model
    const model = ModelManager.getModel(currentModelId);
    if (!model) {
        await app.showAlert("Selected model not found");
        return;
    }

    // 开始新的生成任务（会同步更新所有 Tab 的按钮）
    let taskId = null;
    let isSuccess = false;

    try {
        const prompt = root.querySelector("#prompt").value;
        if (!prompt.trim()) {
            throw new Error(t("error_no_prompt"));
        }

        // 1. Get selection bounds
        let bounds = await getSelectionBounds();
        let isAutoSelectAll = false;

        if (!bounds) {
            console.log("[Generate] No selection found, selecting entire document...");
            await selectAll();
            bounds = await getSelectionBounds();
            isAutoSelectAll = true;

            if (!bounds) {
                throw new Error(t("error_no_selection"));
            }
        }

        let width = Math.round(bounds.width);
        let height = Math.round(bounds.height);

        // 确保是8的倍数
        width = Math.round(width / 8) * 8;
        height = Math.round(height / 8) * 8;

        // 2. Adjust Ratio Logic
        // 如果模型强制要求比例限制，则忽略用户设置
        const forceRatio = model.capabilities?.forceRatioLimit === true;
        const adjustRatioEnabled = forceRatio || isAdjustRatioEnabled();

        if (adjustRatioEnabled) {
            // 使用模型定义的比例列表，或用户配置的通用列表
            const ratioList = (model.capabilities?.useModelRatios === true
                && Array.isArray(model.supportedRatios)
                && model.supportedRatios.length > 0)
                ? model.supportedRatios
                : null;
            const closest = findClosestRatio(width, height, ratioList);
            if (closest) {
                console.log(`[Generate] Auto Adjust Ratio to ${closest.ratioStr}${forceRatio ? ' (forced by model)' : ''}`);
                const expanded = expandToRatio(width, height, closest.ratio);

                const centerX = bounds.left + bounds.width / 2;
                const centerY = bounds.top + bounds.height / 2;

                const newLeft = Math.round(centerX - expanded.width / 2);
                const newTop = Math.round(centerY - expanded.height / 2);
                const newRight = newLeft + expanded.width;
                const newBottom = newTop + expanded.height;

                try {
                    await setSelection(newTop, newLeft, newBottom, newRight);
                    bounds = await getSelectionBounds();
                    if (bounds) {
                        width = Math.round(bounds.width);
                        height = Math.round(bounds.height);
                    }
                } catch (e) {
                    console.warn("Auto adjust selection failed:", e);
                }
            }
        }

        let selectionImage = null;
        try {
            selectionImage = await getSelectionBase64();
            if (selectionImage) console.log("Selection image captured successfully.");
        } catch (selErr) {
            console.warn("Selection capture warning:", selErr);
        }

        const watermark = false;
        const optimizePrompt = root.querySelector("#optimize-prompt")?.value || "disabled";

        // API Key
        const providerKey = model.providerId || model.provider;
        const apiKey = await getApiKey(providerKey);
        if (!apiKey) {
            throw new Error(t("error_no_api_key") + ` (${model.provider})`);
        }

        // AutoSize Scaling
        if (model.capabilities.auto_size) {
            const is2K = root.querySelector("#btn-size-2k")?.classList.contains("selected");
            const is4K = root.querySelector("#btn-size-4k")?.classList.contains("selected");

            if (is2K) {
                const dims = calculateAutoSizeDimensions(width, height, '2K');
                width = dims.width;
                height = dims.height;
            } else if (is4K) {
                const dims = calculateAutoSizeDimensions(width, height, '4K');
                width = dims.width;
                height = dims.height;
            }
        }

        const adapted = adaptSizeForApi(width, height);

        // Prepare reference images list
        const refImages = getRefImages();

        // Quantity
        let quantity = 1;
        let quantityPrefix = "";

        if (model.capabilities.multi_image) {
            quantity = Number(root.querySelector("#quantity-slider")?.value || 1);
            if (quantity > 1) {
                quantityPrefix = t("prompt_generate_x_images").replace("{0}", quantity);
            }
        }

        if (isAutoSelectAll) {
            try {
                await clearSelection();
            } catch (selectionClearError) {
                console.warn("[Generate] Failed to clear auto-created selection:", selectionClearError);
            }
        }

        const createResultMaskEnabled = Boolean(root.querySelector("#create-result-mask")?.checked);
        const createHiddenMaskEnabled = Boolean(root.querySelector("#create-hidden-mask")?.checked);
        const maskMode = createHiddenMaskEnabled ? "hidden" : (createResultMaskEnabled ? "selection" : "none");
        const feather = isAutoSelectAll ? 0 : Number(root.querySelector("#feather-value")?.value || 0);
        const task = TaskStore.createTask({
            documentId: docContext.documentId,
            documentName: docContext.documentName,
            tabType: TaskStore.TAB_EDIT,
            modelId: model.id,
            prompt,
            selectionBounds: bounds,
            feather,
            maskMode,
            estimatedSeconds: model.estimatedSeconds
        });

        if (!task) {
            console.log("[Generate] Document already has a running task");
            return;
        }

        taskId = task.taskId;
        TaskState.startTask(docContext.documentId, {
            estimatedSeconds: model.estimatedSeconds
        });
        TaskState.updateAllButtonsUI();
        console.log(`[Generate] Started with model: ${model.id} (${model.provider}), taskId: ${taskId}`);

        // 3. 构建参数
        const standardOptions = {
            prompt,
            width: adapted.width,
            height: adapted.height,
            selectionImage,            // 选区截图 (Edit Tab 始终有值)
            referenceImages: refImages, // 用户手动上传的参考图
            isEditMode: true,          // Edit Tab 标识
            quantity,
            quantityPrefix,
            watermark
        };

        // 收集模型特有参数
        const modelSpecificOptions = {};

        if (model.capabilities.optimize_prompt) {
            modelSpecificOptions.optimizePrompt = optimizePrompt;
        }
        if (model.capabilities.negative_prompt) {
            modelSpecificOptions.negativePrompt = root.querySelector("#negative-prompt")?.value || "";
        }
        if (model.capabilities.steps) {
            modelSpecificOptions.steps = Number(root.querySelector("#steps-value")?.value || 30);
        }
        if (model.capabilities.guidance) {
            modelSpecificOptions.guidance = Number(root.querySelector("#guidance-value")?.value || 3.5);
        }
        if (model.capabilities.max_size_input) {
            modelSpecificOptions.maxSize = Number(root.querySelector("#max-size-value")?.value || 2048);
        }
        if (model.capabilities.resolution) {
            const is1K = root.querySelector("#btn-res-1k")?.classList.contains("selected");
            const is4K = root.querySelector("#btn-res-4k")?.classList.contains("selected");
            modelSpecificOptions.resolution = is1K ? '1K' : (is4K ? '4K' : '2K');
        }
        if (model.capabilities.quality) {
            // 复用 resolution 控件 (2K=basic, 4K=high)
            const isHigh = root.querySelector("#btn-res-4k")?.classList.contains("selected");
            modelSpecificOptions.quality = isHigh ? 'high' : 'basic';
        }
        if (model.capabilities.quality_select) {
            modelSpecificOptions.quality = root.querySelector("#quality-select")?.value || "auto";
        }
        if (model.capabilities.google_search) {
            const googleSearchEnabled = root.querySelector("#btn-google-search-toggle")?.classList.contains("selected");
            modelSpecificOptions.googleSearch = Boolean(googleSearchEnabled);
        }

        // Grsai 特有参数
        if (model.capabilities.grsai_model_selector) {
            modelSpecificOptions.grsaiModel = root.querySelector("#grsai-model-selector")?.value || 'nano-banana-pro';
        }
        if (model.capabilities.grsai_resolution) {
            const btn1K = root.querySelector("#btn-grsai-res-1k");
            const btn2K = root.querySelector("#btn-grsai-res-2k");
            const btn4K = root.querySelector("#btn-grsai-res-4k");
            if (btn4K?.classList.contains("selected")) {
                modelSpecificOptions.grsaiResolution = '4K';
            } else if (btn1K?.classList.contains("selected")) {
                modelSpecificOptions.grsaiResolution = '1K';
            } else {
                modelSpecificOptions.grsaiResolution = '2K';
            }
        }
        if (model.capabilities.grsai_gpt_version) {
            modelSpecificOptions.grsaiGptVersion = root.querySelector("#grsai-gpt-version-selector")?.value || 'gpt-image-1.5';
        }

        const payload = model.createPayload({ ...standardOptions, ...modelSpecificOptions });

        // 按钮已在前面设置为"取消生成"状态，不再覆盖

        // 创建取消检查函数，用于支持轮询模式的模型（如 Grsai）在用户取消时立即停止
        const isCancelled = () => !TaskStore.getTask(taskId) || TaskStore.getTask(taskId)?.status === TaskStore.TASK_STATUS_CANCELLED;

        // Execute Request（传入取消检查回调）
        const resultUrls = await model.generate(payload, apiKey, isCancelled);

        // 检查任务是否仍有效（可能在 API 调用期间被取消）
        const currentTask = TaskStore.getTask(taskId);
        if (!currentTask || currentTask.status === TaskStore.TASK_STATUS_CANCELLED) {
            console.log("[Generate] Task was cancelled during API call, ignoring result");
            return;
        }

        if (!resultUrls || resultUrls.length === 0) {
            throw new Error(t("error_no_images"));
        }

        TaskStore.completeTask(taskId, resultUrls);
        isSuccess = true;

    } catch (e) {
        // 如果是因为取消导致的，不显示错误
        if (taskId && TaskStore.getTask(taskId)?.status === TaskStore.TASK_STATUS_CANCELLED) {
            console.log("[Generate] Error after cancellation, ignoring");
            return;
        }
        console.error("Generate error:", e);
        if (taskId) {
            TaskStore.failTask(taskId, e.message);
        }
        await app.showAlert(t("error_generate_failed") + `: ${e.message}`);
    } finally {
        // 结束任务，这会自动更新 UI
        if (taskId && isSuccess) {
            TaskState.finishTask(taskId);
        } else if (taskId) {
            TaskState.endTask(taskId);
        }
        TaskState.updateAllButtonsUI();
    }
}

/**
 * 处理取消按钮点击
 * @param {HTMLElement} root - DOM 根节点
 */
async function handleCancelClick(root) {
    const docContext = TaskStore.getCurrentDocumentContext();
    if (!docContext || !TaskState.isGenerating(docContext.documentId)) return;

    console.log("[Generate] Cancel requested");
    const confirmed = await showCancelConfirmation();
    if (confirmed) {
        console.log("[Generate] Task cancelled by user");
        TaskState.cancelTask(docContext.documentId);
        TaskState.updateAllButtonsUI();
    }
}

module.exports = { generate, handleCancelClick };
