// modules/models/kie/gpt_image_1_5.js
const { KieApi } = require("../../api/kie.js");

// 支持的宽高比
const ASPECT_RATIOS = [
    { str: '1:1', ratio: 1 },
    { str: '2:3', ratio: 2 / 3 },
    { str: '3:2', ratio: 3 / 2 }
];

/**
 * 根据宽高计算最接近的预设比例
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
    console.log(`[GPT1.5] Calculated aspect ratio: ${width}x${height} -> ${closest.str}`);
    return closest.str;
}

module.exports = {
    id: "kie-gpt-image-1.5",
    name: "GPT Image 1.5",
    provider: "KIE",
    providerId: "kie",

    // 能力配置
    capabilities: {
        auto_size: false,          // 不使用 2K/4K 自动缩放
        multi_image: false,        // 单次生成一张
        feather: false,            // 无羽化
        optimize_prompt: false,    // 无提示词优化
        quality_ui: true,          // 使用 Quality UI (Medium/High)
        quality: true,             // 支持 quality 参数 (generate.js 会收集)

        // 参考图
        ref_images: true,          // Edit Tab 支持参考图
        ref_images_generate: false,// Generate Tab 不支持参考图 (T2I)

        // 限制
        maxRefImages: 15,          // Edit Tab: Max 16 input_urls. 选区占1个, 所以可上传 15.

        forceRatioLimit: true,     // 强制比例
        edit: true,
        generate: true
    },

    // 支持的比例
    supportedRatios: ['1:1', '2:3', '3:2'],

    // 默认参数
    defaultParams: {
        quality: 'medium'
    },

    /**
     * 构建请求载荷
     */
    createPayload: (options) => {
        const {
            prompt,
            width,
            height,
            referenceImages,
            images,
            quality,
            selectionImage,
            generatingMode
        } = options;

        const isEdit = generatingMode === 'edit';
        const refImages = referenceImages || images || [];
        const aspectRatio = findClosestAspectRatio(width, height);

        // Map UI quality ('basic'/'high') to API quality ('medium'/'high')
        // generate.js sends 'basic' for first option (2K/Medium), 'high' for second (4K/High)
        let apiQuality = 'medium';
        if (quality === 'high') {
            apiQuality = 'high';
        }

        const payload = {
            model: isEdit ? "gpt-image/1.5-image-to-image" : "gpt-image/1.5-text-to-image",
            input: {
                prompt: prompt,
                aspect_ratio: aspectRatio,
                quality: apiQuality
            }
        };

        if (isEdit) {
            // Edit Mode: Upload images (Selection + Refs)
            const imagesToUpload = [];
            if (selectionImage) {
                imagesToUpload.push(selectionImage);
            }
            if (refImages.length > 0) {
                imagesToUpload.push(...refImages);
            }

            if (imagesToUpload.length > 0) {
                payload._imagesToUpload = imagesToUpload;
                payload._uploadTargetField = 'input_urls'; // Upload to input_urls array
                payload.input.input_urls = []; // Placeholder
            }
        }

        console.log(`[GPT1.5] Payload: mode=${generatingMode}, quality=${apiQuality}, ratio=${aspectRatio}`);
        return payload;
    },

    /**
     * 执行生成请求
     */
    generate: async (payload, apiKey) => {
        return await KieApi.sendRequest(payload, apiKey);
    }
};
