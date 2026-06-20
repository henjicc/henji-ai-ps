// modules/model_manager.js
const { MODELS } = require("./models/index.js");
const { STANDARD_PARAMS, MODEL_SPECIFIC_PARAMS } = require("./param_schema.js");
const {
    getHiddenModels,
    setHiddenModels,
    getDefaultEditModel,
    getDefaultGenModel
} = require("./storage.js");

class ModelManager {
    constructor() {
        this.models = MODELS;
        this.originalOrder = new Map();
        this.providerOrder = new Map();
        this.listeners = [];

        this.models.forEach((model, index) => {
            this.originalOrder.set(model.id, index);
            if (!this.providerOrder.has(model.provider)) {
                this.providerOrder.set(model.provider, index);
            }
        });
    }

    getOriginalIndex(model) {
        return this.originalOrder.get(model.id) ?? Number.MAX_SAFE_INTEGER;
    }

    getProviderIndex(model) {
        return this.providerOrder.get(model.provider) ?? Number.MAX_SAFE_INTEGER;
    }

    tokenizeVersion(version) {
        const value = String(version || "").toLowerCase();
        return value.match(/[0-9]+|[a-z]+/g) || [];
    }

    compareVersionDesc(versionA, versionB) {
        const tokensA = this.tokenizeVersion(versionA);
        const tokensB = this.tokenizeVersion(versionB);
        const maxLen = Math.max(tokensA.length, tokensB.length);

        for (let i = 0; i < maxLen; i++) {
            const tokenA = tokensA[i];
            const tokenB = tokensB[i];

            if (tokenA === undefined && tokenB === undefined) {
                return 0;
            }
            if (tokenA === undefined) {
                return 1;
            }
            if (tokenB === undefined) {
                return -1;
            }

            const numA = Number(tokenA);
            const numB = Number(tokenB);
            const isNumA = !Number.isNaN(numA);
            const isNumB = !Number.isNaN(numB);

            if (isNumA && isNumB && numA !== numB) {
                return numB - numA;
            }

            if (isNumA !== isNumB) {
                return isNumA ? -1 : 1;
            }

            if (!isNumA && tokenA !== tokenB) {
                return tokenA < tokenB ? 1 : -1;
            }
        }

        return 0;
    }

    sortModels(models) {
        return [...models].sort((a, b) => {
            const providerDiff = this.getProviderIndex(a) - this.getProviderIndex(b);
            if (providerDiff !== 0) {
                return providerDiff;
            }

            const familyA = a.sortFamily || null;
            const familyB = b.sortFamily || null;
            if (familyA && familyA === familyB) {
                const versionDiff = this.compareVersionDesc(a.sortVersion, b.sortVersion);
                if (versionDiff !== 0) {
                    return versionDiff;
                }
            }

            return this.getOriginalIndex(a) - this.getOriginalIndex(b);
        });
    }

    /**
     * 添加状态变更监听器
     * @param {Function} callback 
     */
    addListener(callback) {
        this.listeners.push(callback);
    }

    /**
     * 移除监听器
     * @param {Function} callback 
     */
    removeListener(callback) {
        this.listeners = this.listeners.filter(cb => cb !== callback);
    }

    /**
     * 通知所有监听器
     */
    notifyListeners() {
        this.listeners.forEach(cb => cb());
    }

    getAllModels() {
        return this.sortModels(this.models);
    }

    getModel(id) {
        return this.models.find(m => m.id === id);
    }

    /**
     * Get the first available model as default
     */
    getDefaultModel() {
        return this.models[0];
    }

    /**
     * 获取可见模型列表（排除隐藏的模型）
     */
    getVisibleModels() {
        const hidden = getHiddenModels();
        return this.sortModels(this.models.filter(m => !hidden.includes(m.id)));
    }

    /**
     * 检查模型是否被隐藏
     */
    isModelHidden(id) {
        return getHiddenModels().includes(id);
    }

    /**
     * 切换模型可见性
     * @returns {boolean} 是否成功切换（至少保留一个可见模型）
     */
    toggleModelVisibility(id) {
        const hidden = getHiddenModels();
        const newHidden = hidden.includes(id)
            ? hidden.filter(h => h !== id)
            : [...hidden, id];

        // 确保至少保留一个可见模型
        if (newHidden.length >= this.models.length) {
            return false;
        }

        setHiddenModels(newHidden);
        this.notifyListeners();
        return true;
    }

    /**
     * 获取指定 Tab 的默认模型
     * @param {string} tabName - "edit" 或 "generate"
     */
    getDefaultModelForTab(tabName) {
        const id = tabName === "edit" ? getDefaultEditModel() : getDefaultGenModel();
        const visible = this.getVisibleModels();
        const model = visible.find(m => m.id === id);
        return model || visible[0];
    }

    /**
     * 获取指定模型支持的所有参数定义
     * @param {string} modelId 
     * @returns {Object} 参数定义对象 { paramName: schema }
     */
    getSupportedParams(modelId) {
        const model = this.getModel(modelId);
        if (!model) return { ...STANDARD_PARAMS };

        const supported = { ...STANDARD_PARAMS };
        const caps = model.capabilities || {};

        // 映射模型能力到参数 Schema
        // 这里的映射关系需要根据 capabilities 的命名来维护

        if (caps.optimize_prompt) {
            supported.optimizePrompt = MODEL_SPECIFIC_PARAMS.optimizePrompt;
        }
        if (caps.negative_prompt) {
            supported.negativePrompt = MODEL_SPECIFIC_PARAMS.negativePrompt;
        }
        if (caps.steps) {
            supported.steps = MODEL_SPECIFIC_PARAMS.steps;
        }
        if (caps.guidance) {
            supported.guidance = MODEL_SPECIFIC_PARAMS.guidance;
        }
        if (caps.max_size_input) {
            supported.maxSize = MODEL_SPECIFIC_PARAMS.maxSize;
        }
        if (caps.quality_select) {
            supported.quality = MODEL_SPECIFIC_PARAMS.quality;
        }

        return supported;
    }

    /**
     * 过滤出模型支持的参数并进行简单的类型修正
     * @param {string} modelId 
     * @param {Object} allParams 输入的参数对象
     * @returns {Object} 过滤后的参数对象
     */
    filterParams(modelId, allParams) {
        const supportedSchemas = this.getSupportedParams(modelId);
        const filtered = {};

        Object.keys(allParams).forEach(key => {
            if (supportedSchemas[key]) {
                // 可以在这里添加简单的类型检查或转换
                filtered[key] = allParams[key];
            }
        });

        return filtered;
    }
}

module.exports = {
    ModelManager: new ModelManager()
};
