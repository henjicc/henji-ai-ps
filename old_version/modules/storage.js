// modules/storage.js
const secureStorage = require("uxp").storage.secureStorage;
const localStorage = require("uxp").storage.localStorage;

const PROVIDERS = {
    ppio: { name: "派欧云 (PPIO)", endpoint: "https://api.ppinfra.com" },
    modelscope: { name: "魔搭 (ModelScope)", endpoint: "https://api-inference.modelscope.cn" },
    kie: { name: "KIE", endpoint: "https://api.kie.ai" },
    grsai: { name: "Grsai", endpoint: "https://grsai.dakka.com.cn" }
};

function getProviders() {
    return PROVIDERS;
}

async function saveApiKey(providerId, key) {
    const pid = providerId.toLowerCase();
    const k = key.trim();
    if (k.length > 0) {
        // Simple string to Uint8Array (assuming ASCII for API Key)
        const data = new Uint8Array(k.length);
        for (let i = 0; i < k.length; i++) {
            data[i] = k.charCodeAt(i);
        }
        await secureStorage.setItem(`api_key_${pid}`, data);
    } else {
        await secureStorage.removeItem(`api_key_${pid}`);
    }
}

async function getApiKey(providerId) {
    try {
        const pid = providerId.toLowerCase();
        const uintArray = await secureStorage.getItem(`api_key_${pid}`);
        if (!uintArray) return null;
        // Uint8Array to String
        let str = "";
        for (let i = 0; i < uintArray.length; i++) {
            str += String.fromCharCode(uintArray[i]);
        }
        return str;
    } catch (e) {
        console.error("Failed to get API key:", e);
        return null;
    }
}

const DEFAULT_RATIOS = [
    "21:9", "16:9", "3:2", "4:3", "1:1", "3:4", "2:3", "9:16", "9:21"
];

function getRatioPresets() {
    const saved = localStorage.getItem("ratio_presets");
    return saved ? JSON.parse(saved) : DEFAULT_RATIOS;
}

function saveRatioPresets(ratios) {
    localStorage.setItem("ratio_presets", JSON.stringify(ratios));
}

function getDefaultPresets() {
    return DEFAULT_RATIOS;
}

function isAdjustRatioEnabled() {
    const saved = localStorage.getItem("adjust_ratio");
    return saved !== "false"; // default true
}

function setAdjustRatioEnabled(enabled) {
    localStorage.setItem("adjust_ratio", String(enabled));
}

// Language preference
function getSavedLanguage() {
    return localStorage.getItem("ui_language") || null;
}

function setSavedLanguage(lang) {
    localStorage.setItem("ui_language", lang);
}

// Provider prefix preference


// Layer Color
function getLayerColor() {
    return localStorage.getItem("layer_color") || "none";
}

function setLayerColor(color) {
    localStorage.setItem("layer_color", color);
}

// 模型可见性管理
function getHiddenModels() {
    const saved = localStorage.getItem("hidden_models");
    return saved ? JSON.parse(saved) : [];
}

function setHiddenModels(ids) {
    localStorage.setItem("hidden_models", JSON.stringify(ids));
}

// 默认模型管理
function getDefaultEditModel() {
    return localStorage.getItem("default_edit_model") || "ppio-nano-banana-2";
}

function setDefaultEditModel(id) {
    if (id) {
        localStorage.setItem("default_edit_model", id);
    } else {
        localStorage.removeItem("default_edit_model");
    }
}

function getDefaultGenModel() {
    return localStorage.getItem("default_gen_model") || "ppio-nano-banana-2";
}

function setDefaultGenModel(id) {
    if (id) {
        localStorage.setItem("default_gen_model", id);
    } else {
        localStorage.removeItem("default_gen_model");
    }
}

// 工具参数管理
function getToolParams(toolId) {
    const saved = localStorage.getItem(`tool_params_${toolId}`);
    return saved ? JSON.parse(saved) : {};
}

function saveToolParams(toolId, params) {
    localStorage.setItem(`tool_params_${toolId}`, JSON.stringify(params));
}

module.exports = {
    getProviders,
    saveApiKey,
    getApiKey,
    getRatioPresets,
    saveRatioPresets,
    getDefaultPresets,
    isAdjustRatioEnabled,
    setAdjustRatioEnabled,
    getSavedLanguage,
    setSavedLanguage,
    getLayerColor,
    setLayerColor,
    getHiddenModels,
    setHiddenModels,
    getDefaultEditModel,
    setDefaultEditModel,
    getDefaultGenModel,
    setDefaultGenModel,
    getToolParams,
    saveToolParams
};
