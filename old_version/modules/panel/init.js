// modules/panel/init.js
// 初始化逻辑

const app = require("photoshop").app;
const { ModelManager } = require("../model_manager.js");
const { saveApiKey, getSavedLanguage, setSavedLanguage, setAdjustRatioEnabled, getLayerColor, setLayerColor } = require("../storage.js");
const { initLanguageFromHost, setLanguage, applyTranslations, t } = require("../localization.js");
const { openSettings, closeSettings, refreshPresetDropdown, setupRatioLogic } = require("./settings.js");
const { generate, handleCancelClick } = require("./generate.js");
const { initGenerateTab, refreshGenModelDropdown, handleGenCancelClick } = require("./generate_tab.js");
const { initToolsTab } = require("./tools_tab.js");
const { createRefImageManager } = require("./ref_image_manager.js");
const panelHtml = require("./html.js");
const TaskState = require("./task_state.js");
const TaskStore = require("./document_task_store.js");
const { renderResults } = require("./results.js");
const { createTaskCenter } = require("./task_center.js");
const action = require("photoshop").action;

// 模块内部状态
let currentModelId = null;
let editRefManager = null;
let savedRootNode = null; // 保存 rootNode 引用
let taskCenter = null;
let listenerRegistered = false;
let syncTimer = null;
let storeListenerRegistered = false;
let isSyncingUI = false;

// 注册模型更新监听器
ModelManager.addListener(() => {
    console.log("[init.js] Model list updated, refreshing UI...");
    if (savedRootNode) {
        refreshModelDropdown(savedRootNode);
        refreshGenModelDropdown(savedRootNode);
    }
});

/**
 * 初始化面板
 * @param {HTMLElement} node - DOM 根节点（必须由 UXP show 事件提供）
 */
function initPanel(node) {
    const rootNode = node || document.body;
    savedRootNode = rootNode; // 保存引用供回调使用
    TaskState.setRootNode(rootNode);
    TaskStore.syncOpenDocuments({ silent: true });

    // 动态注入 HTML 内容
    rootNode.innerHTML = panelHtml;
    taskCenter = createTaskCenter(rootNode);

    // 获取默认模型
    const defaultModel = ModelManager.getDefaultModelForTab("edit");
    currentModelId = defaultModel ? defaultModel.id : "seedream-4.5";

    // 创建 Edit Tab 参考图管理器
    editRefManager = createRefImageManager({
        containerId: "#ref-images",
        buttonId: "#btn-add-ref",
        modelIdGetter: () => currentModelId
    });

    // 1. Tab 切换逻辑
    const tabs = rootNode.querySelectorAll("#main-tabs .sp-tab");
    tabs.forEach(tab => {
        tab.addEventListener("click", () => {
            const tabName = tab.dataset.tab;
            switchTab(rootNode, tabName);
            tabs.forEach(t => t.classList.remove("selected"));
            tab.classList.add("selected");
        });
    });

    // 2. 设置按钮
    const btnSettings = rootNode.querySelector("#btn-open-settings");
    if (btnSettings) {
        btnSettings.addEventListener("click", () => openSettings(rootNode));
    }

    // 3. 设置保存和关闭
    const btnCloseSettings = rootNode.querySelector("#btn-close-settings");
    if (btnCloseSettings) {
        btnCloseSettings.addEventListener("click", () => closeSettings(rootNode, switchTab));
    }

    // API Key 保存
    const apiKeyField = rootNode.querySelector("#api-key-ppio");
    if (apiKeyField) {
        apiKeyField.addEventListener("change", (e) => saveApiKey("ppio", e.target.value));
    }

    const modelscopeKeyField = rootNode.querySelector("#api-key-modelscope");
    if (modelscopeKeyField) {
        modelscopeKeyField.addEventListener("change", (e) => saveApiKey("modelscope", e.target.value));
    }

    const kieKeyField = rootNode.querySelector("#api-key-kie");
    if (kieKeyField) {
        kieKeyField.addEventListener("change", (e) => saveApiKey("kie", e.target.value));
    }

    const grsaiKeyField = rootNode.querySelector("#api-key-grsai");
    if (grsaiKeyField) {
        grsaiKeyField.addEventListener("change", (e) => saveApiKey("grsai", e.target.value));
    }

    // 语言选择
    const langSelector = rootNode.querySelector("#language-selector");
    if (langSelector) {
        langSelector.addEventListener("change", (e) => {
            setSavedLanguage(e.target.value);
            setLanguage(e.target.value);
            applyTranslations(rootNode);
        });
    }

    // 调整选区比例
    const adjustRatioCheckbox = rootNode.querySelector("#adjust-ratio");
    if (adjustRatioCheckbox) {
        adjustRatioCheckbox.addEventListener("change", (e) => {
            setAdjustRatioEnabled(e.target.checked);
        });
    }

    // 图层颜色
    const colorSwatches = rootNode.querySelectorAll("#layer-color-swatches .color-swatch");
    if (colorSwatches.length > 0) {
        const savedColor = getLayerColor();
        colorSwatches.forEach(swatch => {
            if (swatch.dataset.color === savedColor) {
                swatch.classList.add("selected");
            } else {
                swatch.classList.remove("selected");
            }

            swatch.addEventListener("click", () => {
                colorSwatches.forEach(s => s.classList.remove("selected"));
                swatch.classList.add("selected");
                setLayerColor(swatch.dataset.color);
                console.log(`[Settings] Layer color set to: ${swatch.dataset.color}`);
            });
        });
    }

    // 4. Edit Tab 事件绑定
    const addRefBtn = rootNode.querySelector("#btn-add-ref");
    if (addRefBtn) {
        addRefBtn.addEventListener("click", () => editRefManager.add());
        addRefBtn.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            editRefManager.addFromActiveLayers();
        });
    }

    rootNode.querySelector("#btn-generate")?.addEventListener("click", () => {
        generate(rootNode, currentModelId, () => editRefManager.getImages());
    });

    rootNode.querySelector("#btn-cancel-generate")?.addEventListener("click", () => {
        handleCancelClick(rootNode);
    });

    const createResultMaskCheckbox = rootNode.querySelector("#create-result-mask");
    const createHiddenMaskCheckbox = rootNode.querySelector("#create-hidden-mask");
    const maskFeatherRow = rootNode.querySelector("#mask-feather-row");
    const featherInput = rootNode.querySelector("#feather-value");

    function syncMaskControls(changedBy) {
        const resultMaskEnabled = Boolean(createResultMaskCheckbox?.checked);
        const hiddenMaskEnabled = Boolean(createHiddenMaskCheckbox?.checked);

        if (changedBy === "result" && resultMaskEnabled && createHiddenMaskCheckbox) {
            createHiddenMaskCheckbox.checked = false;
        }
        if (changedBy === "hidden" && hiddenMaskEnabled && createResultMaskCheckbox) {
            createResultMaskCheckbox.checked = false;
        }

        const finalResultMaskEnabled = Boolean(createResultMaskCheckbox?.checked);
        if (maskFeatherRow) {
            maskFeatherRow.style.opacity = finalResultMaskEnabled ? "1" : "0.5";
        }
        if (featherInput) {
            featherInput.disabled = !finalResultMaskEnabled;
        }
    }

    if (createResultMaskCheckbox) {
        createResultMaskCheckbox.addEventListener("change", () => syncMaskControls("result"));
    }
    if (createHiddenMaskCheckbox) {
        createHiddenMaskCheckbox.addEventListener("change", () => syncMaskControls("hidden"));
    }
    syncMaskControls();

    // 高级参数折叠
    const toggleAdvanced = rootNode.querySelector("#btn-toggle-advanced");
    if (toggleAdvanced) {
        toggleAdvanced.addEventListener("click", () => {
            const section = rootNode.querySelector("#advanced-section");
            section.classList.toggle("open");
            const arrow = toggleAdvanced.querySelector(".arrow");
            if (arrow) {
                const isOpen = section.classList.contains("open");
                arrow.textContent = isOpen ? "▼" : "◀";
            }
        });
    }

    // 质量按钮
    const btn2K = rootNode.querySelector("#btn-size-2k");
    const btn4K = rootNode.querySelector("#btn-size-4k");

    function toggleQuality(btn) {
        if (btn.classList.contains("selected")) {
            btn.classList.remove("selected");
        } else {
            btn2K?.classList.remove("selected");
            btn4K?.classList.remove("selected");
            btn.classList.add("selected");
        }
    }

    if (btn2K && btn4K) {
        btn2K.addEventListener("click", () => toggleQuality(btn2K));
        btn4K.addEventListener("click", () => toggleQuality(btn4K));
    }

    // KIE 分辨率按钮
    const btnRes1K = rootNode.querySelector("#btn-res-1k");
    const btnRes2K = rootNode.querySelector("#btn-res-2k");
    const btnRes4K = rootNode.querySelector("#btn-res-4k");

    function toggleResolution(clickedBtn) {
        // 分辨率必须选中一个，不能取消
        if (clickedBtn.classList.contains("selected")) return;

        // 移除所有按钮的选中状态
        [btnRes1K, btnRes2K, btnRes4K].forEach(btn => {
            if (btn) btn.classList.remove("selected");
        });
        // 添加点击按钮的选中状态
        clickedBtn.classList.add("selected");
    }

    // 分别绑定事件（不要求全部存在）
    // 分别绑定事件（不要求全部存在）
    if (btnRes2K) {
        btnRes2K.addEventListener("click", () => toggleResolution(btnRes2K));
    }
    if (btnRes1K) {
        btnRes1K.addEventListener("click", () => toggleResolution(btnRes1K));
    }
    if (btnRes4K) {
        btnRes4K.addEventListener("click", () => toggleResolution(btnRes4K));
    }

    // Google 搜索开关按钮
    const googleSearchToggleBtn = rootNode.querySelector("#btn-google-search-toggle");
    if (googleSearchToggleBtn) {
        googleSearchToggleBtn.addEventListener("click", () => {
            const enabled = !googleSearchToggleBtn.classList.contains("selected");
            googleSearchToggleBtn.classList.toggle("selected", enabled);
            googleSearchToggleBtn.textContent = enabled ? t("option_enabled") : t("option_disabled");
        });
    }

    // Grsai Model 选择器和分辨率按钮
    const grsaiModelSelector = rootNode.querySelector("#grsai-model-selector");
    if (grsaiModelSelector) {
        grsaiModelSelector.addEventListener("change", (e) => {
            const selectedGrsaiModel = e.target.value;
            console.log(`[Panel] Grsai model switched to: ${selectedGrsaiModel}`);
            updateGrsaiResolutionUI(rootNode, selectedGrsaiModel);
        });
    }

    // Grsai 分辨率按钮
    const btnGrsaiRes1K = rootNode.querySelector("#btn-grsai-res-1k");
    const btnGrsaiRes2K = rootNode.querySelector("#btn-grsai-res-2k");
    const btnGrsaiRes4K = rootNode.querySelector("#btn-grsai-res-4k");

    function toggleGrsaiResolution(clickedBtn) {
        if (clickedBtn.classList.contains("selected")) return;
        [btnGrsaiRes1K, btnGrsaiRes2K, btnGrsaiRes4K].forEach(btn => {
            if (btn) btn.classList.remove("selected");
        });
        clickedBtn.classList.add("selected");
    }

    if (btnGrsaiRes1K) btnGrsaiRes1K.addEventListener("click", () => toggleGrsaiResolution(btnGrsaiRes1K));
    if (btnGrsaiRes2K) btnGrsaiRes2K.addEventListener("click", () => toggleGrsaiResolution(btnGrsaiRes2K));
    if (btnGrsaiRes4K) btnGrsaiRes4K.addEventListener("click", () => toggleGrsaiResolution(btnGrsaiRes4K));

    // 数量滑块
    const quantitySlider = rootNode.querySelector("#quantity-slider");
    const quantityLabel = rootNode.querySelector("#quantity-value");
    if (quantitySlider && quantityLabel) {
        quantitySlider.addEventListener("input", () => {
            quantityLabel.textContent = quantitySlider.value;
        });
    }

    // 初始化可拖拽调整大小的文本框
    setupResizableTextareas(rootNode);

    // 模型选择
    refreshModelDropdown(rootNode);

    const modelSelector = rootNode.querySelector("#model-selector");
    if (modelSelector) {
        modelSelector.addEventListener("change", (e) => {
            currentModelId = e.target.value;
            console.log(`[Panel] Model switched to: ${currentModelId}`);
            updateUIForModel(rootNode, currentModelId);
        });
    }

    // 初始化加载
    setupRatioLogic(rootNode);
    refreshPresetDropdown(rootNode);

    // 加载语言并应用翻译
    // 优先使用用户保存的偏好，否则从 Photoshop 自动检测
    const savedLang = getSavedLanguage();
    if (savedLang) {
        setLanguage(savedLang);
    } else {
        initLanguageFromHost();
    }
    applyTranslations(rootNode);

    // 应用模型名称显示设置
    updateModelDisplay(rootNode);

    // Initial UI update based on default model
    updateUIForModel(rootNode, currentModelId);

    // 初始化 Generate Tab
    initGenerateTab(rootNode);

    // 初始化 Tools Tab
    initToolsTab(rootNode);

    bindTaskCenter(rootNode);
    registerDocumentListeners();
    registerStoreListener();
    syncActiveDocumentUI();
}

/**
 * Tab 切换
 */
function switchTab(root, tabName) {
    const tabMap = {
        "edit": root.querySelector("#tab-content-edit"),
        "generate": root.querySelector("#tab-content-generate"),
        "tools": root.querySelector("#tab-content-tools")
    };

    Object.keys(tabMap).forEach(key => {
        const content = tabMap[key];
        if (content) {
            if (key === tabName) {
                content.classList.remove("hidden");
            } else {
                content.classList.add("hidden");
            }
        }
    });
}

function getResultConfig(tabType) {
    if (tabType === TaskStore.TAB_GENERATE) {
        return {
            sectionId: "#gen-results-section",
            galleryId: "#gen-result-gallery",
            titleId: "#gen-results-title",
            featherElementId: null
        };
    }

    return {
        sectionId: "#results-section",
        galleryId: "#result-gallery",
        titleId: "#results-title",
        featherElementId: "#feather-value"
    };
}

function renderCurrentDocumentResults(root, tabType) {
    const docContext = TaskStore.getCurrentDocumentContext();
    const config = getResultConfig(tabType);
    const section = root.querySelector(config.sectionId);
    const title = root.querySelector(config.titleId);

    if (!section || !title) return;

    if (!docContext) {
        section.style.display = "none";
        title.textContent = t("label_results");
        return;
    }

    const resultState = TaskStore.getResultState(docContext.documentId, tabType);
    if (!resultState || !Array.isArray(resultState.resultUrls) || resultState.resultUrls.length === 0) {
        section.style.display = "none";
        title.textContent = t("label_results");
        return;
    }

    title.textContent = resultState.hasPendingPlacement ? t("label_results_pending") : t("label_results");
    renderResults(root, resultState.resultUrls, resultState.selectionBounds, resultState.prompt, {
        resultSectionId: config.sectionId,
        resultGalleryId: config.galleryId,
        featherElementId: config.featherElementId || undefined,
        taskId: resultState.taskId,
        documentId: resultState.documentId
    });
}

function syncActiveDocumentUI() {
    if (!savedRootNode || isSyncingUI) return;

    isSyncingUI = true;
    try {
        TaskStore.syncOpenDocuments({ silent: true });
        TaskState.updateAllButtonsUI();
        renderCurrentDocumentResults(savedRootNode, TaskStore.TAB_EDIT);
        renderCurrentDocumentResults(savedRootNode, TaskStore.TAB_GENERATE);
        if (taskCenter) {
            taskCenter.render();
        }
    } finally {
        isSyncingUI = false;
    }
}

function handleTaskStoreChange() {
    syncActiveDocumentUI();
}

function scheduleSync() {
    if (syncTimer) {
        clearTimeout(syncTimer);
    }

    syncTimer = setTimeout(() => {
        syncTimer = null;
        syncActiveDocumentUI();
    }, 80);
}

function registerDocumentListeners() {
    if (listenerRegistered) return;

    action.addNotificationListener(["select", "open", "close"], () => {
        scheduleSync();
    });
    listenerRegistered = true;
}

function registerStoreListener() {
    if (storeListenerRegistered) return;
    TaskStore.addListener(handleTaskStoreChange);
    storeListenerRegistered = true;
}

function bindTaskCenter(root) {
    if (!taskCenter) return;

    taskCenter.bindActions({
        onCancel: async (taskId) => {
            TaskStore.cancelTask(taskId);
            TaskState.endTask(taskId);
            TaskState.updateAllButtonsUI();
        },
        onSwitch: async (taskId) => {
            const task = TaskStore.getTask(taskId);
            if (!task) return;

            try {
                await TaskStore.activateDocument(task.documentId);
            } catch (error) {
                await app.showAlert(`${t("error_switch_document_failed")}: ${error.message}`);
            }
        },
        onClear: async (taskId) => {
            TaskStore.clearTask(taskId);
        }
    });
}

/**
 * 刷新模型下拉框
 */
function refreshModelDropdown(root) {
    const picker = root.querySelector("#model-selector");
    if (!picker) return;

    let menu = picker.querySelector("sp-menu");
    if (!menu) {
        menu = document.createElement("sp-menu");
        menu.slot = "options";
        picker.appendChild(menu);
    }
    menu.innerHTML = "";

    const validModels = ModelManager.getVisibleModels().filter(model => {
        return !model.capabilities || model.capabilities.edit !== false;
    });

    if (validModels.length === 0) return;

    const isCurrentValid = validModels.some(m => m.id === currentModelId);

    let modelToSelect = currentModelId;
    if (!isCurrentValid || !currentModelId) {
        modelToSelect = validModels[0].id;
        currentModelId = modelToSelect;
        updateUIForModel(root, modelToSelect);
    }

    validModels.forEach(model => {
        const item = document.createElement("sp-menu-item");
        item.value = model.id;
        item.id = `model-${model.id}`;
        item.textContent = `${model.provider} - ${model.name}`;

        if (model.id === modelToSelect) {
            item.selected = true;
        }

        menu.appendChild(item);
    });

    picker.value = modelToSelect;
}

/**
 * 更新模型显示
 */
function updateModelDisplay(root) {
    const models = ModelManager.getAllModels();

    models.forEach(model => {
        const menuItem = root.querySelector(`#model-${model.id}`);
        if (menuItem) {
            menuItem.textContent = `${model.provider} - ${model.name}`;
        }

        const genMenuItem = root.querySelector(`#gen-model-${model.id}`);
        if (genMenuItem) {
            genMenuItem.textContent = `${model.provider} - ${model.name}`;
        }
    });
}

/**
 * 根据模型能力更新 UI
 */
function updateUIForModel(root, modelId) {
    const model = ModelManager.getModel(modelId);
    if (!model) return;

    const caps = model.capabilities || {};
    const defaults = model.defaultParams || {};
    const limits = model.paramLimits || {};

    // 自动尺寸
    if (root.querySelector("#btn-size-2k")) {
        const container = root.querySelector("#btn-size-2k").parentElement.parentElement;
        container.style.display = caps.auto_size ? "flex" : "none";
    }

    // 数量
    const quantityRow = root.querySelector("#quantity-row");
    if (quantityRow) {
        quantityRow.style.display = caps.multi_image ? "flex" : "none";
        // 动态设置滑块最大值
        if (caps.multi_image) {
            const quantitySlider = root.querySelector("#quantity-slider");
            const maxValue = caps.maxMultiImage || 6;
            if (quantitySlider) {
                quantitySlider.max = maxValue;
                // 如果当前值超过新的最大值，调整当前值
                if (Number(quantitySlider.value) > maxValue) {
                    quantitySlider.value = maxValue;
                    const quantityLabel = root.querySelector("#quantity-value");
                    if (quantityLabel) quantityLabel.textContent = maxValue;
                }
            }
        }
    }

    // 提示词优化
    const optimizePromptRow = root.querySelector("#optimize-prompt")?.closest('.param-row');
    if (optimizePromptRow) {
        optimizePromptRow.style.display = caps.optimize_prompt ? "flex" : "none";
    }

    const qualitySelectRow = root.querySelector("#quality-select-row");
    const qualitySelect = root.querySelector("#quality-select");
    if (qualitySelectRow) {
        qualitySelectRow.style.display = caps.quality_select ? "flex" : "none";
        if (qualitySelect) {
            qualitySelect.value = defaults.quality || "auto";
        }
    }

    // Google 搜索
    const googleSearchRow = root.querySelector("#google-search-row");
    const googleSearchToggleBtnInUpdate = root.querySelector("#btn-google-search-toggle");
    if (googleSearchRow) {
        googleSearchRow.style.display = caps.google_search ? "flex" : "none";
        if (googleSearchToggleBtnInUpdate) {
            const enabled = Boolean(defaults.googleSearch);
            googleSearchToggleBtnInUpdate.classList.toggle("selected", enabled);
            googleSearchToggleBtnInUpdate.textContent = enabled ? t("option_enabled") : t("option_disabled");
        }
    }

    // 魔搭专有控件
    const negativePromptRow = root.querySelector("#negative-prompt-row");
    if (negativePromptRow) {
        negativePromptRow.style.display = caps.negative_prompt ? "flex" : "none";
    }

    const stepsRow = root.querySelector("#steps-row");
    if (stepsRow) {
        stepsRow.style.display = caps.steps ? "flex" : "none";
    }
    // 更新 steps 默认值
    const stepsInput = root.querySelector("#steps-value");
    if (stepsInput && limits.steps && limits.steps.default !== undefined) {
        stepsInput.value = String(limits.steps.default);
    }

    const guidanceRow = root.querySelector("#guidance-row");
    if (guidanceRow) {
        guidanceRow.style.display = caps.guidance ? "flex" : "none";
    }
    // 更新 guidance 默认值
    const guidanceInput = root.querySelector("#guidance-value");
    if (guidanceInput && limits.guidance && limits.guidance.default !== undefined) {
        guidanceInput.value = String(limits.guidance.default);
    }

    const maxSizeRow = root.querySelector("#max-size-row");
    if (maxSizeRow) {
        maxSizeRow.style.display = caps.max_size_input ? "flex" : "none";
    }
    // 更新 maxSize 默认值
    const maxSizeInput = root.querySelector("#max-size-value");
    if (maxSizeInput && limits.maxSize && limits.maxSize.default !== undefined) {
        maxSizeInput.value = String(limits.maxSize.default);
    }

    // 参考图区域
    const refImagesSection = root.querySelector("#ref-images")?.closest('.section');
    if (refImagesSection) {
        refImagesSection.style.display = caps.ref_images ? "block" : "none";
    }

    // KIE 分辨率选择
    const resolutionRow = root.querySelector("#resolution-row");
    if (resolutionRow) {
        // Nano/Seedream4.0 (resolution) 或 Seedream4.5 (quality) 或 GPT 1.5 (quality_ui)
        const show = caps.resolution || caps.quality || caps.quality_ui;
        resolutionRow.style.display = show ? "flex" : "none";

        if (show) {
            const label = resolutionRow.querySelector("sp-label");
            const btn1K = resolutionRow.querySelector("#btn-res-1k");
            const btn2K = resolutionRow.querySelector("#btn-res-2k");
            const btn4K = resolutionRow.querySelector("#btn-res-4k");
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
                const defaultBtn = resolutionRow.querySelector(`#btn-res-${defaultResolution.toLowerCase()}`);
                if (defaultBtn && defaultBtn.style.display !== "none") {
                    defaultBtn.classList.add("selected");
                } else {
                    btn2K.classList.add("selected");
                }
            }
        }
    }

    // Grsai 专有控件
    const grsaiModelRow = root.querySelector("#grsai-model-row");
    const grsaiResolutionRow = root.querySelector("#grsai-resolution-row");
    if (grsaiModelRow) {
        grsaiModelRow.style.display = caps.grsai_model_selector ? "flex" : "none";
    }
    if (grsaiResolutionRow) {
        // 初始根据默认 model 更新分辨率按钮
        if (caps.grsai_resolution) {
            const grsaiModelSelector = root.querySelector("#grsai-model-selector");
            let currentGrsaiModel = 'nano-banana-pro';

            if (caps.grsai_model_selector) {
                currentGrsaiModel = grsaiModelSelector?.value || defaults.grsaiModel || 'nano-banana-pro';
            } else {
                currentGrsaiModel = defaults.grsaiModel || 'nano-banana-pro';
                if (grsaiModelSelector) grsaiModelSelector.value = currentGrsaiModel;
            }

            updateGrsaiResolutionUI(root, currentGrsaiModel);
        } else {
            grsaiResolutionRow.style.display = "none";
        }
    }

    // Grsai GPT 版本选择器
    const grsaiGptVersionRow = root.querySelector("#grsai-gpt-version-row");
    if (grsaiGptVersionRow) {
        grsaiGptVersionRow.style.display = caps.grsai_gpt_version ? "flex" : "none";
    }
}

/**
 * Grsai Model 变体配置（与模型定义保持同步）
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
 * 根据选择的 Grsai model 更新分辨率按钮的可见性和选中状态
 * @param {HTMLElement} root - DOM 根节点
 * @param {string} modelName - Grsai model 名称
 * @param {string} prefix - 元素 ID 前缀（Edit Tab 为空，Generate Tab 为 "gen-"）
 */
function updateGrsaiResolutionUI(root, modelName, prefix = '') {
    const variant = GRSAI_MODEL_VARIANTS[modelName];
    const resolutionRow = root.querySelector(`#${prefix}grsai-resolution-row`);
    const btn1K = root.querySelector(`#${prefix}btn-grsai-res-1k`);
    const btn2K = root.querySelector(`#${prefix}btn-grsai-res-2k`);
    const btn4K = root.querySelector(`#${prefix}btn-grsai-res-4k`);

    if (!resolutionRow) return;

    // 如果模型不支持分辨率选择，隐藏整行
    if (!variant || !variant.resolutions) {
        resolutionRow.style.display = 'none';
        console.log(`[Grsai] Model ${modelName} does not support resolution, hiding row`);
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
    const defaultBtn = root.querySelector(`#${prefix}btn-grsai-res-${defaultRes.toLowerCase()}`);
    if (defaultBtn) {
        defaultBtn.classList.add('selected');
    }

    console.log(`[Grsai] Model ${modelName}: supported=${supported.join(',')}, default=${defaultRes}`);
}

/**
 * 获取当前 Edit Tab 模型 ID
 */
function getCurrentModelId() {
    return currentModelId;
}

/**
 * 初始化可拖拽调整大小的文本框
 * @param {HTMLElement} root - DOM 根节点
 */
function setupResizableTextareas(root) {
    const resizeHandlers = root.querySelectorAll(".resize-handler[data-target]");

    resizeHandlers.forEach(handler => {
        const targetId = handler.dataset.target;
        const textarea = root.querySelector(`#${targetId}`);

        if (!textarea) {
            console.error(`[Resizable Textarea] Cannot find textarea with id: ${targetId}`);
            return;
        }

        const MIN_HEIGHT = 50; // 最小高度 50px
        let isResizing = false;
        let startY = 0;
        let startHeight = 0;

        // 开始拖拽
        handler.addEventListener("mousedown", (e) => {
            isResizing = true;
            startY = e.clientY;
            startHeight = textarea.offsetHeight;
            handler.classList.add("resizing");
            e.preventDefault(); // 阻止默认行为，避免文本选择
        });

        // 拖拽中 - 使用 document 监听以支持拖出范围
        document.addEventListener("mousemove", (e) => {
            if (!isResizing) return;

            const deltaY = e.clientY - startY;
            const newHeight = startHeight + deltaY;

            // 限制最小高度
            if (newHeight >= MIN_HEIGHT) {
                textarea.style.height = newHeight + "px";
            }
        });

        // 结束拖拽
        document.addEventListener("mouseup", () => {
            if (isResizing) {
                isResizing = false;
                handler.classList.remove("resizing");
            }
        });

        console.log(`[Resizable Textarea] Initialized for: ${targetId}`);
    });
}

module.exports = {
    initPanel,
    switchTab,
    refreshModelDropdown,
    updateModelDisplay,
    updateUIForModel,
    updateGrsaiResolutionUI,
    getCurrentModelId
};
