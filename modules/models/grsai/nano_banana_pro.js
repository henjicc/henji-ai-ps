// modules/models/grsai/nano_banana_pro.js
// Grsai Nano Banana Pro 模型定义

const { GrsaiApi } = require("../../api/grsai.js");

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
 * Model 变体配置
 * resolutions: 支持的分辨率列表，null 表示不支持分辨率选择（不传 imageSize 参数）
 * default: 默认分辨率
 */
const MODEL_VARIANTS = {
    'nano-banana-fast': { resolutions: null, label: 'Nano Banana Fast' },
    'nano-banana': { resolutions: null, label: 'Nano Banana' },
    'nano-banana-pro': { resolutions: ['1K', '2K', '4K'], default: '2K', label: 'Nano Banana Pro' },
    'nano-banana-pro-vt': { resolutions: ['1K', '2K', '4K'], default: '2K', label: 'Nano Banana Pro VT' },
    'nano-banana-pro-cl': { resolutions: ['1K', '2K', '4K'], default: '2K', label: 'Nano Banana Pro CL' },
    'nano-banana-pro-vip': { resolutions: ['1K', '2K'], default: '2K', label: 'Nano Banana Pro VIP' },
    'nano-banana-pro-4k-vip': { resolutions: ['4K'], default: '4K', label: 'Nano Banana Pro 4K VIP' }
};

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

    console.log(`[Grsai] Calculated aspect ratio: ${width}x${height} -> ${closest.str}`);
    return closest.str;
}

module.exports = {
    id: "grsai-nano-banana-pro",
    name: "Nano Banana Pro",
    provider: "Grsai",
    providerId: "grsai",

    // 能力配置
    capabilities: {
        auto_size: false,          // 不使用现有的 2K/4K 自动缩放逻辑
        multi_image: false,        // 单次生成一张
        feather: false,            // 羽化由客户端处理
        optimize_prompt: false,    // 不支持提示词优化
        ref_images: true,          // 支持参考图
        maxRefImages: 7,           // 编辑模式下预留1张给选区
        maxRefImagesGenerate: 8,   // 生成模式可以用满8张
        grsai_model_selector: true,// Grsai 特有：模型变体选择器
        grsai_resolution: true,    // Grsai 特有：动态分辨率选择
        forceRatioLimit: true,     // 强制使用比例限制
        edit: true,                // 支持编辑模式
        generate: true             // 支持生成模式
    },

    // 该模型支持的比例列表
    supportedRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'],

    // Model 变体配置（供 UI 使用）
    modelVariants: MODEL_VARIANTS,

    // 默认参数
    defaultParams: {
        grsaiModel: 'nano-banana-pro',
        grsaiResolution: '2K'
    },

    /**
     * 构建请求载荷
     * @param {Object} options - 面板传入的标准选项
     * @returns {Object} - Grsai API 请求体
     */
    createPayload: (options) => {
        const {
            prompt,
            width,
            height,
            referenceImages,
            selectionImage,
            isEditMode,
            grsaiModel,
            grsaiResolution
        } = options;

        const refImages = referenceImages || [];
        const modelName = grsaiModel || 'nano-banana-pro';
        const variant = MODEL_VARIANTS[modelName];

        // 1. 计算比例
        const aspectRatio = findClosestAspectRatio(width, height);

        // 2. 构建载荷
        const payload = {
            model: modelName,
            prompt: prompt,
            aspectRatio: aspectRatio
        };

        // 3. 处理分辨率（仅当模型支持时才添加）
        if (variant && variant.resolutions) {
            // 使用用户选择的分辨率，或模型默认值
            payload.imageSize = grsaiResolution || variant.default || '2K';
            console.log(`[Grsai] Using resolution: ${payload.imageSize}`);
        } else {
            console.log(`[Grsai] Model ${modelName} does not support resolution selection`);
        }

        // 4. 处理输入图片（使用 base64 格式）
        const imagesToUpload = [...refImages];
        if (isEditMode && selectionImage) {
            // 编辑模式下，选区图片作为第一张输入图片
            imagesToUpload.unshift(selectionImage);
        }

        if (imagesToUpload.length > 0) {
            // Grsai API 的 urls 字段可以直接接收 base64
            payload.urls = imagesToUpload;
        }

        console.log(`[Grsai] Payload created: model=${modelName}, ratio=${aspectRatio}, images=${imagesToUpload.length}`);
        return payload;
    },

    /**
     * 执行生成请求
     * @param {Object} payload - createPayload 构建的请求体
     * @param {string} apiKey - Grsai API Key
     * @param {Function} [isCancelled] - 可选的取消检查回调
     * @returns {Promise<Array<string>>} - 图片 URL 数组
     */
    generate: async (payload, apiKey, isCancelled) => {
        return await GrsaiApi.sendRequest(payload, apiKey, isCancelled);
    }
};
