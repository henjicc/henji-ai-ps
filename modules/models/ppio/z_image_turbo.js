// modules/models/ppio/z_image_turbo.js
const { PpioApi } = require("../../api/ppio.js");

// 尺寸范围限制 (API 文档: 256-1536)
const SIZE_LIMITS = {
    min: 256,
    max: 1536
};

/**
 * 智能缩放尺寸到 API 允许范围，保持原比例
 * @param {number} width - 原始宽度
 * @param {number} height - 原始高度
 * @returns {{ width: number, height: number }} - 缩放后的尺寸
 */
function constrainSize(width, height) {
    let w = width;
    let h = height;

    // 如果最大边超过上限，按比例缩小
    const maxDim = Math.max(w, h);
    if (maxDim > SIZE_LIMITS.max) {
        const scale = SIZE_LIMITS.max / maxDim;
        w = w * scale;
        h = h * scale;
    }

    // 如果最小边低于下限，按比例放大
    const minDim = Math.min(w, h);
    if (minDim < SIZE_LIMITS.min) {
        const scale = SIZE_LIMITS.min / minDim;
        w = w * scale;
        h = h * scale;
    }

    // 最终确保在范围内（边界情况）
    w = Math.round(Math.max(SIZE_LIMITS.min, Math.min(SIZE_LIMITS.max, w)));
    h = Math.round(Math.max(SIZE_LIMITS.min, Math.min(SIZE_LIMITS.max, h)));

    return { width: w, height: h };
}

module.exports = {
    id: "ppio-z-image-turbo",
    name: "Z-Image-Turbo",
    provider: "PPIO",
    providerId: "ppio",

    // 能力配置
    capabilities: {
        auto_size: false,          // 不需要 2K/4K 按钮
        multi_image: false,        // 单次生成一张
        feather: false,            // 羽化由客户端处理
        optimize_prompt: false,    // 不支持提示词优化
        ref_images: false,         // 不支持参考图（纯文生图）
        maxRefImages: 0,

        // 功能限制
        edit: false,               // 不支持编辑模式（纯文生图）
        generate: true             // 支持生成模式
    },

    // 默认参数
    defaultParams: {},

    /**
     * 构建请求载荷
     * @param {Object} options - 面板传入的标准选项
     * @returns {Object} - PPIO API 请求体
     */
    createPayload: (options) => {
        const { prompt, width, height } = options;

        // 智能缩放尺寸到 API 允许范围 (256-1536)，保持原比例
        const constrained = constrainSize(width, height);

        const payload = {
            prompt: prompt,
            size: `${constrained.width}*${constrained.height}`  // PPIO 使用 * 分隔符
        };

        console.log(`[PPIO-Z-Image] Payload created: ${constrained.width}*${constrained.height} (original: ${width}x${height})`);
        return payload;
    },

    /**
     * 执行生成请求
     * @param {Object} payload - createPayload 构建的请求体
     * @param {string} apiKey - PPIO API Key
     * @returns {Promise<Array<string>>} - 图片 URL 数组
     */
    generate: async (payload, apiKey) => {
        return await PpioApi.sendAsyncRequest(
            payload,
            apiKey,
            "https://api.ppinfra.com/v3/async/z-image-turbo"
        );
    }
};
