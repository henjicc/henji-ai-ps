// modules/models/grsai/gpt_image_15.js
// Grsai GPT Image 1.5 模型定义

const { GrsaiApi } = require("../../api/grsai.js");

// 支持的宽高比（限制比较严格）
const SUPPORTED_RATIOS = ['1:1', '3:2', '2:3'];

// Model 变体配置
const MODEL_VARIANTS = {
    'gpt-image-1.5': { label: 'GPT Image 1.5' },
    'sora-image': { label: 'Sora Image' }
};

/**
 * 根据宽高计算最接近的预设比例
 * @param {number} width - 宽度
 * @param {number} height - 高度
 * @returns {string} - 比例字符串，如 "1:1"
 */
function findClosestAspectRatio(width, height) {
    const currentRatio = width / height;

    const ratioValues = {
        '1:1': 1,
        '3:2': 3 / 2,
        '2:3': 2 / 3
    };

    let closest = '1:1';
    let minDiff = Math.abs(ratioValues['1:1'] - currentRatio);

    for (const [ratioStr, ratioVal] of Object.entries(ratioValues)) {
        const diff = Math.abs(ratioVal - currentRatio);
        if (diff < minDiff) {
            minDiff = diff;
            closest = ratioStr;
        }
    }

    console.log(`[Grsai GPT] Calculated aspect ratio: ${width}x${height} -> ${closest}`);
    return closest;
}

module.exports = {
    id: "grsai-gpt-image-15",
    name: "GPT Image 1.5",
    provider: "Grsai",
    providerId: "grsai",
    sortFamily: "GPT Image",
    sortVersion: "1.5",

    // 能力配置
    capabilities: {
        auto_size: false,          // 不使用现有的 2K/4K 自动缩放逻辑
        multi_image: true,         // 支持批量生成（variants）
        maxMultiImage: 2,          // 最多 2 张
        feather: false,            // 羽化由客户端处理
        optimize_prompt: false,    // 不支持提示词优化
        ref_images: true,          // 支持参考图
        maxRefImages: 8,           // 最大参考图数量
        maxRefImagesGenerate: 8,   // 生成模式参考图数量
        grsai_gpt_version: true,   // Grsai GPT 特有：版本选择器
        forceRatioLimit: true,     // 强制使用比例限制
        edit: true,                // 支持编辑模式
        generate: true             // 支持生成模式
    },

    // 该模型支持的比例列表（比较严格）
    supportedRatios: SUPPORTED_RATIOS,

    // Model 变体配置（供 UI 使用）
    modelVariants: MODEL_VARIANTS,

    // 默认参数
    defaultParams: {
        grsaiGptVersion: 'gpt-image-1.5'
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
            quantity,
            grsaiGptVersion
        } = options;

        const refImages = referenceImages || [];
        const modelName = grsaiGptVersion || 'gpt-image-1.5';

        // 1. 计算比例
        const size = findClosestAspectRatio(width, height);

        // 2. 构建载荷
        const payload = {
            model: modelName,
            prompt: prompt,
            size: size
        };

        // 3. 处理批量生成（variants）
        const variants = Math.min(quantity || 1, 2); // 最大 2
        if (variants > 1) {
            payload.variants = variants;
        }

        // 4. 处理输入图片（使用 base64 格式）
        const imagesToUpload = [...refImages];
        if (isEditMode && selectionImage) {
            // 编辑模式下，选区图片作为第一张输入图片
            imagesToUpload.unshift(selectionImage);
        }

        if (imagesToUpload.length > 0) {
            // urls 字段可以直接接收 base64
            payload.urls = imagesToUpload;
        }

        console.log(`[Grsai GPT] Payload created: model=${modelName}, size=${size}, variants=${variants}, images=${imagesToUpload.length}`);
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
        return await GrsaiApi.sendCompletionsRequest(payload, apiKey, isCancelled);
    }
};
