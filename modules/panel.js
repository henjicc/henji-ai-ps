// modules/panel.js
const app = require("photoshop").app;
const fs = require("uxp").storage.localFileSystem;
const { PpioApi } = require("./api/ppio.js");
const { saveApiKey, getApiKey, getRatioPresets, saveRatioPresets, isRatioLockEnabled, getSavedLanguage, setSavedLanguage } = require("./storage.js");
const { getSelectionBounds, getSelectionBase64 } = require("./photoshop/selection.js");
const { placeImageToSelection } = require("./photoshop/layer.js");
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

    // 3. 设置界面内部的 保存/取消
    rootNode.querySelector("#btn-save-settings").addEventListener("click", () => saveSettings(rootNode));
    rootNode.querySelector("#btn-cancel-settings").addEventListener("click", () => closeSettings(rootNode));

    // 4. 编辑 Tab 事件绑定
    rootNode.querySelector("#btn-add-ref").addEventListener("click", addRefImage);

    // 选区同步按钮
    const btnSync = rootNode.querySelector("#btn-sync-selection");
    if (btnSync) btnSync.addEventListener("click", () => syncSelection(rootNode));

    // 宽高交换
    const btnSwap = rootNode.querySelector("#btn-swap-size");
    if (btnSwap) btnSwap.addEventListener("click", () => swapSize(rootNode));

    // 生成按钮
    rootNode.querySelector("#btn-generate").addEventListener("click", () => generate(rootNode));

    // 预设下拉框 (sp-picker)
    const presetPicker = rootNode.querySelector("#ratio-preset-dropdown");
    if (presetPicker) {
        presetPicker.addEventListener("change", (e) => {
            applyPreset(rootNode, e.target.value);
        });
    }

    // 初始化加载
    loadSettings(rootNode);
    refreshPresetDropdown(rootNode);

    // 加载语言并应用翻译
    const savedLang = getSavedLanguage();
    setLanguage(savedLang);
    applyTranslations(rootNode);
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

    // 切换：隐藏 Tab 区域，显示设置视图
    if (tabHeader) tabHeader.style.display = "none";
    tabContents.forEach(tc => tc.classList.add("hidden"));
    if (viewSettings) viewSettings.style.display = "flex";

    // 应用翻译到设置视图
    applyTranslations(root);
}

async function saveSettings(root) {
    try {
        // 保存 API Key
        const field = root.querySelector("#api-key-ppio");
        if (field) {
            await saveApiKey("ppio", field.value);
        }

        // 保存语言设置
        const langSelector = root.querySelector("#language-selector");
        if (langSelector) {
            const newLang = langSelector.value;
            setSavedLanguage(newLang);
            setLanguage(newLang);
            applyTranslations(root);
        }

        // Refresh main UI presets in case they changed
        refreshPresetDropdown(root);
        closeSettings(root);
    } catch (e) {
        await app.showAlert(t("error_save_failed") + ": " + e.message);
    }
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

    if (checkLock) {
        checkLock.checked = isRatioLockEnabled();
        checkLock.onclick = () => {
            require("./storage.js").setRatioLockEnabled(checkLock.checked);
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

async function syncSelection(root) {
    const bounds = await getSelectionBounds();
    if (bounds) {
        root.querySelector("#width").value = Math.round(bounds.width);
        root.querySelector("#height").value = Math.round(bounds.height);
    } else {
        await app.showAlert("当前无有效选区");
    }
}

function swapSize(root) {
    const w = root.querySelector("#width");
    const h = root.querySelector("#height");
    const temp = w.value;
    w.value = h.value;
    h.value = temp;
}

async function generate(root) {
    const btn = root.querySelector("#btn-generate");
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "生成中...";

    try {
        const prompt = root.querySelector("#prompt").value;
        if (!prompt.trim()) {
            throw new Error("请输入提示词");
        }

        // 1. Check selection for size and content
        let width = Number(root.querySelector("#width").value);
        let height = Number(root.querySelector("#height").value);
        let bounds = await getSelectionBounds(); // Get current bounds
        let selectionImage = null;

        if (bounds) {
            console.log("Detected selection, syncing size...", bounds);
            width = Math.round(bounds.width);
            height = Math.round(bounds.height);
            // Sync UI inputs logic
            root.querySelector("#width").value = width;
            root.querySelector("#height").value = height;

            // Capture selection content
            try {
                console.log("Attempting to capture selection image...");
                selectionImage = await getSelectionBase64();
                if (selectionImage) console.log("Selection image captured successfully.");
            } catch (selErr) {
                console.warn("Selection capture warning:", selErr);
            }
        }

        const watermark = root.querySelector("#watermark").checked;
        const optimizePrompt = root.querySelector("#optimize-prompt").value;

        const apiKey = await getApiKey("ppio");
        if (!apiKey) {
            throw new Error("请先在设置中配置 API Key");
        }

        // Utils adapt logic
        const adapted = adaptSizeForApi(width, height);

        // Prepare images list
        const apiImages = refImages.map(img => img.base64);

        if (selectionImage) {
            // Add selection image to the front as primary input
            apiImages.unshift(selectionImage);
        }

        // Call API
        const resultUrls = await currentApi.generate({
            apiKey,
            prompt,
            width: adapted.width,
            height: adapted.height,
            images: apiImages,
            watermark,
            optimizePrompt
        });

        if (!resultUrls || resultUrls.length === 0) {
            throw new Error("API 未返回任何图片");
        }

        renderResults(root, resultUrls, bounds, prompt);

        // Auto place first one
        if (resultUrls.length > 0) {
            btn.textContent = "正在回填...";
            // Use the bounds we detected earlier
            await placeImageToSelection(resultUrls[0], bounds, prompt);
        }

    } catch (e) {
        console.error("Generate error:", e);
        await app.showAlert(`生成失败: ${e.message}`);
    } finally {
        btn.disabled = false;
        btn.textContent = originalText;
    }
}

function renderResults(root, urls, savedBounds, savedPrompt) {
    const section = root.querySelector("#results-section");
    const container = root.querySelector("#result-gallery");
    section.style.display = "flex";
    container.innerHTML = "";

    urls.forEach(url => {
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
            container.querySelectorAll("img").forEach(i => i.style.borderColor = "transparent");
            thumb.style.borderColor = "#2680eb";
            try {
                // Use saved bounds from generation time, not current selection
                await placeImageToSelection(url, snapshotBounds, snapshotPrompt);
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
