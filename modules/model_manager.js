// modules/model_manager.js
const { MODELS } = require("./models/index.js");
const { STANDARD_PARAMS, MODEL_SPECIFIC_PARAMS } = require("./param_schema.js");

class ModelManager {
    constructor() {
        this.models = MODELS;
    }

    getAllModels() {
        return this.models;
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
