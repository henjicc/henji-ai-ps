// modules/models/ppio/seedream_4_0.js
const { PpioApi } = require("../../api/ppio.js");
const { clampToMaxPixels } = require("../../panel/size_utils.js");

// 最大像素限制：16777216 (4096x4096)
const MAX_PIXELS = 16777216;

module.exports = {
    id: "seedream-4.0",
    name: "Seedream 4.0",
    provider: "PPIO",
    sortFamily: "seedream",
    sortVersion: "4.0",
    // Capabilities define what UI controls to show/enable
    capabilities: {
        auto_size: true,   // Supports auto size adjustment (1K/2K/4K)
        multi_image: true, // Supports generating multiple images
        feather: false,    // Does not implement feathering
        optimize_prompt: false, // Does not support prompt optimization
        maxRefImages: 7,   // Maximum reference images (excluding selection, so 7+1=8)
        maxRefImagesGenerate: 8,   // Generate Tab allows full 8
        ref_images: true   // Supports reference images
    },
    // Default values for parameters
    defaultParams: {
        quantity: 1
    },

    /**
     * constructPayload: Adapt standard panel options to provider-specific payload
     * @param {Object} options - Standard options from panel (width, height, prompt, etc.)
     * @returns {Object} - Payload ready for API connection
     */
    createPayload: (options) => {
        const { prompt, width, height, watermark, quantity, referenceImages, selectionImage, isEditMode, quantityPrefix } = options;
        const refImages = referenceImages || [];

        // Handle prompt prefix for multi-image
        let finalPrompt = prompt;
        if (quantity && quantity > 1 && quantityPrefix) {
            finalPrompt = quantityPrefix + prompt;
        }

        // 确保尺寸不超过最大像素限制
        const clamped = clampToMaxPixels(width, height, MAX_PIXELS);

        // Base payload
        const payload = {
            prompt: finalPrompt,
            size: `${clamped.width}x${clamped.height}`,
            watermark: watermark ?? true
        };

        // Multi-image generation options
        if (quantity && quantity > 1) {
            payload.sequential_image_generation = "auto";
            payload.max_images = quantity;
        } else {
            payload.sequential_image_generation = "disabled";
        }

        // Reference images adapter
        // 将 selectionImage 和 refImages 合并 (Edit Tab)
        const allImages = [...refImages];
        if (isEditMode && selectionImage) {
            allImages.unshift(selectionImage);
        }
        if (allImages.length > 0) {
            payload.images = allImages;
        }

        return payload;
    },


    /**
     * Execute the generation request
     * @param {Object} payload - The request payload created above
     * @param {string} apiKey - The provider API key
     * @returns {Promise<Array<string>>} - Array of image URLs/Base64
     */
    generate: async (payload, apiKey) => {
        return await PpioApi.sendRequest(payload, apiKey, "https://api.ppinfra.com/v3/seedream-4.0");
    }
};
