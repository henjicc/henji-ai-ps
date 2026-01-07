// modules/model_settings/index.js
// 模型管理面板逻辑

const { ModelManager } = require("../model_manager.js");
const {
    setDefaultEditModel,
    setDefaultGenModel,
    getDefaultEditModel,
    getDefaultGenModel,
    getSavedLanguage
} = require("../storage.js");
const { initLanguageFromHost, setLanguage, applyTranslations } = require("../localization.js");
const panelHtml = require("./html.js");

/**
 * 初始化模型管理面板
 * @param {HTMLElement} node - DOM 根节点
 */
function initModelManager(node) {
    const rootNode = node || document.body;

    // 动态注入 HTML 内容
    rootNode.innerHTML = panelHtml;

    setTimeout(() => {
        renderModelList(rootNode);
        renderDefaultModelPickers(rootNode);

        // 优先使用用户保存的偏好，否则从 Photoshop 自动检测
        const savedLang = getSavedLanguage();
        if (savedLang) {
            setLanguage(savedLang);
        } else {
            initLanguageFromHost();
        }
        applyTranslations(rootNode);
    }, 0);
}

/**
 * 渲染模型可见性列表
 * @param {HTMLElement} root - DOM 根节点
 */
function renderModelList(root) {
    const list = root.querySelector("#mm-model-list");
    if (!list) return;

    list.innerHTML = "";
    const allModels = ModelManager.getAllModels();

    allModels.forEach(model => {
        const isHidden = ModelManager.isModelHidden(model.id);
        const item = document.createElement("div");
        item.className = "model-item";
        item.style.cssText = "display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; background: var(--uxp-host-widget-background-color); border-radius: 4px;";

        item.innerHTML = `
            <div style="display: flex; flex-direction: column;">
                <span style="font-size: 12px; font-weight: 500;">${model.name}</span>
                <span style="font-size: 10px; color: #888;">${model.provider}</span>
            </div>
            <sp-switch ${isHidden ? "" : "checked"} data-model-id="${model.id}"></sp-switch>
        `;

        const toggle = item.querySelector("sp-switch");
        toggle.addEventListener("change", () => {
            const success = ModelManager.toggleModelVisibility(model.id);
            if (!success) {
                // 恢复开关状态（至少保留一个模型）
                toggle.checked = true;
                console.warn("[ModelManager] Cannot hide all models");
            } else {
                console.log(`[ModelManager] Model ${model.id} visibility: ${toggle.checked}`);
                // 刷新默认模型选择器（可能需要移除被隐藏的选项）
                renderDefaultModelPickers(root);
            }
        });

        list.appendChild(item);
    });
}

/**
 * 渲染默认模型选择器
 * @param {HTMLElement} root - DOM 根节点
 */
function renderDefaultModelPickers(root) {
    const editPicker = root.querySelector("#mm-default-edit");
    const genPicker = root.querySelector("#mm-default-gen");

    if (!editPicker || !genPicker) return;

    const visibleModels = ModelManager.getVisibleModels();
    const currentEditDefault = getDefaultEditModel();
    const currentGenDefault = getDefaultGenModel();

    updatePicker(editPicker, visibleModels, currentEditDefault, setDefaultEditModel);
    updatePicker(genPicker, visibleModels, currentGenDefault, setDefaultGenModel);
}

/**
 * 更新选择器
 */
function updatePicker(picker, models, currentValue, onChange) {
    let menu = picker.querySelector("sp-menu");
    if (!menu) {
        menu = document.createElement("sp-menu");
        menu.slot = "options";
        picker.appendChild(menu);
    }
    menu.innerHTML = "";

    let valueToSet = currentValue;
    const isCurrentValid = currentValue && models.some(m => m.id === currentValue);

    if (!isCurrentValid) {
        valueToSet = models.length > 0 ? models[0].id : "";
    }

    models.forEach(model => {
        const item = document.createElement("sp-menu-item");
        item.value = model.id;
        item.textContent = `${model.provider} - ${model.name}`;
        if (model.id === valueToSet) {
            item.selected = true;
        }
        menu.appendChild(item);
    });

    if (valueToSet) {
        picker.value = "";
        picker.value = valueToSet;
        if (valueToSet !== currentValue) {
            onChange(valueToSet);
        }
    }

    if (!picker.dataset.hasListener) {
        picker.addEventListener("change", (e) => {
            onChange(e.target.value);
        });
        picker.dataset.hasListener = "true";
    }
}

module.exports = {
    initModelManager
};
