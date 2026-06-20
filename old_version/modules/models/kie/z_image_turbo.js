// modules/models/kie/z_image_turbo.js
const { KieApi } = require("../../api/kie.js");

// KIE Z-Image 支持的宽高比 (比魔搭版少很多)
const ASPECT_RATIOS = [
    { str: '1:1', ratio: 1 },
    { str: '4:3', ratio: 4 / 3 },
    { str: '3:4', ratio: 3 / 4 },
    { str: '16:9', ratio: 16 / 9 },
    { str: '9:16', ratio: 9 / 16 }
];

/**
 * 根据宽高计算最接近的预设比例
 * @param {number} width - 宽度
 * @param {number} height - 高度
 * @returns {string} - 比例字符串，如 "16:9"
 */
function findClosestAspectRatio(width, height) {
    const currentRatio = width / height;

    let closest = ASPECT_RATIOS[0];
    let minDiff = Math.abs(closest.ratio - currentRatio);

    for (const ar of ASPECT_RATIOS) {
        const diff = Math.abs(ar.ratio - currentRatio);
        if (diff < minDiff) {
            minDiff = diff;
            closest = ar;
        }
    }

    console.log(`[KIE-Z-Image] Calculated aspect ratio: ${width}x${height} -> ${closest.str}`);
    return closest.str;
}

module.exports = {
    id: "kie-z-image-turbo",
    name: "Z-Image-Turbo",
    provider: "KIE",
    providerId: "kie",

    // 能力配置
    capabilities: {
        auto_size: false,          // 不使用现有的 2K/4K 自动缩放逻辑
        multi_image: false,        // 单次生成一张
        feather: false,            // 羽化由客户端处理
        optimize_prompt: false,    // 不支持提示词优化
        ref_images: false,         // 不支持参考图（纯文生图）
        maxRefImages: 0,
        forceRatioLimit: true,     // 强制使用比例限制（只支持5种比例）

        // 功能限制
        edit: false,               // 不支持编辑模式（纯文生图）
        generate: true             // 支持生成模式
    },

    // 该模型支持的比例列表
    supportedRatios: ['1:1', '4:3', '3:4', '16:9', '9:16'],

    // 默认参数
    defaultParams: {},

    /**
     * 构建请求载荷
     * @param {Object} options - 面板传入的标准选项
     * @returns {Object} - KIE API 请求体
     */
    createPayload: (options) => {
        const {
            prompt,
            width,
            height
        } = options;

        // 计算最接近的支持比例
        const aspectRatio = findClosestAspectRatio(width, height);

        // 构建载荷
        const payload = {
            model: "z-image",
            input: {
                prompt: prompt,
                aspect_ratio: aspectRatio
            }
        };

        console.log(`[KIE-Z-Image] Payload created: ratio=${aspectRatio}`);
        return payload;
    },

    /**
     * 执行生成请求
     * @param {Object} payload - createPayload 构建的请求体
     * @param {string} apiKey - KIE API Key
     * @returns {Promise<Array<string>>} - 图片 URL 数组
     */
    generate: async (payload, apiKey, isCancelled) => {
        return await KieApi.sendRequest(payload, apiKey, isCancelled);
    }
};
