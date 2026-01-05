// modules/panel.js
const app = require("photoshop").app;
const fs = require("uxp").storage.localFileSystem;
// Change 1: Import ModelManager instead of specific API
const { ModelManager } = require("./model_manager.js");
const { saveApiKey, getApiKey, getRatioPresets, saveRatioPresets, isAdjustRatioEnabled, setAdjustRatioEnabled, getSavedLanguage, setSavedLanguage, getLayerColor, setLayerColor } = require("./storage.js");
const { getSelectionBounds, getSelectionBase64, setSelection, selectAll } = require("./photoshop/selection.js");
const { placeImageToSelection, replaceLayerContent, layerExists } = require("./photoshop/layer.js");
const { adaptSizeForApi } = require("./utils.js");
const { setLanguage, applyTranslations, t } = require("./localization.js");

// Change 2: Track currently selected model ID
let currentModelId = "seedream-4.5"; // Default for Edit Tab
let refImages = []; // { id: string, file: File, url: string(base64) }

// Generate Tab state
let genModelId = "seedream-4.0"; // Default for Generate Tab
let genRefImages = []; // 生成 Tab 的参考图

function initPanel(node) {
    const rootNode = node || document;

    // 1. Tab 切换逻辑 (div-based tabs)
    const tabs = rootNode.querySelectorAll("#main-tabs .sp-tab");
    tabs.forEach(tab => {
        tab.addEventListener("click", () => {
            const tabName = tab.dataset.tab;
            switchTab(rootNode, tabName);
            // Update selected state
            tabs.forEach(t => t.classList.remove("selected"));
            tab.classList.add("selected");
        });
    });

    // 2. 设置按钮逻辑 (无弹窗，切换 div)
    const btnSettings = rootNode.querySelector("#btn-open-settings");
    if (btnSettings) {
        btnSettings.addEventListener("click", () => openSettings(rootNode));
    }

    // 3. Settings Logic (Real-time save & Close)
    const btnCloseSettings = rootNode.querySelector("#btn-close-settings");
    if (btnCloseSettings) btnCloseSettings.addEventListener("click", () => closeSettings(rootNode));

    // Real-time saving
    const apiKeyField = rootNode.querySelector("#api-key-ppio");
    if (apiKeyField) apiKeyField.addEventListener("change", (e) => saveApiKey("ppio", e.target.value));

    // ModelScope API Key saving
    const modelscopeKeyField = rootNode.querySelector("#api-key-modelscope");
    if (modelscopeKeyField) modelscopeKeyField.addEventListener("change", (e) => saveApiKey("modelscope", e.target.value));

    const langSelector = rootNode.querySelector("#language-selector");
    if (langSelector) {
        langSelector.addEventListener("change", (e) => {
            setSavedLanguage(e.target.value);
            setLanguage(e.target.value);
            applyTranslations(rootNode);
        });
    }



    const adjustRatioCheckbox = rootNode.querySelector("#adjust-ratio");
    if (adjustRatioCheckbox) {
        adjustRatioCheckbox.addEventListener("change", (e) => {
            setAdjustRatioEnabled(e.target.checked);
        });
    }

    // Layer Color Swatches
    const colorSwatches = rootNode.querySelectorAll("#layer-color-swatches .color-swatch");
    if (colorSwatches.length > 0) {
        // Load saved color and mark selected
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

    // 4. 编辑 Tab 事件绑定
    rootNode.querySelector("#btn-add-ref").addEventListener("click", addRefImage);

    // 生成按钮
    rootNode.querySelector("#btn-generate").addEventListener("click", () => generate(rootNode));

    // 高级参数折叠逻辑
    const toggleAdvanced = rootNode.querySelector("#btn-toggle-advanced");
    if (toggleAdvanced) {
        toggleAdvanced.addEventListener("click", () => {
            const section = rootNode.querySelector("#advanced-section");
            section.classList.toggle("open");

            // 手动切换箭头字符 (Fix for CSS transform issues)
            const arrow = toggleAdvanced.querySelector(".arrow");
            if (arrow) {
                const isOpen = section.classList.contains("open");
                arrow.textContent = isOpen ? "▼" : "◀";
            }
        });
    }

    // Quality Buttons Logic
    const btn2K = rootNode.querySelector("#btn-size-2k");
    const btn4K = rootNode.querySelector("#btn-size-4k");

    function toggleQuality(btn) {
        if (btn.classList.contains("selected")) {
            btn.classList.remove("selected");
        } else {
            // Deselect others
            btn2K.classList.remove("selected");
            btn4K.classList.remove("selected");
            // Select this one
            btn.classList.add("selected");
        }
    }

    if (btn2K && btn4K) {
        btn2K.addEventListener("click", () => toggleQuality(btn2K));
        btn4K.addEventListener("click", () => toggleQuality(btn4K));
    }

    // Quantity Slider Logic
    const quantitySlider = rootNode.querySelector("#quantity-slider");
    const quantityLabel = rootNode.querySelector("#quantity-value");
    if (quantitySlider && quantityLabel) {
        // sp-slider uses 'input' event, value is accessed directly
        quantitySlider.addEventListener("input", () => {
            quantityLabel.textContent = quantitySlider.value;
        });
    }

    // Change 3: Model Selection Logic (Dynamic Menu)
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
    loadSettings(rootNode);
    refreshPresetDropdown(rootNode);

    // 加载语言并应用翻译
    const savedLang = getSavedLanguage();
    setLanguage(savedLang);
    applyTranslations(rootNode);

    // 应用模型名称显示设置
    updateModelDisplay(rootNode);

    // Initial UI update based on default model
    updateUIForModel(rootNode, currentModelId);

    // ================= 生成 Tab 事件绑定 =================
    initGenerateTab(rootNode);
}

function refreshModelDropdown(root) {
    const picker = root.querySelector("#model-selector");
    if (!picker) return;

    // Remove existing options
    picker.innerHTML = '<sp-menu slot="options"></sp-menu>';
    const menu = picker.querySelector("sp-menu");

    const models = ModelManager.getAllModels();

    models.forEach(model => {
        const item = document.createElement("sp-menu-item");
        item.value = model.id;
        item.id = `model-${model.id}`; // For updateModelDisplay to find it later
        item.textContent = `${model.provider} - ${model.name}`;

        if (model.id === currentModelId) {
            item.selected = true;
            picker.value = model.id; // Also set picker value
        }

        menu.appendChild(item);
    });
}

// ---------------- Tab Switching Logic ----------------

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

// ---------------- Model Display Logic ----------------
// Change 4: Use ModelManager for model list
// Remove static MODELS array

function updateModelDisplay(root) {
    const models = ModelManager.getAllModels();

    models.forEach(model => {
        const menuItem = root.querySelector(`#model-${model.id}`);
        if (menuItem) {
            menuItem.textContent = `${model.provider} - ${model.name}`;
        }

        // Also update generation tab items if they exist
        const genMenuItem = root.querySelector(`#gen-model-${model.id}`);
        if (genMenuItem) {
            genMenuItem.textContent = `${model.provider} - ${model.name}`;
        }
    });
}

// Change 5: Dynamic UI update based on Capabilities
function updateUIForModel(root, modelId) {
    const model = ModelManager.getModel(modelId);
    if (!model) return;

    const caps = model.capabilities || {};

    // Auto Size
    const autoSizeRow = root.querySelector("#btn-size-2k")?.closest('.param-row'); // Heuristic selector
    // Or select by parent of known elements if needed, or control display directly.
    // Assuming UI elements exist, we just show/hide/disable them.

    if (root.querySelector("#btn-size-2k")) {
        const container = root.querySelector("#btn-size-2k").parentElement.parentElement; // param-row
        container.style.display = caps.auto_size ? "flex" : "none";
    }

    // Multi Image (Quantity) - 使用新的ID选择器
    const quantityRow = root.querySelector("#quantity-row");
    if (quantityRow) {
        quantityRow.style.display = caps.multi_image ? "flex" : "none";
    }

    // Feather
    const featherRow = root.querySelector("#feather-value")?.closest('.param-row');
    if (featherRow) {
        // If feather not supported, maybe hide or disable? 
        // Seedream 4.5 config says feather: false, but client side we handle it in placeImageToSelection?
        // If we want to hide it:
        // featherRow.style.display = caps.feather ? "flex" : "none";
        // For now keeping it visible as client-side fallback is usually available.
    }

    // Optimize Prompt
    const optimizePromptRow = root.querySelector("#optimize-prompt")?.closest('.param-row');
    if (optimizePromptRow) {
        // 如果模型不支持提示词优化，则隐藏该选项
        optimizePromptRow.style.display = caps.optimize_prompt ? "flex" : "none";
    }

    // ===== 魔搭专有控件 =====
    // 负面提示词
    const negativePromptRow = root.querySelector("#negative-prompt-row");
    if (negativePromptRow) {
        negativePromptRow.style.display = caps.negative_prompt ? "flex" : "none";
    }

    // 采样步数
    const stepsRow = root.querySelector("#steps-row");
    if (stepsRow) {
        stepsRow.style.display = caps.steps ? "flex" : "none";
    }

    // 引导系数
    const guidanceRow = root.querySelector("#guidance-row");
    if (guidanceRow) {
        guidanceRow.style.display = caps.guidance ? "flex" : "none";
    }

    // 尺寸最大值
    const maxSizeRow = root.querySelector("#max-size-row");
    if (maxSizeRow) {
        maxSizeRow.style.display = caps.max_size_input ? "flex" : "none";
    }

    // 参考图区域（魔搭暂不支持）
    const refImagesSection = root.querySelector("#ref-images")?.closest('.section');
    if (refImagesSection) {
        refImagesSection.style.display = caps.ref_images ? "block" : "none";
    }
}


// ---------------- View Switching Logic ----------------

async function openSettings(root) {
    const tabHeader = root.querySelector(".tab-header");
    const tabContents = root.querySelectorAll(".tab-content");
    const viewSettings = root.querySelector("#view-settings");

    // 加载配置
    // Load API keys for all providers
    const ppioKey = await getApiKey("ppio");
    const ppioField = root.querySelector("#api-key-ppio");
    if (ppioField) ppioField.value = ppioKey || "";

    const modelscopeKey = await getApiKey("modelscope");
    const modelscopeField = root.querySelector("#api-key-modelscope");
    if (modelscopeField) modelscopeField.value = modelscopeKey || "";

    renderRatioPresetsInSettings(root);

    // 加载当前语言到选择器
    const langSelector = root.querySelector("#language-selector");
    if (langSelector) {
        langSelector.value = getSavedLanguage();
    }

    // 加载供应商前缀设置
    const prefixCheckbox = root.querySelector("#show-provider-prefix");
    if (prefixCheckbox) {
        prefixCheckbox.checked = isShowProviderPrefix();
    }

    // 加载调整选区比例设置
    const adjustRatioCheckbox = root.querySelector("#adjust-ratio");
    if (adjustRatioCheckbox) {
        adjustRatioCheckbox.checked = isAdjustRatioEnabled();
    }

    // 切换：隐藏 Tab 区域，显示设置视图
    if (tabHeader) tabHeader.style.display = "none";
    tabContents.forEach(tc => tc.classList.add("hidden"));
    if (viewSettings) viewSettings.style.display = "flex";

    // 应用翻译到设置视图
    applyTranslations(root);
}



function closeSettings(root) {
    const tabHeader = root.querySelector(".tab-header");
    const viewSettings = root.querySelector("#view-settings");

    // 切换：隐藏设置视图，显示 Tab 区域
    if (viewSettings) viewSettings.style.display = "none";
    if (tabHeader) tabHeader.style.display = "flex";

    // 恢复当前选中的 Tab 内容
    const selectedTab = root.querySelector("#main-tabs .sp-tab.selected");
    if (selectedTab && selectedTab.dataset.tab) {
        switchTab(root, selectedTab.dataset.tab);
    } else {
        switchTab(root, "edit");
    }
}

// ---------------- Presets Logic ----------------

function refreshPresetDropdown(root) {
    const dropdown = root.querySelector("#ratio-preset-dropdown");
    if (!dropdown) return;

    dropdown.innerHTML = '<sp-menu slot="options"></sp-menu>';
    const menu = dropdown.querySelector("sp-menu");

    const presets = getRatioPresets();
    presets.forEach(p => {
        const item = document.createElement("sp-menu-item");
        item.value = p;
        item.textContent = p;
        menu.appendChild(item);
    });
}

function applyPreset(root, ratioStr) {
    if (!ratioStr || !ratioStr.includes(":")) return;
    const parts = ratioStr.split(":");
    const rw = Number(parts[0]);
    const rh = Number(parts[1]);

    let w = Number(root.querySelector("#width").value) || 2048;
    // 简单逻辑：以当前宽度为基准来算高度
    if (w < 512) w = 1024; // 防御性默认值

    let h = (w / rw) * rh;

    root.querySelector("#width").value = Math.round(w);
    root.querySelector("#height").value = Math.round(h);
}

function renderRatioPresetsInSettings(root) {
    const list = root.querySelector("#ratio-list");
    if (!list) return;
    list.innerHTML = "";

    const presets = getRatioPresets();
    presets.forEach(r => {
        const chip = document.createElement("div");
        chip.className = "ratio-chip";
        chip.innerHTML = `<span>${r}</span> <span class="delete-ratio">×</span>`;

        chip.querySelector(".delete-ratio").addEventListener("click", () => {
            const newPresets = getRatioPresets().filter(p => p !== r);
            saveRatioPresets(newPresets);
            renderRatioPresetsInSettings(root);
        });
        list.appendChild(chip);
    });
}

function setupRatioLogic(root) {
    const btnAdd = root.querySelector("#btn-add-ratio");
    const inputRatio = root.querySelector("#new-ratio");
    const btnReset = root.querySelector("#btn-reset-ratios");
    const checkLock = root.querySelector("#ratio-lock");

    if (btnAdd) {
        btnAdd.onclick = () => {
            const val = inputRatio.value.trim();
            if (!val) return;
            const p = getRatioPresets();
            if (!p.includes(val)) {
                p.push(val);
                saveRatioPresets(p);
                inputRatio.value = "";
                renderRatioPresetsInSettings(root);
            }
        };
    }

    if (btnReset) {
        btnReset.onclick = () => {
            const { getDefaultPresets } = require("./storage.js");
            saveRatioPresets(getDefaultPresets());
            renderRatioPresetsInSettings(root);
        };
    }
}

// ---------------- Reference Images ----------------

async function addRefImage() {
    // 获取当前模型的参考图上限
    const model = ModelManager.getModel(currentModelId);
    const maxRefImages = model?.capabilities?.maxRefImages || 8;

    if (refImages.length >= maxRefImages) {
        await app.showAlert(`最多只能上传 ${maxRefImages} 张参考图`);
        return;
    }

    // 计算还能上传多少张
    const remainingSlots = maxRefImages - refImages.length;

    // 使用多选模式 - UXP 文件选择器不支持在选择器层面限制数量
    // allowMultiple: true 允许多选
    const files = await fs.getFileForOpening({ allowMultiple: true });
    if (!files) return;

    // 确保是数组（单选时可能返回单个文件）
    const fileArray = Array.isArray(files) ? files : [files];

    // 如果用户选择的文件超过剩余槽位，截断只取前几张
    const filesToProcess = fileArray.slice(0, remainingSlots);

    // 如果有被截断，提示用户
    if (fileArray.length > remainingSlots) {
        console.log(`[RefImage] 用户选择了 ${fileArray.length} 张，但只能再上传 ${remainingSlots} 张，已截断`);
    }

    // 处理每个文件
    for (const file of filesToProcess) {
        try {
            const data = await file.read({ format: require("uxp").storage.formats.binary });
            const rawData = data.binary_data || data;
            const base64 = arrayBufferToBase64(rawData);

            // Detect MIME type from file extension
            const ext = file.name.split('.').pop().toLowerCase();
            const mimeTypes = {
                'png': 'image/png',
                'jpg': 'image/jpeg',
                'jpeg': 'image/jpeg',
                'webp': 'image/webp',
                'bmp': 'image/bmp',
                'tiff': 'image/tiff',
                'tif': 'image/tiff',
                'gif': 'image/gif'
            };
            const mimeType = mimeTypes[ext] || 'image/png';
            const prefix = `data:${mimeType};base64,` + base64;

            refImages.push({
                id: Date.now().toString() + Math.random().toString(36).substr(2, 9),
                base64: prefix
            });
        } catch (e) {
            console.error(`[RefImage] 读取文件失败: ${file.name}`, e);
        }
    }

    renderRefImages();
}

function removeRefImage(id) {
    refImages = refImages.filter(img => img.id !== id);
    renderRefImages();
}

// 拖拽状态变量
let dragState = {
    isDragging: false,
    draggedIndex: -1,
    draggedElement: null,
    targetIndex: -1  // 记录目标位置，松手时才交换
};

function renderRefImages() {
    // 这里因为是全重写，重新获取容器引用
    const container = document.querySelector("#ref-images");
    if (!container) return; // 防御

    const btn = container.querySelector("#btn-add-ref");
    container.querySelectorAll(".ref-image-item").forEach(el => el.remove());

    refImages.forEach((img, index) => {
        const div = document.createElement("div");
        div.className = "ref-image-item";
        div.dataset.index = index;
        div.innerHTML = `
            <img src="${img.base64}" />
            <div class="remove-btn">✕</div>
        `;
        div.querySelector(".remove-btn").addEventListener("click", (e) => {
            e.stopPropagation();
            removeRefImage(img.id);
        });

        // 使用 pointer events 实现拖拽
        div.addEventListener("pointerdown", (e) => {
            // 忽略删除按钮的点击
            if (e.target.classList.contains("remove-btn")) return;

            dragState.isDragging = true;
            dragState.draggedIndex = index;
            dragState.draggedElement = div;
            dragState.targetIndex = -1;
            div.classList.add("dragging");
            div.setPointerCapture(e.pointerId);
        });

        div.addEventListener("pointerup", (e) => {
            if (dragState.isDragging && dragState.draggedElement === div) {
                div.classList.remove("dragging");
                div.releasePointerCapture(e.pointerId);

                // 清除所有 drag-over 状态
                container.querySelectorAll(".drag-over").forEach(el => el.classList.remove("drag-over"));

                // 松手时执行交换
                if (dragState.targetIndex !== -1 && dragState.targetIndex !== dragState.draggedIndex) {
                    const [moved] = refImages.splice(dragState.draggedIndex, 1);
                    refImages.splice(dragState.targetIndex, 0, moved);

                    // 重置状态并重新渲染
                    dragState.isDragging = false;
                    dragState.draggedElement = null;
                    dragState.draggedIndex = -1;
                    dragState.targetIndex = -1;
                    renderRefImages();
                    return;
                }

                dragState.isDragging = false;
                dragState.draggedElement = null;
                dragState.draggedIndex = -1;
                dragState.targetIndex = -1;
            }
        });

        div.addEventListener("pointermove", (e) => {
            if (!dragState.isDragging) return;

            // 找到鼠标下方的目标元素，只高亮不交换
            const items = container.querySelectorAll(".ref-image-item");
            items.forEach(item => {
                if (item === dragState.draggedElement) return;

                const rect = item.getBoundingClientRect();
                const isOver = e.clientX >= rect.left && e.clientX <= rect.right &&
                    e.clientY >= rect.top && e.clientY <= rect.bottom;

                if (isOver) {
                    item.classList.add("drag-over");
                    dragState.targetIndex = parseInt(item.dataset.index);
                } else {
                    item.classList.remove("drag-over");
                }
            });
        });

        container.insertBefore(div, btn);
    });

    // 根据当前模型的上限控制按钮显示/隐藏
    const model = ModelManager.getModel(currentModelId);
    const maxRefImages = model?.capabilities?.maxRefImages || 8;
    if (btn) {
        btn.style.display = refImages.length >= maxRefImages ? "none" : "flex";
    }
}

// ---------------- Size & Generation ----------------

/**
 * 解析比例字符串为数值比例
 * @param {string} ratioStr 如 "16:9", "1:1"
 * @returns {{ w: number, h: number, ratio: number }} 宽高和比例值
 */
function parseRatio(ratioStr) {
    const parts = ratioStr.split(":");
    if (parts.length !== 2) return null;
    const w = parseFloat(parts[0]);
    const h = parseFloat(parts[1]);
    if (isNaN(w) || isNaN(h) || h === 0) return null;
    return { w, h, ratio: w / h };
}

/**
 * 根据给定尺寸找到最接近的预设比例
 * @param {number} width 宽度
 * @param {number} height 高度
 * @returns {{ ratioStr: string, w: number, h: number, ratio: number } | null}
 */
function findClosestRatio(width, height) {
    const presets = getRatioPresets();
    const currentRatio = width / height;

    let closest = null;
    let minDiff = Infinity;

    presets.forEach(ratioStr => {
        const parsed = parseRatio(ratioStr);
        if (!parsed) return;

        const diff = Math.abs(parsed.ratio - currentRatio);
        if (diff < minDiff) {
            minDiff = diff;
            closest = { ratioStr, ...parsed };
        }
    });

    return closest;
}

/**
 * 根据比例扩展尺寸（以中心点为中心）
 * 扩展原则：取较大的边，另一边按比例计算
 * @param {number} width 原始宽度
 * @param {number} height 原始高度
 * @param {number} targetRatio 目标比例 (w/h)
 * @returns {{ width: number, height: number }}
 */
function expandToRatio(width, height, targetRatio) {
    const currentRatio = width / height;

    if (Math.abs(currentRatio - targetRatio) < 0.001) {
        // 已经是目标比例
        return { width, height };
    }

    if (currentRatio > targetRatio) {
        // 当前比例更宽，需要增加高度
        const newHeight = width / targetRatio;
        return { width, height: Math.round(newHeight) };
    } else {
        // 当前比例更高，需要增加宽度
        const newWidth = height * targetRatio;
        return { width: Math.round(newWidth), height };
    }
}

function calculateAutoSizeDimensions(width, height, mode) {
    const currentPixels = width * height;
    let targetPixels;
    let scale;

    if (mode === '4K') {
        // Target: 16,777,216 pixels (~4096x4096). Always scale to this target.
        // Use floor to ensure strictly not exceeding API max limit.
        targetPixels = 16777216;

        scale = Math.sqrt(targetPixels / currentPixels);
        console.log(`[AutoSize] 4K Mode: Scaling from ${width}x${height} (${currentPixels}px) to target ~${targetPixels}px`);
        return {
            width: Math.floor(width * scale),
            height: Math.floor(height * scale)
        };
    } else if (mode === '2K') {
        // Target: Min 4,194,304. Logic: User wants "restricted to approx 4M... don't be smaller".
        // Interpreted as: Always scale to ~4MP using Ceil.
        targetPixels = 4194304;

        scale = Math.sqrt(targetPixels / currentPixels);
        console.log(`[Quality] 2K Mode: Scaling from ${width}x${height} (${currentPixels}px) to target ~${targetPixels}px`);
        return {
            width: Math.ceil(width * scale),
            height: Math.ceil(height * scale)
        };
    }

    return { width, height };
}

// Change 7: Refactor generate() to use Model Definition
async function generate(root) {
    console.log("Generate called");
    const btn = root.querySelector("#btn-generate");
    if (!btn) {
        console.error("Generate button not found in DOM");
        return;
    }

    // Get Current Model
    const model = ModelManager.getModel(currentModelId);
    if (!model) {
        await app.showAlert("Selected model not found");
        return;
    }

    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = t("btn_generating");

    try {
        console.log(`[Generate] Started with model: ${model.id} (${model.provider})`);
        const prompt = root.querySelector("#prompt").value;
        if (!prompt.trim()) {
            throw new Error(t("error_no_prompt"));
        }

        // 1. Get selection bounds directly
        let bounds = await getSelectionBounds();
        let isAutoSelectAll = false; // 追踪是否自动全选

        // 如果没有选区，自动选择整个文档
        if (!bounds) {
            console.log("[Generate] No selection found, selecting entire document...");
            await selectAll();
            bounds = await getSelectionBounds();
            isAutoSelectAll = true; // 标记为自动全选

            // 如果仍然没有选区（可能没有打开文档），报错
            if (!bounds) {
                throw new Error(t("error_no_selection"));
            }
        }

        let width = Math.round(bounds.width);
        let height = Math.round(bounds.height);

        // 首先确保是8的倍数，这样后续所有操作都基于干净的起点
        width = Math.round(width / 8) * 8;
        height = Math.round(height / 8) * 8;

        // 2. Adjust Ratio Logic
        const adjustRatioEnabled = isAdjustRatioEnabled();

        if (adjustRatioEnabled) {
            const closest = findClosestRatio(width, height);
            if (closest) {
                console.log(`Auto Adjust Ratio to ${closest.ratioStr}`);
                const expanded = expandToRatio(width, height, closest.ratio);

                const centerX = bounds.left + bounds.width / 2;
                const centerY = bounds.top + bounds.height / 2;

                const newLeft = Math.round(centerX - expanded.width / 2);
                const newTop = Math.round(centerY - expanded.height / 2);
                const newRight = newLeft + expanded.width;
                const newBottom = newTop + expanded.height;

                try {
                    await setSelection(newTop, newLeft, newBottom, newRight);
                    // Update bounds after selection change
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
        const optimizePrompt = root.querySelector("#optimize-prompt").value;

        // Change 8: Dynamic API Key Retrieval - 优先使用providerId
        const providerKey = model.providerId || model.provider;
        const apiKey = await getApiKey(providerKey);
        if (!apiKey) {
            throw new Error(t("error_no_api_key") + ` (${model.provider})`);
        }

        // AutoSize Scaling - Check Capabilities first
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

        // Utils adapt logic
        const adapted = adaptSizeForApi(width, height);

        // Prepare images list
        const apiImages = refImages.map(img => img.base64);

        if (selectionImage) {
            apiImages.unshift(selectionImage);
        }

        // Quantity (multi-image generation) - Check Capabilities
        let quantity = 1;
        let quantityPrefix = "";

        if (model.capabilities.multi_image) {
            quantity = Number(root.querySelector("#quantity-slider")?.value || 1);
            if (quantity > 1) {
                quantityPrefix = t("prompt_generate_x_images").replace("{0}", quantity);
            }
        }

        // Change 9: Use Model Adapter to Construct Payload
        // Read ModelScope specific parameters if model supports them
        let negativePrompt = "";
        let steps = 30;
        let guidance = 3.5;
        let maxSize = 2048;

        if (model.capabilities.negative_prompt) {
            negativePrompt = root.querySelector("#negative-prompt")?.value || "";
        }
        if (model.capabilities.steps) {
            steps = Number(root.querySelector("#steps-value")?.value || 30);
        }
        if (model.capabilities.guidance) {
            guidance = Number(root.querySelector("#guidance-value")?.value || 3.5);
        }
        if (model.capabilities.max_size_input) {
            maxSize = Number(root.querySelector("#max-size-value")?.value || 2048);
        }

        const payload = model.createPayload({
            prompt,
            width: adapted.width,
            height: adapted.height,
            images: apiImages,
            watermark,
            optimizePrompt,
            quantity,
            quantityPrefix,
            // ModelScope specific
            negativePrompt,
            steps,
            guidance,
            maxSize
        });

        // Change 10: Use Model Adapter to Execute Request
        const resultUrls = await model.generate(payload, apiKey);

        if (!resultUrls || resultUrls.length === 0) {
            throw new Error(t("error_no_images"));
        }

        // Auto place (First one)
        let firstLayerId = null;
        if (resultUrls.length > 0) {
            btn.textContent = t("btn_placing");
            // 如果是自动全选整个文档，则不应用羽化
            const feather = isAutoSelectAll ? 0 : Number(root.querySelector("#feather-value")?.value || 0);
            firstLayerId = await placeImageToSelection(resultUrls[0], bounds, prompt, feather);
        }

        renderResults(root, resultUrls, bounds, prompt, firstLayerId);

    } catch (e) {
        console.error("Generate error:", e);
        await app.showAlert(t("error_generate_failed") + `: ${e.message}`);
    } finally {
        btn.disabled = false;
        btn.textContent = originalText;
    }
}

function renderResults(root, urls, savedBounds, savedPrompt, initialLayerId, options = {}) {
    const sectionId = options.resultSectionId || "#results-section";
    const galleryId = options.resultGalleryId || "#result-gallery";
    const featherElementId = options.featherElementId || "#feather-value";

    const section = root.querySelector(sectionId);
    const container = root.querySelector("#result-gallery");
    section.style.display = "flex";
    container.innerHTML = "";

    // Track the current layer ID and which url is currently displayed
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

        // Store snapshot of bounds and prompt at generation time
        const snapshotBounds = savedBounds ? { ...savedBounds } : null;
        const snapshotPrompt = savedPrompt || "";

        thumb.addEventListener("click", async () => {
            // 检查图层是否存在
            const layerStillExists = layerExists(currentLayerId);

            // 如果图层存在且是同一张图片，不做操作
            if (layerStillExists && url === currentUrl) {
                console.log("[renderResults] Same image already displayed and layer exists, ignoring");
                return;
            }

            container.querySelectorAll("img").forEach(i => i.style.borderColor = "transparent");
            thumb.style.borderColor = "#2680eb";

            try {
                const feather = Number(root.querySelector("#feather-value")?.value || 0);

                // 如果图层存在，替换内容；如果不存在，创建新图层
                if (layerStillExists && currentLayerId) {
                    currentLayerId = await replaceLayerContent(currentLayerId, url, snapshotBounds, snapshotPrompt, feather);
                } else {
                    // 图层不存在或没有 ID，创建新图层
                    currentLayerId = await placeImageToSelection(url, snapshotBounds, snapshotPrompt, feather);
                }
                currentUrl = url;
            } catch (e) {
                await app.showAlert("上图失败: " + e.message);
            }
        });
        container.appendChild(thumb);
    });
}

function loadSettings(root) {
    setupRatioLogic(root);
}

function arrayBufferToBase64(buffer) {
    let binary = '';
    const bytes = new Uint8Array(buffer);
    const len = bytes.byteLength;
    for (let i = 0; i < len; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

// ================= Generate Tab Functions =================

function initGenerateTab(root) {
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
        genBtnAddRef.addEventListener("click", () => addGenRefImage(root));
    }

    // 生成按钮
    const genBtnGenerate = root.querySelector("#gen-btn-generate");
    if (genBtnGenerate) {
        genBtnGenerate.addEventListener("click", () => generateFromTab(root));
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
}

function refreshGenModelDropdown(root) {
    const picker = root.querySelector("#gen-model-selector");
    if (!picker) return;

    picker.innerHTML = '<sp-menu slot="options"></sp-menu>';
    const menu = picker.querySelector("sp-menu");

    const models = ModelManager.getAllModels();

    models.forEach(model => {
        const item = document.createElement("sp-menu-item");
        item.value = model.id;
        item.id = `gen-model-${model.id}`;
        item.textContent = `${model.provider} - ${model.name}`;

        if (model.id === genModelId) {
            item.selected = true;
            picker.value = model.id;
        }

        menu.appendChild(item);
    });
}

function updateGenUIForModel(root, modelId) {
    const model = ModelManager.getModel(modelId);
    if (!model) return;

    const caps = model.capabilities || {};

    // 自动尺寸
    const autoSizeContainer = root.querySelector("#gen-btn-size-2k")?.parentElement?.parentElement;
    if (autoSizeContainer) {
        autoSizeContainer.style.display = caps.auto_size ? "flex" : "none";
    }

    // 数量 - 使用新的ID选择器
    const quantityRow = root.querySelector("#gen-quantity-row");
    if (quantityRow) {
        quantityRow.style.display = caps.multi_image ? "flex" : "none";
    }

    // 提示词优化
    const optimizePromptRow = root.querySelector("#gen-optimize-prompt")?.closest('.param-row');
    if (optimizePromptRow) {
        optimizePromptRow.style.display = caps.optimize_prompt ? "flex" : "none";
    }

    // 参考图区域（根据模型能力显示/隐藏）
    const refSection = root.querySelector("#gen-ref-section");
    if (refSection) {
        refSection.style.display = caps.ref_images !== false ? "block" : "none";
    }

    // ===== 魔搭专有控件 =====
    // 负面提示词
    const negativePromptRow = root.querySelector("#gen-negative-prompt-row");
    if (negativePromptRow) {
        negativePromptRow.style.display = caps.negative_prompt ? "flex" : "none";
    }

    // 采样步数
    const stepsRow = root.querySelector("#gen-steps-row");
    if (stepsRow) {
        stepsRow.style.display = caps.steps ? "flex" : "none";
    }

    // 引导系数
    const guidanceRow = root.querySelector("#gen-guidance-row");
    if (guidanceRow) {
        guidanceRow.style.display = caps.guidance ? "flex" : "none";
    }

    // 尺寸最大值
    const maxSizeRow = root.querySelector("#gen-max-size-row");
    if (maxSizeRow) {
        maxSizeRow.style.display = caps.max_size_input ? "flex" : "none";
    }
}

// 生成 Tab 的参考图管理
async function addGenRefImage(root) {
    const model = ModelManager.getModel(genModelId);
    const maxRefImages = model?.capabilities?.maxRefImages || 8;

    if (genRefImages.length >= maxRefImages) {
        await app.showAlert(`最多只能上传 ${maxRefImages} 张参考图`);
        return;
    }

    const remainingSlots = maxRefImages - genRefImages.length;
    const files = await fs.getFileForOpening({ allowMultiple: true });
    if (!files) return;

    const fileArray = Array.isArray(files) ? files : [files];
    const filesToProcess = fileArray.slice(0, remainingSlots);

    for (const file of filesToProcess) {
        try {
            const data = await file.read({ format: require("uxp").storage.formats.binary });
            const rawData = data.binary_data || data;
            const base64 = arrayBufferToBase64(rawData);

            const ext = file.name.split('.').pop().toLowerCase();
            const mimeTypes = {
                'png': 'image/png', 'jpg': 'image/jpeg', 'jpeg': 'image/jpeg',
                'webp': 'image/webp', 'bmp': 'image/bmp', 'gif': 'image/gif'
            };
            const mimeType = mimeTypes[ext] || 'image/png';
            const prefix = `data:${mimeType};base64,` + base64;

            genRefImages.push({
                id: Date.now().toString() + Math.random().toString(36).substr(2, 9),
                base64: prefix
            });
        } catch (e) {
            console.error(`[GenRefImage] 读取文件失败: ${file.name}`, e);
        }
    }

    renderGenRefImages(root);
}

function removeGenRefImage(root, id) {
    genRefImages = genRefImages.filter(img => img.id !== id);
    renderGenRefImages(root);
}

function renderGenRefImages(root) {
    const container = root.querySelector("#gen-ref-images");
    if (!container) return;

    const btn = container.querySelector("#gen-btn-add-ref");
    container.querySelectorAll(".ref-image-item").forEach(el => el.remove());

    genRefImages.forEach((img, index) => {
        const div = document.createElement("div");
        div.className = "ref-image-item";
        div.dataset.index = index;
        div.innerHTML = `
            <img src="${img.base64}" />
            <div class="remove-btn">✕</div>
        `;
        div.querySelector(".remove-btn").addEventListener("click", (e) => {
            e.stopPropagation();
            removeGenRefImage(root, img.id);
        });
        container.insertBefore(div, btn);
    });

    const model = ModelManager.getModel(genModelId);
    const maxRefImages = model?.capabilities?.maxRefImages || 8;
    if (btn) {
        btn.style.display = genRefImages.length >= maxRefImages ? "none" : "flex";
    }
}

// 生成 Tab 的核心生成函数
async function generateFromTab(root) {
    console.log("[GenTab] Generate called");
    const btn = root.querySelector("#gen-btn-generate");
    if (!btn) return;

    const model = ModelManager.getModel(genModelId);
    if (!model) {
        await app.showAlert("Selected model not found");
        return;
    }

    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = t("btn_generating");

    try {
        console.log(`[GenTab] Started with model: ${model.id} (${model.provider})`);
        const prompt = root.querySelector("#gen-prompt").value;
        if (!prompt.trim()) {
            throw new Error(t("error_no_prompt"));
        }

        // 1. 获取选区尺寸（不上传选区内容）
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

        // 2. 比例调整
        const adjustRatioEnabled = isAdjustRatioEnabled();
        if (adjustRatioEnabled) {
            const closest = findClosestRatio(width, height);
            if (closest) {
                console.log(`[GenTab] Auto Adjust Ratio to ${closest.ratioStr}`);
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

        // 注意：生成 Tab 不上传选区内容
        const watermark = false;
        const optimizePrompt = root.querySelector("#gen-optimize-prompt")?.value || "disabled";

        // 优先使用providerId获取API Key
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
        const apiImages = genRefImages.map(img => img.base64);

        // 数量
        let quantity = 1;
        let quantityPrefix = "";

        if (model.capabilities.multi_image) {
            quantity = Number(root.querySelector("#gen-quantity-slider")?.value || 1);
            if (quantity > 1) {
                quantityPrefix = t("prompt_generate_x_images").replace("{0}", quantity);
            }
        }

        const payload = model.createPayload({
            prompt,
            width: adapted.width,
            height: adapted.height,
            images: apiImages,
            watermark,
            optimizePrompt,
            quantity,
            quantityPrefix
        });

        const resultUrls = await model.generate(payload, apiKey);

        if (!resultUrls || resultUrls.length === 0) {
            throw new Error(t("error_no_images"));
        }

        // 放置到选区（生成 Tab 不应用羽化）
        let firstLayerId = null;
        if (resultUrls.length > 0) {
            btn.textContent = t("btn_placing");
            firstLayerId = await placeImageToSelection(resultUrls[0], bounds, prompt, 0);
        }

        renderGenResults(root, resultUrls, bounds, prompt, firstLayerId);

    } catch (e) {
        console.error("[GenTab] Generate error:", e);
        await app.showAlert(t("error_generate_failed") + `: ${e.message}`);
    } finally {
        btn.disabled = false;
        btn.textContent = originalText;
    }
}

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
            // 检查图层是否存在
            const layerStillExists = layerExists(currentLayerId);

            // 如果图层存在且是同一张图片，不做操作
            if (layerStillExists && url === currentUrl) {
                console.log("[renderGenResults] Same image already displayed and layer exists, ignoring");
                return;
            }

            container.querySelectorAll("img").forEach(i => i.style.borderColor = "transparent");
            thumb.style.borderColor = "#2680eb";

            try {
                // 生成 Tab 不应用羽化
                if (layerStillExists && currentLayerId) {
                    currentLayerId = await replaceLayerContent(currentLayerId, url, snapshotBounds, snapshotPrompt, 0);
                } else {
                    // 图层不存在或没有 ID，创建新图层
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

module.exports = { initPanel };
