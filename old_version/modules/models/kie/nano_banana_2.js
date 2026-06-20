// modules/models/kie/nano_banana_2.js
const { KieApi } = require("../../api/kie.js");

// Nano Banana 2 支持的宽高比（不含 auto，UI 使用固定比例按钮）
const SUPPORTED_RATIOS = [
    '1:1',
    '1:4',
    '16:9',
    '1:8',
    '21:9',
    '2:3',
    '3:2',
    '3:4',
    '4:1',
    '4:3',
    '4:5',
    '5:4',
    '8:1',
    '9:16'
];

/**
 * 根据宽高计算最接近的预设比例
 * @param {number} width
 * @param {number} height
 * @returns {string}
 */
function findClosestRatio(width, height) {
    const currentRatio = width / height;

    const ratioValues = SUPPORTED_RATIOS.map((ratioStr) => {
        const [w, h] = ratioStr.split(':').map(Number);
        return { ratioStr, ratio: w / h };
    });

    let closest = ratioValues[0];
    let minDiff = Math.abs(closest.ratio - currentRatio);

    for (const item of ratioValues) {
        const diff = Math.abs(item.ratio - currentRatio);
        if (diff < minDiff) {
            minDiff = diff;
            closest = item;
        }
    }

    return closest.ratioStr;
}

module.exports = {
    id: "kie-nano-banana-2",
    name: "Nano Banana 2",
    provider: "KIE",
    providerId: "kie",

    capabilities: {
        auto_size: false,
        multi_image: false,
        feather: false,
        optimize_prompt: false,
        ref_images: true,
        maxRefImages: 13,
        maxRefImagesGenerate: 14,
        resolution: true,
        google_search: true,
        forceRatioLimit: true,
        edit: true,
        generate: true
    },

    supportedRatios: SUPPORTED_RATIOS,
    resolutionOptions: ['1K', '2K', '4K'],

    defaultParams: {
        resolution: '2K',
        googleSearch: false
    },

    /**
     * 构建请求载荷
     * @param {Object} options
     * @returns {Object}
     */
    createPayload: (options) => {
        const {
            prompt,
            width,
            height,
            referenceImages,
            selectionImage,
            isEditMode,
            resolution,
            googleSearch
        } = options;

        const aspectRatio = findClosestRatio(width, height);
        const refImages = referenceImages || [];

        const payload = {
            model: 'nano-banana-2',
            input: {
                prompt: prompt,
                aspect_ratio: aspectRatio,
                resolution: resolution || '2K',
                output_format: 'jpg',
                google_search: Boolean(googleSearch)
            }
        };

        const imagesToUpload = [...refImages];
        if (isEditMode && selectionImage) {
            imagesToUpload.unshift(selectionImage);
        }

        if (imagesToUpload.length > 0) {
            payload._imagesToUpload = imagesToUpload.slice(0, 14);
            payload.input.image_input = [];
        }

        console.log(`[KIE-NanoBanana2] Payload created: mode=${isEditMode ? 'edit' : 'generate'}, ratio=${aspectRatio}, resolution=${resolution || '2K'}, google_search=${Boolean(googleSearch)}, images=${imagesToUpload.length}`);
        return payload;
    },

    /**
     * 执行生成请求
     * @param {Object} payload
     * @param {string} apiKey
     * @returns {Promise<Array<string>>}
     */
    generate: async (payload, apiKey, isCancelled) => {
        return await KieApi.sendRequest(payload, apiKey, isCancelled);
    }
};
