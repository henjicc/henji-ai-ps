// modules/api/ppio.js

class PpioApi {
    /**
     * Send a prepared payload to PPIO API
     * @param {Object} payload - Full request body
     * @param {string} apiKey - API Key
     * @param {string} endpoint - API Endpoint URL
     * @returns {Promise<Array<string>>} - Array of image URLs
     */
    static async sendRequest(payload, apiKey, endpoint) {
        if (!apiKey) {
            throw new Error("API Key is missing for PPIO provider");
        }
        if (!endpoint) {
            throw new Error("API Endpoint is missing for PPIO provider");
        }

        console.log(`Sending request to PPIO (${endpoint})...`);
        // Log payload structure safely
        const logPayload = JSON.parse(JSON.stringify(payload));
        if (logPayload.image) {
            logPayload.image = logPayload.image.map(img => {
                if (typeof img === 'string' && img.length > 100) {
                    return img.substring(0, 50) + "...[Base64 Truncated]...";
                }
                return img;
            });
        }
        console.log("[PPIO] Request Payload:", JSON.stringify(logPayload));

        const response = await fetch(endpoint, {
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
        console.log("[PPIO] Response Data:", JSON.stringify(data));

        if (data.task_id) {
            // Task-based result (if applicable, currently synchronous return assumed for Seedream ?)
            if (data.output && data.output.image_url) {
                // Ensure array
                return Array.isArray(data.output.image_url)
                    ? data.output.image_url
                    : [data.output.image_url];
            }
        }

        // Fallback or specific parsing for direct return
        if (data.output && data.output.image_url) {
            return Array.isArray(data.output.image_url)
                ? data.output.image_url
                : [data.output.image_url];
        }

        // Check for direct "images" array (e.g. from sequential generation or certain API versions)
        if (data.images && Array.isArray(data.images)) {
            return data.images;
        }

        throw new Error("Unknown response format from PPIO");
    }
}

module.exports = { PpioApi };
