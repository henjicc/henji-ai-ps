// modules/panel.js
const app = require("photoshop").app;
const fs = require("uxp").storage.localFileSystem;
const { PpioApi } = require("./api/ppio.js");
const { saveApiKey, getApiKey, getRatioPresets, saveRatioPresets, isAdjustRatioEnabled, setAdjustRatioEnabled, getSavedLanguage, setSavedLanguage, isShowProviderPrefix, setShowProviderPrefix, getLayerColor, setLayerColor } = require("./storage.js");
const { getSelectionBounds, getSelectionBase64, setSelection } = require("./photoshop/selection.js");
const { placeImageToSelection, replaceLayerContent } = require("./photoshop/layer.js");
const { adaptSizeForApi } = require("./utils.js");
const { setLanguage, applyTranslations, t } = require("./localization.js");

let currentApi = new PpioApi(); // 默认 PPIO
let refImages = []; // { id: string, file: File, url: string(base64) }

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

    const langSelector = rootNode.querySelector("#language-selector");
    if (langSelector) {
        langSelector.addEventListener("change", (e) => {
            setSavedLanguage(e.target.value);
            setLanguage(e.target.value);
            applyTranslations(rootNode);
        });
    }

    const prefixCheckbox = rootNode.querySelector("#show-provider-prefix");
    if (prefixCheckbox) {
        prefixCheckbox.addEventListener("change", (e) => {
            setShowProviderPrefix(e.target.checked);
            updateModelDisplay(rootNode);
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

    // 初始化加载

    // 初始化加载
    loadSettings(rootNode);
    refreshPresetDropdown(rootNode);

    // 加载语言并应用翻译
    const savedLang = getSavedLanguage();
    setLanguage(savedLang);
    applyTranslations(rootNode);

    // 应用模型名称显示设置
    updateModelDisplay(rootNode);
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

const MODELS = [
    { id: "seedream-4.5", name: "Seedream 4.5", provider: "PPIO" }
];

function updateModelDisplay(root) {
    const showPrefix = isShowProviderPrefix();
    MODELS.forEach(model => {
        const menuItem = root.querySelector(`#model-${model.id}`);
        if (menuItem) {
            menuItem.textContent = showPrefix ? `${model.provider} - ${model.name}` : model.name;
        }
    });
}

// ---------------- View Switching Logic ----------------

async function openSettings(root) {
    const tabHeader = root.querySelector(".tab-header");
    const tabContents = root.querySelectorAll(".tab-content");
    const viewSettings = root.querySelector("#view-settings");

    // 加载配置
    const key = await getApiKey("ppio");
    const field = root.querySelector("#api-key-ppio");
    if (field) field.value = key || "";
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
    if (refImages.length >= 14) {
        await app.showAlert("最多只能上传 14 张参考图");
        return;
    }

    // Let user pick any file - UXP types filter may not work correctly on all platforms
    const file = await fs.getFileForOpening();
    if (!file) return;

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
        id: Date.now().toString(),
        base64: prefix
    });
    renderRefImages();
}

function removeRefImage(id) {
    refImages = refImages.filter(img => img.id !== id);
    renderRefImages();
}

function renderRefImages() {
    // 这里因为是全重写，重新获取容器引用
    const container = document.querySelector("#ref-images");
    if (!container) return; // 防御

    const btn = container.querySelector("#btn-add-ref");
    container.querySelectorAll(".ref-image-item").forEach(el => el.remove());

    refImages.forEach(img => {
        const div = document.createElement("div");
        div.className = "ref-image-item";
        div.innerHTML = `
            <img src="${img.base64}" />
            <div class="remove-btn">✕</div>
        `;
        div.querySelector(".remove-btn").addEventListener("click", (e) => {
            e.stopPropagation();
            removeRefImage(img.id);
        });
        container.insertBefore(div, btn);
    });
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


async function generate(root) {
    console.log("Generate called");
    const btn = root.querySelector("#btn-generate");
    if (!btn) {
        console.error("Generate button not found in DOM");
        return;
    }

    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = t("btn_generating");

    try {
        console.log("Generate process started");
        const prompt = root.querySelector("#prompt").value;
        if (!prompt.trim()) {
            throw new Error(t("error_no_prompt"));
        }

        // 1. Get selection bounds directly
        let bounds = await getSelectionBounds();

        // 如果没有选区，报错 (因为编辑模式必须依赖选区)
        if (!bounds) {
            throw new Error(t("error_no_selection"));
        }

        let width = Math.round(bounds.width);
        let height = Math.round(bounds.height);

        // 首先确保是8的倍数，这样后续所有操作都基于干净的起点
        width = Math.round(width / 8) * 8;
        height = Math.round(height / 8) * 8;

        // 2. Adjust Ratio Logic (New)
        // 检查是否在高级选项中勾选了 "调整选区比例" (直接读取配置)
        const adjustRatioEnabled = isAdjustRatioEnabled();

        if (adjustRatioEnabled) {
            const closest = findClosestRatio(width, height);
            if (closest) {
                console.log(`Auto Adjust Ratio to ${closest.ratioStr}`);
                const expanded = expandToRatio(width, height, closest.ratio);

                // 计算新的扩张后的选区坐标 (中心对齐)
                const centerX = bounds.left + bounds.width / 2;
                const centerY = bounds.top + bounds.height / 2;

                const newLeft = Math.round(centerX - expanded.width / 2);
                const newTop = Math.round(centerY - expanded.height / 2);
                const newRight = newLeft + expanded.width;
                const newBottom = newTop + expanded.height;

                // 应用新选区到 Photoshop
                try {
                    await setSelection(newTop, newLeft, newBottom, newRight);

                    // 更新 bounds 和 width/height 为新值
                    // 重新获取 bounds 虽然最保险，但直接使用计算值也行。
                    // 为了防止精度误差，重新获取一次 bounds 是好的，但会有性能开销。
                    // 鉴于 setSelection 是 async 的，我们可以信任我们的计算值。
                    // 但为了后续流程的稳健性 (如截图)，如果不重新获取，截图可能截不到新选区 (有时 Photoshop UI 更新滞后)。
                    // 最稳妥的方法：重新获取 bounds。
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

        const apiKey = await getApiKey("ppio");
        if (!apiKey) {
            throw new Error(t("error_no_api_key"));
        }

        // AutoSize Scaling Logic
        const is2K = root.querySelector("#btn-size-2k")?.classList.contains("selected");
        const is4K = root.querySelector("#btn-size-4k")?.classList.contains("selected");
        console.log(`[AutoSize] Button States - 2K: ${is2K}, 4K: ${is4K}, Original: ${width}x${height}`);

        if (is2K) {
            const dims = calculateAutoSizeDimensions(width, height, '2K');
            console.log(`[AutoSize] 2K Result: ${width}x${height} -> ${dims.width}x${dims.height}`);
            width = dims.width;
            height = dims.height;
        } else if (is4K) {
            const dims = calculateAutoSizeDimensions(width, height, '4K');
            console.log(`[AutoSize] 4K Result: ${width}x${height} -> ${dims.width}x${dims.height}`);
            width = dims.width;
            height = dims.height;
        }

        // Utils adapt logic
        const adapted = adaptSizeForApi(width, height);

        // Prepare images list
        const apiImages = refImages.map(img => img.base64);

        if (selectionImage) {
            // Add selection image to the front as primary input
            apiImages.unshift(selectionImage);
        }

        // Quantity (multi-image generation)
        const quantity = Number(root.querySelector("#quantity-slider")?.value || 1);
        let quantityPrefix = "";
        if (quantity > 1) {
            quantityPrefix = t("prompt_generate_x_images").replace("{0}", quantity);
        }

        // Call API
        const resultUrls = await currentApi.generate({
            apiKey,
            prompt,
            width: adapted.width,
            height: adapted.height,
            images: apiImages,
            watermark,
            optimizePrompt,
            quantity,
            quantityPrefix
        });

        if (!resultUrls || resultUrls.length === 0) {
            throw new Error(t("error_no_images"));
        }

        // Auto place first one
        let firstLayerId = null;
        if (resultUrls.length > 0) {
            btn.textContent = t("btn_placing");
            // Use the bounds we detected earlier
            const feather = Number(root.querySelector("#feather-value")?.value || 0);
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

function renderResults(root, urls, savedBounds, savedPrompt, initialLayerId) {
    const section = root.querySelector("#results-section");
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
        thumb.style.objectFit = "cover";
        thumb.style.cursor = "pointer";
        thumb.style.margin = "4px";
        thumb.style.border = "2px solid transparent";

        // Store snapshot of bounds and prompt at generation time
        const snapshotBounds = savedBounds ? { ...savedBounds } : null;
        const snapshotPrompt = savedPrompt || "";

        thumb.addEventListener("click", async () => {
            // Single result: do nothing on repeated clicks (same image)
            if (urls.length === 1) {
                console.log("[renderResults] Single result, ignoring click");
                return;
            }

            // Multi-result: check if clicking the same image that's already displayed
            if (url === currentUrl) {
                console.log("[renderResults] Same image already displayed, ignoring");
                return;
            }

            container.querySelectorAll("img").forEach(i => i.style.borderColor = "transparent");
            thumb.style.borderColor = "#2680eb";

            try {
                const feather = Number(root.querySelector("#feather-value")?.value || 0);

                // Replace the existing layer
                if (currentLayerId) {
                    currentLayerId = await replaceLayerContent(currentLayerId, url, snapshotBounds, snapshotPrompt, feather);
                } else {
                    // Fallback: create new layer if no ID tracked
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

module.exports = { initPanel };
