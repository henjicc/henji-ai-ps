// modules/models/ppio/nano_banana_2.js
const { PpioApi } = require("../../api/ppio.js");
const { findClosestRatio } = require("../../panel/size_utils.js");

const GEN_ENDPOINT = "https://api.ppio.com/v3/gemini-3.1-flash-image-text-to-image";
const EDIT_ENDPOINT = "https://api.ppio.com/v3/gemini-3.1-flash-image-edit";

const SUPPORTED_RATIOS = [
    "1:1",
    "1:4",
    "1:8",
    "2:3",
    "3:2",
    "3:4",
    "4:1",
    "4:3",
    "4:5",
    "5:4",
    "8:1",
    "9:16",
    "16:9",
    "21:9"
];

const SIZE_PRESETS = [
    { label: "0.5K", value: 512 },
    { label: "1K", value: 1024 },
    { label: "2K", value: 2048 },
    { label: "4K", value: 4096 }
];

/**
 * 根据尺寸选择最接近的 size 档位
 * @param {number} width
 * @param {number} height
 * @returns {string} size，如 "1K"
 */
function pickSizePreset(width, height) {
    const maxDim = Math.max(width, height);
    let closest = SIZE_PRESETS[0];
    let minDiff = Math.abs(maxDim - closest.value);

    for (const preset of SIZE_PRESETS) {
        const diff = Math.abs(maxDim - preset.value);
        if (diff < minDiff) {
            minDiff = diff;
            closest = preset;
        }
    }

    return closest.label;
}

module.exports = {
    id: "ppio-nano-banana-2",
    name: "Nano Banana 2",
    provider: "PPIO",

    capabilities: {
        auto_size: true,            // 使用现有 2K/4K 自动缩放逻辑
        multi_image: false,         // 单次生成一张
        feather: false,             // 羽化由客户端处理
        optimize_prompt: false,     // 不支持提示词优化
        ref_images: true,           // 编辑模式支持参考图
        ref_images_generate: false, // 生成模式不支持参考图
        maxRefImages: 13,           // 编辑模式预留1张给选区，总计 <= 14
        forceRatioLimit: true,      // 强制使用比例限制
        useModelRatios: true,       // 仅本模型在 Generate Tab 自动规范比例时使用自身比例
        edit: true,
        generate: true
    },

    supportedRatios: SUPPORTED_RATIOS,

    defaultParams: {},

    /**
     * 构建请求载荷
     * @param {Object} options - 面板传入的标准选项
     * @returns {Object} - PPIO API 请求体
     */
    createPayload: (options) => {
        const {
            prompt,
            width,
            height,
            referenceImages,
            selectionImage,
            isEditMode
        } = options;

        const ratio = findClosestRatio(width, height, SUPPORTED_RATIOS);
        const aspectRatio = ratio ? ratio.ratioStr : "1:1";
        const size = pickSizePreset(width, height);

        const payload = {
            prompt: prompt,
            size: size,
            aspect_ratio: aspectRatio,
            _endpoint: isEditMode ? EDIT_ENDPOINT : GEN_ENDPOINT
        };

        if (isEditMode) {
            const refImages = referenceImages || [];
            const imagesToUpload = [...refImages];
            if (selectionImage) {
                imagesToUpload.unshift(selectionImage);
            }

            if (imagesToUpload.length > 0) {
                payload.image_base64s = imagesToUpload.slice(0, 14);
            }
        }

        return payload;
    },

    /**
     * 执行生成请求
     * @param {Object} payload - createPayload 构建的请求体
     * @param {string} apiKey - PPIO API Key
     * @returns {Promise<Array<string>>} - 图片 URL 数组
     */
    generate: async (payload, apiKey) => {
        const { _endpoint, ...requestPayload } = payload;
        return await PpioApi.sendRequest(requestPayload, apiKey, _endpoint || GEN_ENDPOINT);
    }
};
