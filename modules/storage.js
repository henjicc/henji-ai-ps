// modules/storage.js
const secureStorage = require("uxp").storage.secureStorage;
const localStorage = require("uxp").storage.localStorage;

const PROVIDERS = {
    ppio: { name: "派欧云 (PPIO)", endpoint: "https://api.ppinfra.com" }
};

function getProviders() {
    return PROVIDERS;
}

async function saveApiKey(providerId, key) {
    const k = key.trim();
    if (k.length > 0) {
        // Simple string to Uint8Array (assuming ASCII for API Key)
        const data = new Uint8Array(k.length);
        for (let i = 0; i < k.length; i++) {
            data[i] = k.charCodeAt(i);
        }
        await secureStorage.setItem(`api_key_${providerId}`, data);
    } else {
        await secureStorage.removeItem(`api_key_${providerId}`);
    }
}

async function getApiKey(providerId) {
    try {
        const uintArray = await secureStorage.getItem(`api_key_${providerId}`);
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
    return localStorage.getItem("ui_language") || "zh";
}

function setSavedLanguage(lang) {
    localStorage.setItem("ui_language", lang);
}

// Provider prefix preference
function isShowProviderPrefix() {
    const saved = localStorage.getItem("show_provider_prefix");
    return saved !== "false"; // default true
}

function setShowProviderPrefix(enabled) {
    localStorage.setItem("show_provider_prefix", enabled ? "true" : "false");
}

// Layer Color
function getLayerColor() {
    return localStorage.getItem("layer_color") || "none";
}

function setLayerColor(color) {
    localStorage.setItem("layer_color", color);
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
    isShowProviderPrefix,
    setShowProviderPrefix,
    getLayerColor,
    setLayerColor
};
