// modules/models/grsai/gpt_image_2.js
// Grsai GPT Image 2 模型定义

const { GrsaiApi } = require("../../api/grsai.js");

const ASPECT_RATIOS = [
    { str: "1:1", ratio: 1 },
    { str: "3:2", ratio: 3 / 2 },
    { str: "2:3", ratio: 2 / 3 },
    { str: "16:9", ratio: 16 / 9 },
    { str: "9:16", ratio: 9 / 16 },
    { str: "5:4", ratio: 5 / 4 },
    { str: "4:5", ratio: 4 / 5 },
    { str: "4:3", ratio: 4 / 3 },
    { str: "3:4", ratio: 3 / 4 },
    { str: "21:9", ratio: 21 / 9 },
    { str: "9:21", ratio: 9 / 21 },
    { str: "2:1", ratio: 2 / 1 },
    { str: "1:2", ratio: 1 / 2 }
];

const GPT_IMAGE_2_PIXEL_RATIOS = {
    "1:1": "1024x1024",
    "16:9": "1672x941",
    "9:16": "941x1672",
    "4:3": "1443x1090",
    "3:4": "1090x1443",
    "3:2": "1536x1024",
    "2:3": "1024x1536",
    "5:4": "1408x1120",
    "4:5": "1120x1408",
    "21:9": "1920x832",
    "9:21": "832x1920",
    "2:1": "1792x896",
    "1:2": "896x1792"
};

const GPT_IMAGE_2_VIP_PIXEL_RATIOS = {
    "2K": {
        "1:1": "2048x2048",
        "16:9": "2048x1152",
        "9:16": "1152x2048",
        "4:3": "2304x1728",
        "3:4": "1728x2304",
        "3:2": "2048x1360",
        "2:3": "1360x2048",
        "5:4": "2240x1792",
        "4:5": "1792x2240",
        "21:9": "2048x880",
        "9:21": "880x2048",
        "2:1": "2048x1024",
        "1:2": "1024x2048"
    },
    "4K": {
        "1:1": "2880x2880",
        "16:9": "3840x2160",
        "9:16": "2160x3840",
        "4:3": "3264x2448",
        "3:4": "2448x3264",
        "3:2": "3504x2336",
        "2:3": "2336x3504",
        "5:4": "3200x2560",
        "4:5": "2560x3200",
        "21:9": "3840x1648",
        "9:21": "1648x3840",
        "2:1": "3840x1920",
        "1:2": "1920x3840"
    }
};

function findClosestAspectRatio(width, height) {
    const currentRatio = width / height;
    let closest = ASPECT_RATIOS[0];
    let minDiff = Math.abs(closest.ratio - currentRatio);

    for (const aspectRatio of ASPECT_RATIOS) {
        const diff = Math.abs(aspectRatio.ratio - currentRatio);
        if (diff < minDiff) {
            minDiff = diff;
            closest = aspectRatio;
        }
    }

    console.log(`[Grsai GPT2] Calculated aspect ratio: ${width}x${height} -> ${closest.str}`);
    return closest.str;
}

function normalizeResolution(resolution) {
    if (resolution === "1K" || resolution === "4K") {
        return resolution;
    }
    return "2K";
}

function getModelForResolution(resolution) {
    return resolution === "1K" ? "gpt-image-2" : "gpt-image-2-vip";
}

function getAspectRatioValue(width, height, resolution, modelName) {
    const aspectRatio = findClosestAspectRatio(width, height);

    if (modelName === "gpt-image-2") {
        const pixelValue = GPT_IMAGE_2_PIXEL_RATIOS[aspectRatio];
        return pixelValue || aspectRatio;
    }

    const pixelValue = GPT_IMAGE_2_VIP_PIXEL_RATIOS[resolution]?.[aspectRatio];

    if (!pixelValue) {
        throw new Error(`Unsupported aspect ratio for ${modelName} ${resolution}: ${aspectRatio}`);
    }

    return pixelValue;
}

module.exports = {
    id: "grsai-gpt-image-2",
    name: "GPT Image 2",
    provider: "Grsai",
    providerId: "grsai",
    sortFamily: "GPT Image",
    sortVersion: "2",

    capabilities: {
        auto_size: false,
        multi_image: false,
        feather: false,
        optimize_prompt: false,
        ref_images: true,
        maxRefImages: 7,
        maxRefImagesGenerate: 8,
        resolution: true,
        quality_select: true,
        forceRatioLimit: true,
        useModelRatios: true,
        edit: true,
        generate: true
    },

    supportedRatios: ASPECT_RATIOS.map((aspectRatio) => aspectRatio.str),
    resolutionOptions: ["1K", "2K", "4K"],

    defaultParams: {
        resolution: "2K",
        quality: "auto"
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
            quality
        } = options;

        const normalizedResolution = normalizeResolution(resolution);
        const modelName = getModelForResolution(normalizedResolution);
        const aspectRatio = getAspectRatioValue(width, height, normalizedResolution, modelName);
        const imagesToUpload = referenceImages ? [...referenceImages] : [];

        if (isEditMode && selectionImage) {
            imagesToUpload.unshift(selectionImage);
        }

        const payload = {
            model: modelName,
            prompt: prompt,
            aspectRatio: aspectRatio,
            quality: quality || "auto"
        };

        if (imagesToUpload.length > 0) {
            payload.images = imagesToUpload;
        }

        console.log(
            `[Grsai GPT2] Payload created: model=${payload.model}, resolution=${normalizedResolution}, aspectRatio=${aspectRatio}, images=${imagesToUpload.length}`
        );

        return payload;
    },

    generate: async (payload, apiKey, isCancelled) => {
        return await GrsaiApi.sendGenerateRequest(payload, apiKey, isCancelled);
    }
};
