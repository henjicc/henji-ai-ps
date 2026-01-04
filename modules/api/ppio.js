// modules/api/ppio.js
const { ApiProvider } = require("./base.js");

const API_ENDPOINT = "https://api.ppinfra.com/v3/seedream-4.5";

class PpioApi extends ApiProvider {
    constructor() {
        super({
            name: "PPIO",
            id: "ppio"
        });
    }

    async generate(options) {
        const { apiKey, prompt, width, height, images, watermark, optimizePrompt, quantity, quantityPrefix } = options;

        if (!apiKey) {
            throw new Error("API Key is missing for PPIO provider");
        }

        // 处理多图生成的提示词前缀
        let finalPrompt = prompt;
        if (quantity && quantity > 1 && quantityPrefix) {
            finalPrompt = quantityPrefix + prompt;
        }

        // 构建请求体
        const payload = {
            prompt: finalPrompt,
            size: `${width}x${height}`,
            watermark: watermark ?? false
        };

        // 多图生成 (sequential_image_generation)
        if (quantity && quantity > 1) {
            payload.sequential_image_generation = "auto";
            payload.sequential_image_generation_options = {
                max_images: quantity
            };
        } else {
            payload.sequential_image_generation = "disabled";
        }

        // 提示词优化
        if (optimizePrompt && optimizePrompt !== 'disabled') {
            payload.optimize_prompt_options = {
                mode: optimizePrompt
            };
        }

        // 添加参考图 - API expects array of strings (URL or base64 data URL)
        if (images && images.length > 0) {
            payload.image = images.map(imgData => {
                // Return as-is: should be URL or data:image/xxx;base64,xxx string
                return imgData;
            });
        }

        console.log("Sending request to PPIO...");
        console.log("PPIO Endpoint:", API_ENDPOINT);

        // Log options keys and masked sensitive info
        const logOptions = { ...options };
        if (logOptions.apiKey) logOptions.apiKey = "***MASKED***";
        if (Array.isArray(logOptions.images)) {
            logOptions.images = `[${logOptions.images.length} images]`;
        }
        console.log("PPIO Request Options:", JSON.stringify(logOptions));

        // Log payload structure
        const logPayload = JSON.parse(JSON.stringify(payload));
        if (logPayload.image) {
            logPayload.image = logPayload.image.map(img => {
                if (typeof img === 'string' && img.length > 100) {
                    return img.substring(0, 50) + "...[Base64 Truncated]...";
                }
                return img.binary_data ? { ...img, binary_data: "Base64 data..." } : img;
            });
        }
        console.log("PPIO Request Payload:", JSON.stringify(logPayload));
        const response = await fetch(API_ENDPOINT, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${apiKey}`
            },
            body: JSON.stringify(payload)
        });

        if (!response.ok) {
            let errorMsg = `API Error ${response.status}`;
            try {
                const errText = await response.text();
                errorMsg += `: ${errText}`;
            } catch (e) { }
            throw new Error(errorMsg);
        }

        const data = await response.json();
        console.log("PPIO Response Data:", JSON.stringify(data));

        if (!data.images || !Array.isArray(data.images)) {
            throw new Error("Invalid response format: 'images' array missing");
        }

        return data.images.map(img => {
            if (typeof img === 'string') return img;
            return img.url;
        });
    }
}

module.exports = { PpioApi };
