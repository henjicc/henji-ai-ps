// modules/models/kie/seedream_4_0.js
const { KieApi } = require("../../api/kie.js");

// Seedream 4.0 支持的比例
const SUPPORTED_RATIOS = ['1:1', '3:4', '2:3', '9:16', '4:3', '3:2', '16:9', '21:9'];

// 比例字符串到 API image_size 格式的映射
const RATIO_TO_IMAGE_SIZE = {
    '1:1': 'square_hd',
    '4:3': 'landscape_4_3',
    '3:4': 'portrait_4_3',
    '3:2': 'landscape_3_2',
    '2:3': 'portrait_3_2',
    '16:9': 'landscape_16_9',
    '9:16': 'portrait_16_9',
    '21:9': 'landscape_21_9'
};

/**
 * 根据宽高计算最接近的预设比例
 */
function findClosestRatio(width, height) {
    const currentRatio = width / height;

    const ratioValues = SUPPORTED_RATIOS.map(str => {
        const [w, h] = str.split(':').map(Number);
        return { str, ratio: w / h };
    });

    let closest = ratioValues[0];
    let minDiff = Math.abs(closest.ratio - currentRatio);

    for (const r of ratioValues) {
        const diff = Math.abs(r.ratio - currentRatio);
        if (diff < minDiff) {
            minDiff = diff;
            closest = r;
        }
    }

    return closest.str;
}

module.exports = {
    id: "kie-seedream-4-0",
    name: "Seedream 4.0",
    provider: "KIE",
    providerId: "kie",
    sortFamily: "seedream",
    sortVersion: "4.0",

    capabilities: {
        auto_size: false,
        multi_image: true,
        maxImages: 6,
        feather: false,
        optimize_prompt: false,
        ref_images: true,          // 支持参考图
        maxRefImages: 9,           // 编辑模式预留1张给选区
        maxRefImagesGenerate: 10,
        resolution: true,          // 1K/2K/4K
        forceRatioLimit: true,
        edit: true,
        generate: true
    },

    supportedRatios: SUPPORTED_RATIOS,

    defaultParams: {
        resolution: '2K'
    },

    createPayload: (options) => {
        const {
            prompt,
            width,
            height,
            referenceImages,
            selectionImage,
            isEditMode,
            resolution,
            quantity,
            quantityPrefix
        } = options;

        const refImages = referenceImages || [];
        const ratioStr = findClosestRatio(width, height);
        const imageSize = RATIO_TO_IMAGE_SIZE[ratioStr] || 'square_hd';

        console.log(`[Seedream4.0] Mode: ${isEditMode ? 'edit' : 'generate'}, Ratio: ${ratioStr} -> ${imageSize}`);

        // Handle prompt prefix for multi-image (like PPIO)
        let finalPrompt = prompt;
        if (quantity && quantity > 1 && quantityPrefix) {
            finalPrompt = quantityPrefix + prompt;
        }

        const payload = {
            model: isEditMode ? "bytedance/seedream-v4-edit" : "bytedance/seedream-v4-text-to-image",
            input: {
                prompt: finalPrompt,
                image_size: imageSize,
                image_resolution: resolution || '2K',
                max_images: quantity || 1
            },
            _uploadTargetField: 'image_urls' // 指定 KieApi 将图片 URL 填入 image_urls
        };

        const imagesToUpload = [...refImages];
        if (isEditMode && selectionImage) {
            // 编辑模式下，选区图片作为第一张输入图片
            imagesToUpload.unshift(selectionImage);
        }

        if (imagesToUpload.length > 0) {
            payload._imagesToUpload = imagesToUpload;
            payload.input.image_urls = []; // 占位
        }

        return payload;
    },

    generate: async (payload, apiKey, isCancelled) => {
        return await KieApi.sendRequest(payload, apiKey, isCancelled);
    }
};
