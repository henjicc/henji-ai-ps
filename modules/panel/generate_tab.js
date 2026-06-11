// modules/panel/generate_tab.js
// Generate Tab 逻辑

const app = require("photoshop").app;
const { ModelManager } = require("../model_manager.js");
const { getApiKey, getRatioPresets } = require("../storage.js");
const { getSelectionBounds, setSelection, selectAll } = require("../photoshop/selection.js");
const { placeImageToSelection, replaceLayerContent, layerExists } = require("../photoshop/layer.js");
const { adaptSizeForApi } = require("../utils.js");
const { t } = require("../localization.js");
const { findClosestRatio, expandToRatio, calculateAutoSizeDimensions } = require("./size_utils.js");
const { createRefImageManager } = require("./ref_image_manager.js");
const TaskState = require("./task_state.js");

// 模块内部状态
let genModelId = null; // 由 refreshGenModelDropdown 从用户设置中初始化
let genRefManager = null;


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
 * 初始化 Generate Tab
 * @param {HTMLElement} root - DOM 根节点
 */
function initGenerateTab(root) {
    // 创建参考图管理器
    genRefManager = createRefImageManager({
        containerId: "#gen-ref-images",
        buttonId: "#gen-btn-add-ref",
        modelIdGetter: () => genModelId,
        maxReferenceImagesProperty: "maxRefImagesGenerate" // 优先使用 Generate Tab 专属限制
    });

    // 模型选择下拉框
    refreshGenModelDropdown(root);

    const genModelSelector = root.querySelector("#gen-model-selector");
    if (genModelSelector) {
        genModelSelector.addEventListener("change", (e) => {
            genModelId = e.target.value;
            console.log(`[GenTab] Model switched to: ${genModelId}`);
            updateGenUIForModel(root, genModelId);
        });
    }

    // 参考图上传按钮
    const genBtnAddRef = root.querySelector("#gen-btn-add-ref");
    if (genBtnAddRef) {
        genBtnAddRef.addEventListener("click", () => genRefManager.add());
        genBtnAddRef.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            genRefManager.addFromActiveLayers();
        });
    }

    // 生成按钮
    const genBtnGenerate = root.querySelector("#gen-btn-generate");
    if (genBtnGenerate) {
        genBtnGenerate.addEventListener("click", () => generateFromTab(root));
    }

    // 取消按钮
    const genBtnCancel = root.querySelector("#gen-btn-cancel-generate");
    if (genBtnCancel) {
        genBtnCancel.addEventListener("click", () => handleGenCancelClick(root));
    }

    // 高级参数折叠
    const genToggleAdvanced = root.querySelector("#gen-btn-toggle-advanced");
    if (genToggleAdvanced) {
        genToggleAdvanced.addEventListener("click", () => {
            const section = root.querySelector("#gen-advanced-section");
            section.classList.toggle("open");
            const arrow = genToggleAdvanced.querySelector(".arrow");
            if (arrow) {
                const isOpen = section.classList.contains("open");
                arrow.textContent = isOpen ? "▼" : "◀";
            }
        });
    }

    // 自动尺寸按钮
    const genBtn2K = root.querySelector("#gen-btn-size-2k");
    const genBtn4K = root.querySelector("#gen-btn-size-4k");

    function toggleGenQuality(btn) {
        if (btn.classList.contains("selected")) {
            btn.classList.remove("selected");
        } else {
            genBtn2K?.classList.remove("selected");
            genBtn4K?.classList.remove("selected");
            btn.classList.add("selected");
        }
    }

    if (genBtn2K && genBtn4K) {
        genBtn2K.addEventListener("click", () => toggleGenQuality(genBtn2K));
        genBtn4K.addEventListener("click", () => toggleGenQuality(genBtn4K));
    }

    // KIE 分辨率按钮
    const genBtnRes1K = root.querySelector("#gen-btn-res-1k");
    const genBtnRes2K = root.querySelector("#gen-btn-res-2k");
    const genBtnRes4K = root.querySelector("#gen-btn-res-4k");

    function toggleGenResolution(clickedBtn) {
        // 分辨率必须选中一个，不能取消
        if (clickedBtn.classList.contains("selected")) return;

        // 移除所有按钮的选中状态
        [genBtnRes1K, genBtnRes2K, genBtnRes4K].forEach(btn => {
            if (btn) btn.classList.remove("selected");
        });
        // 添加点击按钮的选中状态
        clickedBtn.classList.add("selected");
    }

    // 分别绑定事件（不要求全部存在）
    // 分别绑定事件（不要求全部存在）
    if (genBtnRes2K) {
        genBtnRes2K.addEventListener("click", () => toggleGenResolution(genBtnRes2K));
    }
    if (genBtnRes1K) {
        genBtnRes1K.addEventListener("click", () => toggleGenResolution(genBtnRes1K));
    }
    if (genBtnRes4K) {
        genBtnRes4K.addEventListener("click", () => toggleGenResolution(genBtnRes4K));
    }

    // Google 搜索开关按钮
    const genGoogleSearchToggleBtn = root.querySelector("#gen-btn-google-search-toggle");
    if (genGoogleSearchToggleBtn) {
        genGoogleSearchToggleBtn.addEventListener("click", () => {
            const enabled = !genGoogleSearchToggleBtn.classList.contains("selected");
            genGoogleSearchToggleBtn.classList.toggle("selected", enabled);
            genGoogleSearchToggleBtn.textContent = enabled ? t("option_enabled") : t("option_disabled");
        });
    }

    // Grsai Model 选择器和分辨率按钮
    const genGrsaiModelSelector = root.querySelector("#gen-grsai-model-selector");
    if (genGrsaiModelSelector) {
        genGrsaiModelSelector.addEventListener("change", (e) => {
            const selectedGrsaiModel = e.target.value;
            console.log(`[GenTab] Grsai model switched to: ${selectedGrsaiModel}`);
            updateGrsaiResolutionUIForGenTab(root, selectedGrsaiModel);
        });
    }

    // Grsai 分辨率按钮
    const genBtnGrsaiRes1K = root.querySelector("#gen-btn-grsai-res-1k");
    const genBtnGrsaiRes2K = root.querySelector("#gen-btn-grsai-res-2k");
    const genBtnGrsaiRes4K = root.querySelector("#gen-btn-grsai-res-4k");

    function toggleGenGrsaiResolution(clickedBtn) {
        if (clickedBtn.classList.contains("selected")) return;
        [genBtnGrsaiRes1K, genBtnGrsaiRes2K, genBtnGrsaiRes4K].forEach(btn => {
            if (btn) btn.classList.remove("selected");
        });
        clickedBtn.classList.add("selected");
    }

    if (genBtnGrsaiRes1K) genBtnGrsaiRes1K.addEventListener("click", () => toggleGenGrsaiResolution(genBtnGrsaiRes1K));
    if (genBtnGrsaiRes2K) genBtnGrsaiRes2K.addEventListener("click", () => toggleGenGrsaiResolution(genBtnGrsaiRes2K));
    if (genBtnGrsaiRes4K) genBtnGrsaiRes4K.addEventListener("click", () => toggleGenGrsaiResolution(genBtnGrsaiRes4K));

    // 数量滑块
    const genQuantitySlider = root.querySelector("#gen-quantity-slider");
    const genQuantityLabel = root.querySelector("#gen-quantity-value");
    if (genQuantitySlider && genQuantityLabel) {
        genQuantitySlider.addEventListener("input", () => {
            genQuantityLabel.textContent = genQuantitySlider.value;
        });
    }

    // 初始化 UI
    updateGenUIForModel(root, genModelId);

    // 初始化比例选择器
    initRatioSelector(root);
}

/**
 * 刷新 Generate Tab 模型下拉框
 */
function refreshGenModelDropdown(root) {
    const picker = root.querySelector("#gen-model-selector");
    if (!picker) return;

    let menu = picker.querySelector("sp-menu");
    if (!menu) {
        menu = document.createElement("sp-menu");
        menu.slot = "options";
        picker.appendChild(menu);
    }
    menu.innerHTML = ""; // 只清空菜单项，不销毁菜单本身

    // 1. 获取可见模型列表
    const validModels = ModelManager.getVisibleModels();

    if (validModels.length === 0) {
        console.warn("[GenTab] No valid models available!");
        return;
    }

    // 2. 获取默认模型
    const defaultModel = ModelManager.getDefaultModelForTab("generate");
    if (defaultModel && !genModelId) {
        genModelId = defaultModel.id;
    }

    // 3. 检查当前模型是否有效（可能被隐藏了）
    const isCurrentValid = validModels.some(m => m.id === genModelId);

    // 4. 如果当前模型无效，切换到第一个可用模型
    let modelToSelect = genModelId;
    if (!isCurrentValid || !genModelId) {
        modelToSelect = validModels[0].id;
        genModelId = modelToSelect;
        console.log(`[GenTab] Auto-switched to valid model: ${modelToSelect}`);

        // 关键：触发 UI 更新以反映新模型的参数
        updateGenUIForModel(root, modelToSelect);
    }

    // 5. 构建菜单
    validModels.forEach(model => {
        const item = document.createElement("sp-menu-item");
        item.value = model.id;
        item.id = `gen-model-${model.id}`;
        item.textContent = `${model.provider} - ${model.name}`;

        if (model.id === modelToSelect) {
            item.selected = true;
        }

        menu.appendChild(item);
    });

    // 6. 显式更新 Picker 的值
    picker.value = modelToSelect;
}

/**
 * 根据模型能力更新 Generate Tab UI
 */
function updateGenUIForModel(root, modelId) {
    const model = ModelManager.getModel(modelId);
    if (!model) return;

    const caps = model.capabilities || {};
    const limits = model.paramLimits || {};
    const defaults = model.defaultParams || {};

    // 自动尺寸
    const autoSizeContainer = root.querySelector("#gen-btn-size-2k")?.parentElement?.parentElement;
    if (autoSizeContainer) {
        autoSizeContainer.style.display = caps.auto_size ? "flex" : "none";
    }

    // 数量
    const quantityRow = root.querySelector("#gen-quantity-row");
    if (quantityRow) {
        quantityRow.style.display = caps.multi_image ? "flex" : "none";
        // 动态设置滑块最大值
        if (caps.multi_image) {
            const quantitySlider = root.querySelector("#gen-quantity-slider");
            const maxValue = caps.maxMultiImage || 6;
            if (quantitySlider) {
                quantitySlider.max = maxValue;
                // 如果当前值超过新的最大值，调整当前值
                if (Number(quantitySlider.value) > maxValue) {
                    quantitySlider.value = maxValue;
                    const quantityLabel = root.querySelector("#gen-quantity-value");
                    if (quantityLabel) quantityLabel.textContent = maxValue;
                }
            }
        }
    }

    // 提示词优化
    const optimizePromptRow = root.querySelector("#gen-optimize-prompt")?.closest('.param-row');
    if (optimizePromptRow) {
        optimizePromptRow.style.display = caps.optimize_prompt ? "flex" : "none";
    }

    const qualitySelectRow = root.querySelector("#gen-quality-select-row");
    const qualitySelect = root.querySelector("#gen-quality-select");
    if (qualitySelectRow) {
        qualitySelectRow.style.display = caps.quality_select ? "flex" : "none";
        if (qualitySelect) {
            qualitySelect.value = defaults.quality || "auto";
        }
    }

    // Google 搜索
    const googleSearchRow = root.querySelector("#gen-google-search-row");
    const googleSearchToggleBtn = root.querySelector("#gen-btn-google-search-toggle");
    if (googleSearchRow) {
        googleSearchRow.style.display = caps.google_search ? "flex" : "none";
        if (googleSearchToggleBtn) {
            const enabled = Boolean(defaults.googleSearch);
            googleSearchToggleBtn.classList.toggle("selected", enabled);
            googleSearchToggleBtn.textContent = enabled ? t("option_enabled") : t("option_disabled");
        }
    }

    // 参考图区域
    const refSection = root.querySelector("#gen-ref-section");
    if (refSection) {
        // 优先检查 ref_images_generate, 如果未定义则回退到 ref_images (Generate Tab 独有逻辑)
        const enabled = (caps.ref_images_generate !== undefined) ? caps.ref_images_generate : caps.ref_images;
        refSection.style.display = (enabled !== false) ? "block" : "none";
    }

    // 魔搭专有控件
    const negativePromptRow = root.querySelector("#gen-negative-prompt-row");
    if (negativePromptRow) {
        negativePromptRow.style.display = caps.negative_prompt ? "flex" : "none";
    }

    const stepsRow = root.querySelector("#gen-steps-row");
    if (stepsRow) {
        stepsRow.style.display = caps.steps ? "flex" : "none";
    }
    // 更新 steps 默认值
    const stepsInput = root.querySelector("#gen-steps-value");
    if (stepsInput && limits.steps && limits.steps.default !== undefined) {
        stepsInput.value = String(limits.steps.default);
    }

    const guidanceRow = root.querySelector("#gen-guidance-row");
    if (guidanceRow) {
        guidanceRow.style.display = caps.guidance ? "flex" : "none";
    }
    // 更新 guidance 默认值
    const guidanceInput = root.querySelector("#gen-guidance-value");
    if (guidanceInput && limits.guidance && limits.guidance.default !== undefined) {
        guidanceInput.value = String(limits.guidance.default);
    }

    const maxSizeRow = root.querySelector("#gen-max-size-row");
    if (maxSizeRow) {
        maxSizeRow.style.display = caps.max_size_input ? "flex" : "none";
    }
    // 更新 maxSize 默认值
    const maxSizeInput = root.querySelector("#gen-max-size-value");
    if (maxSizeInput && limits.maxSize && limits.maxSize.default !== undefined) {
        maxSizeInput.value = String(limits.maxSize.default);
    }

    // KIE 分辨率选择
    const resolutionRow = root.querySelector("#gen-resolution-row");
    if (resolutionRow) {
        // Nano/Seedream4.0 (resolution) 或 Seedream4.5 (quality) 或 GPT 1.5 (quality_ui)
        const show = caps.resolution || caps.quality || caps.quality_ui;
        resolutionRow.style.display = show ? "flex" : "none";

        if (show) {
            const label = resolutionRow.querySelector("sp-label");
            const btn1K = resolutionRow.querySelector("#gen-btn-res-1k");
            const btn2K = resolutionRow.querySelector("#gen-btn-res-2k");
            const btn4K = resolutionRow.querySelector("#gen-btn-res-4k");
            const resolutionButtons = [btn1K, btn2K, btn4K];

            resolutionButtons.forEach(btn => {
                if (btn) btn.classList.remove("selected");
            });

            if (caps.quality_ui) {
                // GPT 1.5: 显示 Quality, Medium, High
                label.textContent = t("label_quality");
                if (btn1K) btn1K.style.display = "none";
                btn2K.textContent = t("option_quality_medium");
                btn4K.textContent = t("option_quality_high");
                btn2K.classList.add("selected");
            } else {
                // 其他: 显示 Resolution，按模型能力决定 1K/2K/4K
                label.textContent = t("label_resolution");
                const supports1K = Array.isArray(model.resolutionOptions) && model.resolutionOptions.includes("1K");
                if (btn1K) {
                    btn1K.style.display = supports1K ? "inline-flex" : "none";
                    btn1K.textContent = "1K";
                }
                btn2K.textContent = "2K";
                btn4K.textContent = "4K";

                const defaultResolution = defaults.resolution || "2K";
                const defaultBtn = resolutionRow.querySelector(`#gen-btn-res-${defaultResolution.toLowerCase()}`);
                if (defaultBtn && defaultBtn.style.display !== "none") {
                    defaultBtn.classList.add("selected");
                } else {
                    btn2K.classList.add("selected");
                }
            }
        }
    }

    // Grsai 专有控件
    const grsaiModelRow = root.querySelector("#gen-grsai-model-row");
    const grsaiResolutionRow = root.querySelector("#gen-grsai-resolution-row");
    if (grsaiModelRow) {
        grsaiModelRow.style.display = caps.grsai_model_selector ? "flex" : "none";
    }
    if (grsaiResolutionRow) {
        if (caps.grsai_resolution) {
            const grsaiModelSelector = root.querySelector("#gen-grsai-model-selector");
            let currentGrsaiModel = 'nano-banana-pro';

            if (caps.grsai_model_selector) {
                currentGrsaiModel = grsaiModelSelector?.value || defaults.grsaiModel || 'nano-banana-pro';
            } else {
                currentGrsaiModel = defaults.grsaiModel || 'nano-banana-pro';
                if (grsaiModelSelector) grsaiModelSelector.value = currentGrsaiModel;
            }

            updateGrsaiResolutionUIForGenTab(root, currentGrsaiModel);
        } else {
            grsaiResolutionRow.style.display = "none";
        }
    }

    // Grsai GPT 版本选择器
    const grsaiGptVersionRow = root.querySelector("#gen-grsai-gpt-version-row");
    if (grsaiGptVersionRow) {
        grsaiGptVersionRow.style.display = caps.grsai_gpt_version ? "flex" : "none";
    }

    // 刷新比例按钮列表
    refreshRatioButtons(root, modelId);
}

/**
 * Generate Tab 核心生成函数
 */
async function generateFromTab(root) {
    console.log("[GenTab] Generate called");

    // 1. 检查是否正在生成
    if (TaskState.isGenerating()) {
        console.log("[GenTab] Already generating, ignoring");
        return;
    }

    const model = ModelManager.getModel(genModelId);
    if (!model) {
        await app.showAlert("Selected model not found");
        return;
    }

    // 2. 开始任务
    const taskId = TaskState.startTask({
        estimatedSeconds: model.estimatedSeconds
    });
    let isSuccess = false;

    try {
        console.log(`[GenTab] Started with model: ${model.id} (${model.provider}), taskId: ${taskId}`);
        const prompt = root.querySelector("#gen-prompt").value;
        if (!prompt.trim()) {
            throw new Error(t("error_no_prompt"));
        }

        // 1. 获取选区尺寸
        let bounds = await getSelectionBounds();

        if (!bounds) {
            console.log("[GenTab] No selection found, selecting entire document...");
            await selectAll();
            bounds = await getSelectionBounds();

            if (!bounds) {
                throw new Error(t("error_no_selection"));
            }
        }

        let width = Math.round(bounds.width);
        let height = Math.round(bounds.height);
        width = Math.round(width / 8) * 8;
        height = Math.round(height / 8) * 8;

        // 2. 「跟随选区」时自动规范到比例（优先模型比例，其次通用预设）
        const followBtn = root.querySelector("#gen-ratio-follow");
        const isFollowSelection = followBtn?.classList.contains("selected");

        if (isFollowSelection) {
            const ratioList = (Array.isArray(model.supportedRatios) && model.supportedRatios.length > 0)
                ? model.supportedRatios
                : getRatioPresets();
            const closest = findClosestRatio(width, height, ratioList);

            if (closest) {
                console.log(`[GenTab] Auto Adjust Ratio (follow selection) to ${closest.ratioStr}`);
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
                    console.warn("[GenTab] Auto adjust selection failed:", e);
                }
            }
        }

        // 检查任务是否已取消
        if (TaskState.getTaskId() !== taskId) {
            console.log("[GenTab] Task was cancelled, aborting");
            return;
        }

        const watermark = false;
        const optimizePrompt = root.querySelector("#gen-optimize-prompt")?.value || "disabled";

        const providerKey = model.providerId || model.provider;
        const apiKey = await getApiKey(providerKey);
        if (!apiKey) {
            throw new Error(t("error_no_api_key") + ` (${model.provider})`);
        }

        // 自动尺寸
        if (model.capabilities.auto_size) {
            const is2K = root.querySelector("#gen-btn-size-2k")?.classList.contains("selected");
            const is4K = root.querySelector("#gen-btn-size-4k")?.classList.contains("selected");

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

        // 只使用手动上传的参考图（不包含选区内容）
        const referenceImages = genRefManager ? genRefManager.getImages() : [];

        // 收集标准参数
        const standardOptions = {
            prompt,
            width: adapted.width,
            height: adapted.height,
            selectionImage: null,      // Generate Tab 不捕获选区图片
            referenceImages,           // 用户手动上传的参考图
            isEditMode: false,         // Generate Tab 标识
            watermark
        };

        // 收集模型特有参数
        const modelSpecificOptions = {};

        if (model.capabilities.multi_image) {
            const quantity = Number(root.querySelector("#gen-quantity-slider")?.value || 1);
            standardOptions.quantity = quantity;
            if (quantity > 1) {
                standardOptions.quantityPrefix = t("prompt_generate_x_images").replace("{0}", quantity);
            }
        }

        if (model.capabilities.optimize_prompt) {
            modelSpecificOptions.optimizePrompt = optimizePrompt;
        }
        if (model.capabilities.negative_prompt) {
            modelSpecificOptions.negativePrompt = root.querySelector("#gen-negative-prompt")?.value || "";
        }
        if (model.capabilities.steps) {
            modelSpecificOptions.steps = Number(root.querySelector("#gen-steps-value")?.value || 30);
        }
        if (model.capabilities.guidance) {
            modelSpecificOptions.guidance = Number(root.querySelector("#gen-guidance-value")?.value || 3.5);
        }
        if (model.capabilities.max_size_input) {
            modelSpecificOptions.maxSize = Number(root.querySelector("#gen-max-size-value")?.value || 2048);
        }
        if (model.capabilities.resolution) {
            const is1K = root.querySelector("#gen-btn-res-1k")?.classList.contains("selected");
            const is4K = root.querySelector("#gen-btn-res-4k")?.classList.contains("selected");
            modelSpecificOptions.resolution = is1K ? '1K' : (is4K ? '4K' : '2K');
        }
        if (model.capabilities.quality) {
            // 复用 resolution 控件 (2K=basic, 4K=high)
            const isHigh = root.querySelector("#gen-btn-res-4k")?.classList.contains("selected");
            modelSpecificOptions.quality = isHigh ? 'high' : 'basic';
        }
        if (model.capabilities.quality_select) {
            modelSpecificOptions.quality = root.querySelector("#gen-quality-select")?.value || "auto";
        }
        if (model.capabilities.google_search) {
            const googleSearchEnabled = root.querySelector("#gen-btn-google-search-toggle")?.classList.contains("selected");
            modelSpecificOptions.googleSearch = Boolean(googleSearchEnabled);
        }

        // Grsai 特有参数
        if (model.capabilities.grsai_model_selector) {
            modelSpecificOptions.grsaiModel = root.querySelector("#gen-grsai-model-selector")?.value || 'nano-banana-pro';
        }
        if (model.capabilities.grsai_resolution) {
            const btn1K = root.querySelector("#gen-btn-grsai-res-1k");
            const btn2K = root.querySelector("#gen-btn-grsai-res-2k");
            const btn4K = root.querySelector("#gen-btn-grsai-res-4k");
            if (btn4K?.classList.contains("selected")) {
                modelSpecificOptions.grsaiResolution = '4K';
            } else if (btn1K?.classList.contains("selected")) {
                modelSpecificOptions.grsaiResolution = '1K';
            } else {
                modelSpecificOptions.grsaiResolution = '2K';
            }
        }
        if (model.capabilities.grsai_gpt_version) {
            modelSpecificOptions.grsaiGptVersion = root.querySelector("#gen-grsai-gpt-version-selector")?.value || 'gpt-image-1.5';
        }

        const payload = model.createPayload({ ...standardOptions, ...modelSpecificOptions });

        // 按钮已在前面设置为"取消生成"状态，不再覆盖

        // 创建取消检查函数，用于支持轮询模式的模型（如 Grsai）在用户取消时立即停止
        const isCancelled = () => TaskState.getTaskId() !== taskId;

        // Execute Request（传入取消检查回调）
        const resultUrls = await model.generate(payload, apiKey, isCancelled);

        // 检查任务是否仍有效（可能在 API 调用期间被取消）
        if (TaskState.getTaskId() !== taskId) {
            console.log("[GenTab] Task was cancelled during API call, ignoring result");
            return;
        }

        if (!resultUrls || resultUrls.length === 0) {
            throw new Error(t("error_no_images"));
        }

        // 放置到选区（生成 Tab 不应用羽化）
        let firstLayerId = null;
        if (resultUrls.length > 0) {
            // 此时取消按钮仍然显示，不需要修改文字
            firstLayerId = await placeImageToSelection(resultUrls[0], bounds, prompt, 0);
        }

        renderGenResults(root, resultUrls, bounds, prompt, firstLayerId);
        isSuccess = true;

    } catch (e) {
        // 如果是因为取消导致的，不显示错误
        if (TaskState.getTaskId() !== taskId) {
            console.log("[GenTab] Error after cancellation, ignoring");
            return;
        }
        console.error("[GenTab] Generate error:", e);
        await app.showAlert(t("error_generate_failed") + `: ${e.message}`);
    } finally {
        if (isSuccess) {
            TaskState.finishTask(taskId);
        } else {
            TaskState.endTask(taskId);
        }
    }
}

/**
 * 渲染 Generate Tab 结果
 */
function renderGenResults(root, urls, savedBounds, savedPrompt, initialLayerId) {
    const section = root.querySelector("#gen-results-section");
    const container = root.querySelector("#gen-result-gallery");
    section.style.display = "flex";
    container.innerHTML = "";

    let currentLayerId = initialLayerId;
    let currentUrl = urls[0];

    urls.forEach((url, index) => {
        const thumb = document.createElement("img");
        thumb.src = url;
        thumb.style.width = "60px";
        thumb.style.height = "60px";
        thumb.style.objectFit = "contain";
        thumb.style.cursor = "pointer";
        thumb.style.margin = "4px";
        thumb.style.border = "2px solid transparent";

        const snapshotBounds = savedBounds ? { ...savedBounds } : null;
        const snapshotPrompt = savedPrompt || "";

        thumb.addEventListener("click", async () => {
            const layerStillExists = layerExists(currentLayerId);

            if (layerStillExists && url === currentUrl) {
                console.log("[renderGenResults] Same image already displayed and layer exists, ignoring");
                return;
            }

            container.querySelectorAll("img").forEach(i => i.style.borderColor = "transparent");
            thumb.style.borderColor = "#2680eb";

            try {
                if (layerStillExists && currentLayerId) {
                    currentLayerId = await replaceLayerContent(currentLayerId, url, snapshotBounds, snapshotPrompt, 0);
                } else {
                    currentLayerId = await placeImageToSelection(url, snapshotBounds, snapshotPrompt, 0);
                }
                currentUrl = url;
            } catch (e) {
                await app.showAlert("上图失败: " + e.message);
            }
        });
        container.appendChild(thumb);
    });
}

/**
 * 获取当前 Generate Tab 模型 ID
 */
function getGenModelId() {
    return genModelId;
}

/**
 * 处理取消按钮点击
 * @param {HTMLElement} root - DOM 根节点
 */
async function handleGenCancelClick(root) {
    if (!TaskState.isGenerating()) return;

    console.log("[GenTab] Cancel requested");
    const confirmed = await showCancelConfirmation();
    if (confirmed) {
        console.log("[GenTab] Task cancelled by user");
        TaskState.cancelTask();
    }
}

/**
 * Grsai Model 变体配置
 */
const GRSAI_MODEL_VARIANTS = {
    'nano-banana-fast': { resolutions: null },
    'nano-banana': { resolutions: null },
    'nano-banana-2': { resolutions: ['1K', '2K', '4K'], default: '2K' },
    'nano-banana-pro': { resolutions: ['1K', '2K', '4K'], default: '2K' },
    'nano-banana-pro-vt': { resolutions: ['1K', '2K', '4K'], default: '2K' },
    'nano-banana-pro-cl': { resolutions: ['1K', '2K', '4K'], default: '2K' },
    'nano-banana-pro-vip': { resolutions: ['1K', '2K'], default: '2K' },
    'nano-banana-pro-4k-vip': { resolutions: ['4K'], default: '4K' }
};

/**
 * 根据选择的 Grsai model 更新 Generate Tab 分辨率按钮
 * @param {HTMLElement} root - DOM 根节点
 * @param {string} modelName - Grsai model 名称
 */
function updateGrsaiResolutionUIForGenTab(root, modelName) {
    const variant = GRSAI_MODEL_VARIANTS[modelName];
    const resolutionRow = root.querySelector('#gen-grsai-resolution-row');
    const btn1K = root.querySelector('#gen-btn-grsai-res-1k');
    const btn2K = root.querySelector('#gen-btn-grsai-res-2k');
    const btn4K = root.querySelector('#gen-btn-grsai-res-4k');

    if (!resolutionRow) return;

    // 如果模型不支持分辨率选择，隐藏整行
    if (!variant || !variant.resolutions) {
        resolutionRow.style.display = 'none';
        console.log(`[GenTab] Model ${modelName} does not support resolution, hiding row`);
        return;
    }

    resolutionRow.style.display = 'flex';
    const supported = variant.resolutions;
    const defaultRes = variant.default;

    // 更新每个按钮的可见性
    if (btn1K) btn1K.style.display = supported.includes('1K') ? 'inline-flex' : 'none';
    if (btn2K) btn2K.style.display = supported.includes('2K') ? 'inline-flex' : 'none';
    if (btn4K) btn4K.style.display = supported.includes('4K') ? 'inline-flex' : 'none';

    // 清除所有选中状态
    [btn1K, btn2K, btn4K].forEach(btn => {
        if (btn) btn.classList.remove('selected');
    });

    // 选中默认分辨率
    const defaultBtn = root.querySelector(`#gen-btn-grsai-res-${defaultRes.toLowerCase()}`);
    if (defaultBtn) {
        defaultBtn.classList.add('selected');
    }

    console.log(`[GenTab] Model ${modelName}: supported=${supported.join(',')}, default=${defaultRes}`);
}

/**
 * 初始化比例选择器
 * @param {HTMLElement} root - DOM 根节点
 */
function initRatioSelector(root) {
    const container = root.querySelector("#gen-ratio-buttons");
    const followBtn = root.querySelector("#gen-ratio-follow");

    if (!container || !followBtn) {
        console.error("[GenTab] Ratio selector elements not found");
        return;
    }

    // 绑定「跟随选区」按钮事件
    followBtn.addEventListener("click", () => {
        // 清除所有选中状态
        container.querySelectorAll(".ratio-btn").forEach(btn => btn.classList.remove("selected"));
        followBtn.classList.add("selected");
        console.log("[GenTab] Ratio mode: Follow Selection");
    });

    // 初始加载比例按钮
    refreshRatioButtons(root, genModelId);
}

/**
 * 刷新比例按钮列表
 * @param {HTMLElement} root - DOM 根节点
 * @param {string} modelId - 当前模型 ID
 */
function refreshRatioButtons(root, modelId) {
    const container = root.querySelector("#gen-ratio-buttons");
    const followBtn = root.querySelector("#gen-ratio-follow");

    if (!container) return;

    // 移除旧的动态生成的按钮（保留「跟随选区」按钮）
    container.querySelectorAll(".ratio-btn:not(#gen-ratio-follow)").forEach(btn => btn.remove());

    // 获取比例列表
    const model = ModelManager.getModel(modelId);
    let ratios = [];

    if (model && model.supportedRatios && model.supportedRatios.length > 0) {
        // 使用模型的比例限制
        ratios = model.supportedRatios;
        console.log(`[GenTab] Using model ratios for ${modelId}:`, ratios);
    } else {
        // 使用全局预设
        ratios = getRatioPresets();
        console.log("[GenTab] Using global ratio presets:", ratios);
    }

    // 创建比例按钮
    ratios.forEach(ratioStr => {
        const btn = document.createElement("sp-action-button");
        btn.size = "s";
        btn.className = "ratio-btn";
        btn.textContent = ratioStr;
        btn.dataset.ratio = ratioStr;

        btn.addEventListener("click", async () => {
            // 清除所有选中状态
            container.querySelectorAll(".ratio-btn").forEach(b => b.classList.remove("selected"));
            btn.classList.add("selected");

            // 创建对应比例的选区
            await createRatioSelection(ratioStr);
        });

        container.appendChild(btn);
    });

    // 确保「跟随选区」处于选中状态
    if (followBtn) {
        container.querySelectorAll(".ratio-btn").forEach(btn => btn.classList.remove("selected"));
        followBtn.classList.add("selected");
    }
}

/**
 * 创建指定比例的居中选区
 * @param {string} ratioStr - 比例字符串，如 "16:9"
 */
async function createRatioSelection(ratioStr) {
    const doc = app.activeDocument;
    if (!doc) {
        console.warn("[GenTab] No active document for ratio selection");
        return;
    }

    // 解析比例
    const parts = ratioStr.split(":");
    if (parts.length !== 2) {
        console.error(`[GenTab] Invalid ratio format: ${ratioStr}`);
        return;
    }

    const ratioW = parseInt(parts[0], 10);
    const ratioH = parseInt(parts[1], 10);
    if (isNaN(ratioW) || isNaN(ratioH) || ratioW <= 0 || ratioH <= 0) {
        console.error(`[GenTab] Invalid ratio values: ${ratioStr}`);
        return;
    }

    const docWidth = doc.width;
    const docHeight = doc.height;
    const targetRatio = ratioW / ratioH;
    const docRatio = docWidth / docHeight;

    let selWidth, selHeight;

    // 计算选区尺寸（使选区尽可能填满文档）
    if (targetRatio > docRatio) {
        // 目标比例更宽，以宽度为基准
        selWidth = docWidth;
        selHeight = docWidth / targetRatio;
    } else {
        // 目标比例更高或相等，以高度为基准
        selHeight = docHeight;
        selWidth = docHeight * targetRatio;
    }

    // 居中选区
    const left = Math.round((docWidth - selWidth) / 2);
    const top = Math.round((docHeight - selHeight) / 2);
    const right = Math.round(left + selWidth);
    const bottom = Math.round(top + selHeight);

    console.log(`[GenTab] Creating ${ratioStr} selection: ${left}, ${top}, ${right}, ${bottom}`);

    try {
        await setSelection(top, left, bottom, right);
        console.log(`[GenTab] Selection created for ${ratioStr}`);
    } catch (e) {
        console.error(`[GenTab] Failed to create selection: ${e.message}`);
    }
}

module.exports = {
    initGenerateTab,
    refreshGenModelDropdown,
    updateGenUIForModel,
    generateFromTab,
    handleGenCancelClick,
    getGenModelId
};
