// modules/panel/tools_tab.js
const app = require("photoshop").app;
const fs = require("uxp").storage.localFileSystem;
const { ToolManager } = require("../tools/manager.js");
const { t } = require("../localization.js");
const { getToolParams, saveToolParams } = require("../storage.js");

let currentToolId = null;

/**
 * 初始化工具 Tab
 * @param {HTMLElement} root 
 */
function initToolsTab(root) {
    const toolSelector = root.querySelector("#tool-selector");
    const runBtn = root.querySelector("#btn-run-tool");

    if (!toolSelector) return;

    // 1. 填充工具下拉框
    refreshToolDropdown(root);

    // 2. 监听工具选择
    toolSelector.addEventListener("change", (e) => {
        currentToolId = e.target.value;
        updateUIForTool(root, currentToolId);
    });

    // 3. 监听运行按钮
    if (runBtn) {
        runBtn.addEventListener("click", () => {
            if (currentToolId) {
                runToolWithParams(root, currentToolId);
            }
        });
    }

    // 初始 UI 更新
    if (!currentToolId && toolSelector.value) {
        currentToolId = toolSelector.value;
        updateUIForTool(root, currentToolId);
    }
}

/**
 * 刷新工具下拉框
 */
function refreshToolDropdown(root) {
    const picker = root.querySelector("#tool-selector");
    if (!picker) return;

    let menu = picker.querySelector("sp-menu");
    if (!menu) {
        menu = document.createElement("sp-menu");
        menu.slot = "options";
        picker.appendChild(menu);
    }
    menu.innerHTML = "";

    const tools = ToolManager.getTools();
    if (tools.length === 0) {
        const item = document.createElement("sp-menu-item");
        item.disabled = true;
        item.textContent = "No tools available"; // Keep simple or add key if strictly needed
        menu.appendChild(item);
        return;
    }

    tools.forEach((tool, index) => {
        const item = document.createElement("sp-menu-item");
        item.value = tool.id;
        item.textContent = tool.name;
        if (index === 0) item.selected = true;
        menu.appendChild(item);
    });

    if (!picker.value && tools.length > 0) {
        picker.value = tools[0].id;
    }
}

/**
 * 根据选择的工具更新 UI (描述 + 动态参数)
 */
function updateUIForTool(root, toolId) {
    const tool = ToolManager.getTool(toolId);
    if (!tool) return;

    // 更新描述 (Hidden as per request)
    const descEl = root.querySelector("#tool-description");
    if (descEl) {
        descEl.style.display = "none";
        // descEl.textContent = tool.description || "";
    }

    // 更新运行按钮可见性
    const runBtn = root.querySelector("#btn-run-tool");
    if (runBtn) {
        // 如果想要连容器一起隐藏，可以找 parentElement (section)
        const btnContainer = runBtn.closest("section");
        if (tool.hideRunButton) {
            runBtn.style.display = "none";
            if (btnContainer) btnContainer.style.display = "none";
        } else {
            runBtn.style.display = "block";
            if (btnContainer) btnContainer.style.display = "block";
        }
    }

    // 渲染参数
    const paramsContainer = root.querySelector("#tool-params-container");
    const dynamicArea = root.querySelector("#tool-params-dynamic");

    if (paramsContainer && dynamicArea) {
        dynamicArea.innerHTML = ""; // 清空旧参数

        // 加载保存的参数
        const savedParams = getToolParams(toolId) || {};

        if (tool.parameters && tool.parameters.length > 0) {
            paramsContainer.style.display = "block";
            tool.parameters.forEach(param => {
                // 如果有保存的值，覆盖默认值
                const currentDef = { ...param };
                if (savedParams[param.id] !== undefined) {
                    currentDef.default = savedParams[param.id];
                }

                const paramEl = createParamElement(currentDef, toolId);
                if (paramEl) {
                    dynamicArea.appendChild(paramEl);
                }
            });
        } else {
            paramsContainer.style.display = "none";
        }
    }
}

/**
 * 创建单个参数的 DOM 元素
 * @param {Object} def 参数定义 (已合并保存的值)
 * @param {string} toolId 工具 ID (用于保存)
 */
function createParamElement(def, toolId) {
    const wrapper = document.createElement("div");
    wrapper.className = "param-row";
    wrapper.style.marginTop = "12px";
    wrapper.dataset.paramId = def.id;
    wrapper.dataset.paramType = def.type; // 用于后续收集值

    // Checkbox 特殊处理 (Label 在右侧/整合)
    if (def.type === "checkbox") {
        const checkbox = document.createElement("sp-checkbox");
        checkbox.textContent = def.label;
        if (def.default === true) checkbox.checked = true;
        wrapper.appendChild(checkbox);

        checkbox.addEventListener("change", () => autoSaveParams(toolId));
        return wrapper;
    }

    // 其他类型先添加 Label
    // (Slider 的数值显示移到控件行)
    if (def.label) {
        const label = document.createElement("sp-label");
        label.textContent = def.label;
        label.style.display = "block";
        label.style.marginBottom = "4px";
        wrapper.appendChild(label);
    }

    // 根据类型创建控件
    switch (def.type) {
        case "slider":
            const sliderContainer = document.createElement("div");
            sliderContainer.style.display = "flex";
            sliderContainer.style.alignItems = "center";
            sliderContainer.style.gap = "12px";

            const slider = document.createElement("sp-slider");
            slider.min = def.min !== undefined ? def.min : 0;
            slider.max = def.max !== undefined ? def.max : 100;
            slider.value = def.default !== undefined ? def.default : slider.min;
            if (def.step) slider.step = def.step;

            // slider.showValue = true; 
            // slider.setAttribute("show-value", "true"); 
            slider.style.flexGrow = "1"; // 占据剩余空间
            sliderContainer.appendChild(slider);

            // 数值显示 (放在滑块右侧)
            const valSpan = document.createElement("span");
            valSpan.className = "slider-value-display";
            valSpan.textContent = Math.round(slider.value); // Initial value
            valSpan.style.minWidth = "24px";
            valSpan.style.textAlign = "right";
            valSpan.style.color = "var(--uxp-host-text-color-secondary)";
            valSpan.style.fontSize = "12px";
            sliderContainer.appendChild(valSpan);

            // 监听更新显式数值
            slider.addEventListener("input", (e) => {
                valSpan.textContent = Math.round(e.target.value);
                autoSaveParams(toolId);
            });

            wrapper.appendChild(sliderContainer);
            break;

        case "select":
            const picker = document.createElement("sp-picker");
            picker.style.width = "100%";
            const menu = document.createElement("sp-menu");
            menu.slot = "options";

            if (def.options) {
                def.options.forEach(opt => {
                    const item = document.createElement("sp-menu-item");
                    if (typeof opt === 'string') {
                        item.value = opt;
                        item.textContent = opt;
                    } else {
                        item.value = opt.value;
                        item.textContent = opt.label;
                    }
                    if (item.value === def.default) item.selected = true;
                    menu.appendChild(item);
                });
            }
            picker.appendChild(menu);
            // 初始值设置
            if (def.default) picker.value = def.default;
            wrapper.appendChild(picker);
            break;

        case "textfield":
            const textfield = document.createElement("sp-textfield");
            textfield.value = def.default || "";
            if (def.placeholder) textfield.placeholder = def.placeholder;
            textfield.style.width = "100%";
            wrapper.appendChild(textfield);
            break;

        case "number":
            const numField = document.createElement("sp-textfield");
            numField.type = "number";
            numField.value = def.default !== undefined ? def.default : 0;
            if (def.min !== undefined) numField.min = def.min;
            if (def.max !== undefined) numField.max = def.max;
            numField.style.width = "100%";
            wrapper.appendChild(numField);
            break;

        case "save_target_list":
            renderSaveTargetList(wrapper, def, toolId);
            break;

        default:
            console.warn(`Unknown param type: ${def.type}`);
            return null;
    }

    // 为普通控件添加自动保存监听
    const inputs = wrapper.querySelectorAll("sp-checkbox, sp-slider, sp-picker, sp-textfield");
    inputs.forEach(input => {
        if (def.type !== "save_target_list") {
            input.addEventListener("change", () => autoSaveParams(toolId));
            input.addEventListener("input", () => autoSaveParams(toolId));
        }
    });

    return wrapper;
}

/**
 * 渲染保存目标列表组件
 */
function renderSaveTargetList(container, def, toolId) {
    let targets = def.default || [];

    // 列表容器
    const listContainer = document.createElement("div");
    listContainer.className = "save-target-list";
    listContainer.style.display = "flex";
    listContainer.style.flexDirection = "column";
    listContainer.style.gap = "8px";
    listContainer.style.marginBottom = "8px";
    container.appendChild(listContainer);

    // 添加按钮
    const addBtn = document.createElement("sp-button");
    addBtn.variant = "secondary";
    addBtn.textContent = "+ " + t("btn_add_target");
    addBtn.style.width = "100%";
    container.appendChild(addBtn);

    // 渲染列表项函数
    const renderItems = () => {
        listContainer.innerHTML = "";
        targets.forEach((target, index) => {
            const row = document.createElement("div");
            row.className = "target-item";
            row.style.display = "flex";
            row.style.alignItems = "center";
            row.style.gap = "8px";
            row.style.background = "var(--uxp-host-background-color-group)";
            row.style.padding = "4px 8px";
            row.style.borderRadius = "4px";

            // 目录名
            const nameLabel = document.createElement("span");
            nameLabel.textContent = target.name;
            nameLabel.title = target.nativePath || target.name;
            nameLabel.style.flex = "1";
            nameLabel.style.overflow = "hidden";
            nameLabel.style.textOverflow = "ellipsis";
            nameLabel.style.whiteSpace = "nowrap";
            nameLabel.style.fontSize = "11px";
            row.appendChild(nameLabel);

            // 保存按钮 (行内执行)
            const saveBtn = document.createElement("sp-action-button");
            // New Save Icon (adapted from user request)
            saveBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M6 9C6 7.34315 7.34315 6 9 6H30.3363C31.132 6 31.895 6.31607 32.4576 6.87868L36.3158 10.7368L41.1213 15.5424C41.6839 16.105 42 16.868 42 17.6637V39C42 40.6569 40.6569 42 39 42H9C7.34315 42 6 40.6569 6 39V9Z" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/><path d="M31 26H17C15.3431 26 14 27.3431 14 29V42H34V29C34 27.3431 32.6569 26 31 26Z" fill="none" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/><path d="M29 16H17C15.3431 16 14 14.6569 14 13V6" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
            saveBtn.quiet = true;
            saveBtn.style.color = "#2680eb"; // Blue color request
            saveBtn.title = t("btn_save_to");
            saveBtn.addEventListener("click", async (e) => {
                e.stopPropagation();
                await executeWithTarget(toolId, target);
            });
            row.appendChild(saveBtn);

            // 删除按钮
            const delBtn = document.createElement("sp-action-button");
            // New Delete Icon (adapted from user request)
            delBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M24 44C35.0457 44 44 35.0457 44 24C44 12.9543 35.0457 4 24 4C12.9543 4 4 12.9543 4 24C4 35.0457 12.9543 44 24 44Z" fill="none" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/><path d="M29.6567 18.3432L18.343 29.6569" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><path d="M18.3433 18.3432L29.657 29.6569" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
            delBtn.quiet = true;
            delBtn.style.color = "var(--uxp-host-text-color-error)";
            delBtn.title = t("btn_delete");
            delBtn.addEventListener("click", () => {
                targets.splice(index, 1);
                updateValue();
            });
            row.appendChild(delBtn);

            listContainer.appendChild(row);
        });
    };

    // 更新值并保存
    const updateValue = () => {
        container.dataset.value = JSON.stringify(targets);
        renderItems();
        autoSaveParams(toolId);
    };

    // 添加逻辑
    addBtn.addEventListener("click", async () => {
        try {
            const folder = await fs.getFolder();
            if (folder) {
                const token = await fs.createPersistentToken(folder);
                targets.push({
                    name: folder.name,
                    nativePath: folder.nativePath,
                    token: token
                });
                updateValue();
            }
        } catch (e) {
            console.warn("Folder selection cancelled or failed", e);
        }
    });

    // 初始渲染
    container.dataset.value = JSON.stringify(targets);
    renderItems();
}

/**
 * 自动收集当前 UI 参数并保存
 */
function autoSaveParams(toolId) {
    const root = document.querySelector("#tab-content-tools");
    if (!root) return;

    const params = collectParams(root);
    saveToolParams(toolId, params);
}

/**
 * 收集当前 UI 参数
 */
function collectParams(root) {
    const params = {};
    const dynamicArea = root.querySelector("#tool-params-dynamic");

    if (dynamicArea) {
        const rows = dynamicArea.querySelectorAll(".param-row");
        rows.forEach(row => {
            const id = row.dataset.paramId;
            const type = row.dataset.paramType;
            let value = null;

            if (type === "checkbox") {
                value = row.querySelector("sp-checkbox").checked;
            } else if (type === "slider") {
                value = row.querySelector("sp-slider").value;
            } else if (type === "select") {
                value = row.querySelector("sp-picker").value;
            } else if (type === "textfield") {
                value = row.querySelector("sp-textfield").value;
            } else if (type === "number") {
                value = Number(row.querySelector("sp-textfield").value);
            } else if (type === "save_target_list") {
                try {
                    value = JSON.parse(row.dataset.value || "[]");
                } catch (e) { value = []; }
            }

            params[id] = value;
        });
    }
    return params;
}

/**
 * 针对特定目标执行工具 (点击行内保存按钮)
 */
async function executeWithTarget(toolId, targetEntry) {
    const root = document.querySelector("#tab-content-tools");
    const params = collectParams(root);

    // 注入特殊参数：执行目标
    params._actionTarget = targetEntry;

    await runToolWithParams(root, toolId, params);
}

/**
 * 通用运行工具逻辑
 * @param {HTMLElement} root
 * @param {string} toolId
 * @param {Object} [overrideParams] 可选参数，用于行内按钮点击时传递增强参数
 */
async function runToolWithParams(root, toolId, overrideParams = null) {
    const tool = ToolManager.getTool(toolId);
    if (!tool) return;

    const btn = root.querySelector("#btn-run-tool");
    const originalText = btn.textContent;
    btn.textContent = t("btn_running"); // "Running..."
    btn.disabled = true;

    try {
        const params = overrideParams || collectParams(root);
        console.log(`[ToolsTab] Executing ${toolId}...`, params);

        const result = await tool.execute(params);
        if (result && result.message) {
            // 简单的 alert
            // await app.showAlert(result.message);
            console.log("[ToolsTab] Execution Success:", result.message);
        }
    } catch (e) {
        console.error("[ToolsTab] Execution failed:", e);
        await app.showAlert(`Error: ${e.message}`);
    } finally {
        btn.textContent = originalText;
        btn.disabled = false;
    }
}

module.exports = {
    initToolsTab
};
