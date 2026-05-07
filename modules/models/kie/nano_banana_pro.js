// modules/models/kie/nano_banana_pro.js
const { KieApi } = require("../../api/kie.js");

// 支持的宽高比
const ASPECT_RATIOS = [
    { str: '1:1', ratio: 1 },
    { str: '2:3', ratio: 2 / 3 },
    { str: '3:2', ratio: 3 / 2 },
    { str: '3:4', ratio: 3 / 4 },
    { str: '4:3', ratio: 4 / 3 },
    { str: '4:5', ratio: 4 / 5 },
    { str: '5:4', ratio: 5 / 4 },
    { str: '9:16', ratio: 9 / 16 },
    { str: '16:9', ratio: 16 / 9 },
    { str: '21:9', ratio: 21 / 9 }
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

    console.log(`[NanaBananaPro] Calculated aspect ratio: ${width}x${height} -> ${closest.str}`);
    return closest.str;
}

module.exports = {
    id: "kie-nano-banana-pro",
    name: "Nano Banana Pro",
    provider: "KIE",
    providerId: "kie",

    // 能力配置
    capabilities: {
        auto_size: false,          // 不使用现有的 2K/4K 自动缩放逻辑
        multi_image: false,        // 单次生成一张
        feather: false,            // 羽化由客户端处理
        optimize_prompt: false,    // 不支持提示词优化
        ref_images: true,          // 支持参考图
        maxRefImages: 7,           // 编辑模式下预留1张给选区，所以最多7张
        maxRefImagesGenerate: 8,   // 生成模式可以用满8张
        resolution: true,          // 支持分辨率选择（KIE 特有）
        forceRatioLimit: true,     // 强制使用比例限制
        edit: true,                // 支持编辑模式
        generate: true             // 支持生成模式
    },

    // 该模型支持的比例列表
    supportedRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'],

    // 默认参数
    defaultParams: {
        resolution: '2K'
    },

    /**
     * 构建请求载荷
     * @param {Object} options - 面板传入的标准选项
     * @returns {Object} - KIE API 请求体
     */
    createPayload: (options) => {
        const {
            prompt,
            width,
            height,
            referenceImages,
            selectionImage,
            isEditMode,
            resolution
        } = options;

        const refImages = referenceImages || [];

        // 1. 计算比例
        const aspectRatio = findClosestAspectRatio(width, height);

        // 2. 构建载荷
        const payload = {
            model: "nano-banana-pro",
            input: {
                prompt: prompt,
                aspect_ratio: aspectRatio,
                resolution: resolution || '2K',
                output_format: 'png'
            }
        };

        // 3. 处理输入图片
        const imagesToUpload = [...refImages];
        if (isEditMode && selectionImage) {
            // 编辑模式下，选区图片作为第一张输入图片
            imagesToUpload.unshift(selectionImage);
        }

        if (imagesToUpload.length > 0) {
            payload._imagesToUpload = imagesToUpload;
            payload.input.image_input = []; // 占位，上传后会被替换
        }

        console.log(`[NanaBananaPro] Payload created: ratio=${aspectRatio}, resolution=${resolution || '2K'}, images=${imagesToUpload.length}`);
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
