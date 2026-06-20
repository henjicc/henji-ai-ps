const { KieApi } = require("../../api/kie.js");

// Seedream 5.0 Lite 支持的比例
const SUPPORTED_RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '21:9'];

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
    id: "kie-seedream-5-0-lite",
    name: "Seedream 5.0 Lite",
    provider: "KIE",
    providerId: "kie",
    sortFamily: "seedream",
    sortVersion: "5.0-lite",

    capabilities: {
        auto_size: false,
        multi_image: false,
        feather: false,
        optimize_prompt: false,
        ref_images: true,
        ref_images_generate: false,
        maxRefImages: 13,          // 编辑模式预留1张给选区
        maxRefImagesGenerate: 14,  // 文档上限 14
        quality: true,             // basic/high
        forceRatioLimit: true,
        edit: true,
        generate: true
    },

    supportedRatios: SUPPORTED_RATIOS,

    defaultParams: {
        quality: 'basic'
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
            quality
        } = options;

        const aspectRatio = findClosestRatio(width, height);
        const refImages = referenceImages || [];

        const payload = {
            model: isEditMode
                ? "seedream/5-lite-image-to-image"
                : "seedream/5-lite-text-to-image",
            input: {
                prompt: prompt,
                aspect_ratio: aspectRatio,
                quality: quality || 'basic'
            }
        };

        if (isEditMode) {
            const imagesToUpload = [];

            if (selectionImage) {
                imagesToUpload.push(selectionImage);
            }
            if (refImages.length > 0) {
                imagesToUpload.push(...refImages);
            }

            if (imagesToUpload.length > 0) {
                payload._imagesToUpload = imagesToUpload.slice(0, 14);
                payload._uploadTargetField = 'image_urls';
                payload.input.image_urls = [];
            }
        }

        const imageCount = Array.isArray(payload._imagesToUpload) ? payload._imagesToUpload.length : 0;
        console.log(`[KIE-Seedream5Lite] Payload created: mode=${isEditMode ? 'edit' : 'generate'}, ratio=${aspectRatio}, quality=${quality || 'basic'}, images=${imageCount}`);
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
