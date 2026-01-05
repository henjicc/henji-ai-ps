// modules/models/modelscope/z_image_turbo.js
const { ModelScopeApi } = require("../../api/modelscope.js");

// 预设负面提示词
const DEFAULT_NEGATIVE_PROMPT = "lowres, bad anatomy, bad hands, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, normal quality, jpeg artifacts, signature, watermark, username, blurry";

// 参数范围限制
const PARAM_LIMITS = {
    steps: { min: 1, max: 100, default: 9 },
    guidance: { min: 1.5, max: 20, default: 1.5 },
    maxSize: { min: 64, max: 4096, default: 2048 }
};

/**
 * 将数值限制在指定范围内
 * @param {number} value - 输入值
 * @param {number} min - 最小值
 * @param {number} max - 最大值
 * @returns {number} - 裁剪后的值
 */
function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

/**
 * 根据最大尺寸限制缩放宽高
 * @param {number} width - 原始宽度
 * @param {number} height - 原始高度
 * @param {number} maxSize - 最大边长
 * @returns {{ width: number, height: number }} - 缩放后的尺寸
 */
function constrainSize(width, height, maxSize) {
    const maxDim = Math.max(width, height);
    if (maxDim <= maxSize) {
        return { width, height };
    }

    const scale = maxSize / maxDim;
    return {
        width: Math.round(width * scale),
        height: Math.round(height * scale)
    };
}

module.exports = {
    id: "modelscope-z-image-turbo",
    name: "Z-Image-Turbo",
    provider: "魔搭",
    providerId: "modelscope",  // 用于API Key存储的ID
    apiModelId: "Tongyi-MAI/Z-Image-Turbo",

    // 能力配置
    capabilities: {
        auto_size: false,       // 不支持2K/4K自动调整
        multi_image: false,     // 不支持批量生成
        feather: false,         // 羽化由客户端处理
        optimize_prompt: false, // 不支持提示词优化
        ref_images: false,      // 暂不支持参考图（API要求URL格式）
        maxRefImages: 0,
        // 魔搭特有能力
        negative_prompt: true,  // 支持负面提示词
        steps: true,            // 支持采样步数
        guidance: true,         // 支持引导系数
        max_size_input: true,   // 需要用户输入尺寸最大值

        // 功能限制
        edit: false             // 不支持编辑模式（文生图专用）
    },

    // 默认参数
    defaultParams: {
        steps: PARAM_LIMITS.steps.default,
        guidance: PARAM_LIMITS.guidance.default,
        maxSize: PARAM_LIMITS.maxSize.default,
        negativePrompt: DEFAULT_NEGATIVE_PROMPT
    },

    // 参数限制（供UI使用）
    paramLimits: PARAM_LIMITS,

    /**
     * 构建请求载荷
     * @param {Object} options - 面板传入的标准选项
     * @returns {Object} - 魔搭API请求体
     */
    createPayload: (options) => {
        const {
            prompt,
            width,
            height,
            negativePrompt,
            steps,
            guidance,
            maxSize
        } = options;

        // 1. 尺寸限制处理
        const effectiveMaxSize = clamp(maxSize || PARAM_LIMITS.maxSize.default, PARAM_LIMITS.maxSize.min, PARAM_LIMITS.maxSize.max);
        const constrained = constrainSize(width, height, effectiveMaxSize);

        // 确保最小尺寸
        const finalWidth = Math.max(constrained.width, 64);
        const finalHeight = Math.max(constrained.height, 64);

        // 2. 参数裁剪
        const finalSteps = clamp(steps || PARAM_LIMITS.steps.default, PARAM_LIMITS.steps.min, PARAM_LIMITS.steps.max);
        const finalGuidance = clamp(guidance || PARAM_LIMITS.guidance.default, PARAM_LIMITS.guidance.min, PARAM_LIMITS.guidance.max);

        // 3. 构建载荷 - 始终包含negative_prompt
        const finalNegativePrompt = (negativePrompt && negativePrompt.trim())
            ? negativePrompt.trim()
            : DEFAULT_NEGATIVE_PROMPT;

        const payload = {
            model: "Tongyi-MAI/Z-Image-Turbo",
            prompt: prompt,
            size: `${finalWidth}x${finalHeight}`,
            steps: finalSteps,
            guidance: finalGuidance,
            negative_prompt: finalNegativePrompt
        };

        console.log(`[Z-Image-Turbo] Payload created: ${finalWidth}x${finalHeight}, steps=${finalSteps}, guidance=${finalGuidance}`);
        return payload;
    },

    /**
     * 执行生成请求
     * @param {Object} payload - createPayload 构建的请求体
     * @param {string} apiKey - 魔搭 SDK Token
     * @returns {Promise<Array<string>>} - 图片URL数组
     */
    generate: async (payload, apiKey) => {
        return await ModelScopeApi.sendRequest(payload, apiKey);
    }
};
