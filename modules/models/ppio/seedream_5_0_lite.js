// modules/models/ppio/seedream_5_0_lite.js
const { PpioApi } = require("../../api/ppio.js");
const { clampToMaxPixels } = require("../../panel/size_utils.js");

// 最大像素限制：10404496 (~3072x3072)
const MAX_PIXELS = 10404496;

module.exports = {
    id: "seedream-5.0-lite",
    name: "Seedream 5.0 Lite",
    provider: "PPIO",
    sortFamily: "seedream",
    sortVersion: "5.0-lite",
    // Capabilities define what UI controls to show/enable
    capabilities: {
        auto_size: true,   // Supports auto size adjustment (2K/4K)
        multi_image: true, // Supports generating multiple images
        feather: false,    // Does not implement feathering (or handled by client-side fallback)
        optimize_prompt: true, // Supports prompt optimization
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
        const { prompt, width, height, watermark, optimizePrompt, quantity, quantityPrefix, referenceImages, selectionImage, isEditMode } = options;
        const refImages = referenceImages || [];

        // 1. Handle prompt prefix for multi-image
        let finalPrompt = prompt;
        if (quantity && quantity > 1 && quantityPrefix) {
            finalPrompt = quantityPrefix + prompt;
        }

        // 确保尺寸不超过最大像素限制
        const clamped = clampToMaxPixels(width, height, MAX_PIXELS);

        // 2. Base payload
        const payload = {
            prompt: finalPrompt,
            size: `${clamped.width}x${clamped.height}`,
            watermark: watermark ?? false
        };

        // 3. Multi-image generation options
        if (quantity && quantity > 1) {
            payload.sequential_image_generation = "auto";
            payload.sequential_image_generation_options = {
                max_images: quantity
            };
        } else {
            payload.sequential_image_generation = "disabled";
        }

        // 4. Prompt optimization
        if (optimizePrompt && optimizePrompt !== 'disabled') {
            payload.optimize_prompt_options = {
                mode: optimizePrompt
            };
        }

        // 5. Reference images adapter
        // 将 selectionImage 和 refImages 合并 (Edit Tab)
        const allImages = [...refImages];
        if (isEditMode && selectionImage) {
            allImages.unshift(selectionImage);
        }
        if (allImages.length > 0) {
            payload.image = allImages;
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
        return await PpioApi.sendRequest(payload, apiKey, "https://api.ppio.com/v3/seedream-5.0-lite");
    }
};
