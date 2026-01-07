// modules/panel/settings.js
// 设置页面逻辑

const uxp = require("uxp");
const shell = uxp.shell;

const {
    getApiKey,
    getRatioPresets,
    saveRatioPresets,
    getDefaultPresets,
    getSavedLanguage,
    isAdjustRatioEnabled
} = require("../storage.js");
const { applyTranslations } = require("../localization.js");

// 供应商网站链接
const PROVIDER_URLS = {
    ppio: "https://ppio.com/user/register?invited_by=MLBDS6",
    modelscope: "https://modelscope.cn/my/myaccesstoken",
    kie: "https://kie.ai/api-key",
    grsai: "https://grsai.com/zh/dashboard/api-keys"
};

/**
 * 打开设置页面
 * @param {HTMLElement} root - DOM 根节点
 */
async function openSettings(root) {
    const tabHeader = root.querySelector(".tab-header");
    const tabContents = root.querySelectorAll(".tab-content");
    const viewSettings = root.querySelector("#view-settings");

    // 加载 API Keys
    const ppioKey = await getApiKey("ppio");
    const ppioField = root.querySelector("#api-key-ppio");
    if (ppioField) ppioField.value = ppioKey || "";

    const modelscopeKey = await getApiKey("modelscope");
    const modelscopeField = root.querySelector("#api-key-modelscope");
    if (modelscopeField) modelscopeField.value = modelscopeKey || "";

    const kieKey = await getApiKey("kie");
    const kieField = root.querySelector("#api-key-kie");
    if (kieField) kieField.value = kieKey || "";

    // 绑定供应商链接点击事件
    const linkPpio = root.querySelector("#link-ppio");
    if (linkPpio && !linkPpio.dataset.hasListener) {
        linkPpio.addEventListener("click", () => shell.openExternal(PROVIDER_URLS.ppio));
        linkPpio.dataset.hasListener = "true";
    }

    const linkModelscope = root.querySelector("#link-modelscope");
    if (linkModelscope && !linkModelscope.dataset.hasListener) {
        linkModelscope.addEventListener("click", () => shell.openExternal(PROVIDER_URLS.modelscope));
        linkModelscope.dataset.hasListener = "true";
    }

    const linkKie = root.querySelector("#link-kie");
    if (linkKie && !linkKie.dataset.hasListener) {
        linkKie.addEventListener("click", () => shell.openExternal(PROVIDER_URLS.kie));
        linkKie.dataset.hasListener = "true";
    }

    const grsaiKey = await getApiKey("grsai");
    const grsaiField = root.querySelector("#api-key-grsai");
    if (grsaiField) grsaiField.value = grsaiKey || "";

    const linkGrsai = root.querySelector("#link-grsai");
    if (linkGrsai && !linkGrsai.dataset.hasListener) {
        linkGrsai.addEventListener("click", () => shell.openExternal(PROVIDER_URLS.grsai));
        linkGrsai.dataset.hasListener = "true";
    }

    renderRatioPresetsInSettings(root);

    // 加载当前语言到选择器
    const langSelector = root.querySelector("#language-selector");
    if (langSelector) {
        langSelector.value = getSavedLanguage();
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

/**
 * 关闭设置页面
 * @param {HTMLElement} root - DOM 根节点
 * @param {Function} switchTab - 切换 Tab 的函数
 */
function closeSettings(root, switchTab) {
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

/**
 * 刷新预设比例下拉框
 * @param {HTMLElement} root - DOM 根节点
 */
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

/**
 * 渲染设置页面中的比例预设列表
 * @param {HTMLElement} root - DOM 根节点
 */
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

/**
 * 设置比例预设逻辑
 * @param {HTMLElement} root - DOM 根节点
 */
function setupRatioLogic(root) {
    const btnAdd = root.querySelector("#btn-add-ratio");
    const inputRatio = root.querySelector("#new-ratio");
    const btnReset = root.querySelector("#btn-reset-ratios");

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
            saveRatioPresets(getDefaultPresets());
            renderRatioPresetsInSettings(root);
        };
    }
}

/**
 * 应用比例预设
 * @param {HTMLElement} root - DOM 根节点
 * @param {string} ratioStr - 比例字符串如 "16:9"
 */
function applyPreset(root, ratioStr) {
    if (!ratioStr || !ratioStr.includes(":")) return;
    const parts = ratioStr.split(":");
    const rw = Number(parts[0]);
    const rh = Number(parts[1]);

    let w = Number(root.querySelector("#width").value) || 2048;
    if (w < 512) w = 1024;

    let h = (w / rw) * rh;

    root.querySelector("#width").value = Math.round(w);
    root.querySelector("#height").value = Math.round(h);
}

module.exports = {
    openSettings,
    closeSettings,
    refreshPresetDropdown,
    renderRatioPresetsInSettings,
    setupRatioLogic,
    applyPreset
};
