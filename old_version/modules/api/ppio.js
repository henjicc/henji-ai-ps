// modules/api/ppio.js
const { truncateBase64ForLog } = require("../utils.js");

const ASYNC_TASK_ENDPOINT = 'https://api.ppinfra.com/v3/async/task-result';
const POLL_INTERVAL_INITIAL = 2000; // 前30秒每2秒
const POLL_INTERVAL_LATER = 5000;   // 之后每5秒
const INITIAL_POLL_DURATION = 30000; // 30秒
const MAX_POLL_ATTEMPTS = 120;       // 最多轮询120次（约10分钟）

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
        console.log("[PPIO] Request Payload:", JSON.stringify(truncateBase64ForLog(payload)));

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

        // Check for direct "image_urls" array (e.g. Gemini 3.1 Flash)
        if (data.image_urls) {
            return Array.isArray(data.image_urls) ? data.image_urls : [data.image_urls];
        }

        throw new Error("Unknown response format from PPIO");
    }

    /**
     * 轮询任务结果
     * @param {string} taskId - 任务 ID
     * @param {string} apiKey - API Key
     * @returns {Promise<string[]>} - 结果图片 URL 数组
     */
    static async pollTaskResult(taskId, apiKey) {
        console.log(`[PPIO] Polling task: ${taskId}`);
        const startTime = Date.now();

        for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
            // 根据已轮询时间决定间隔
            const elapsed = Date.now() - startTime;
            const interval = elapsed < INITIAL_POLL_DURATION
                ? POLL_INTERVAL_INITIAL
                : POLL_INTERVAL_LATER;

            await this.sleep(interval);

            const response = await fetch(
                `${ASYNC_TASK_ENDPOINT}?task_id=${encodeURIComponent(taskId)}`,
                {
                    method: 'GET',
                    headers: {
                        'Authorization': `Bearer ${apiKey}`,
                        'Content-Type': 'application/json'
                    }
                }
            );

            if (!response.ok) {
                let errorMsg = `Poll error ${response.status}`;
                try {
                    const errText = await response.text();
                    errorMsg += `: ${errText}`;
                } catch (e) { }
                throw new Error(errorMsg);
            }

            const data = await response.json();
            const status = data.task?.status;
            console.log(`[PPIO] Poll attempt ${attempt + 1}: status = ${status}`);

            if (status === 'TASK_STATUS_SUCCEED') {
                // 解析结果
                if (data.images && data.images.length > 0) {
                    const urls = data.images.map(img => img.image_url);
                    console.log(`[PPIO] Task completed, got ${urls.length} image(s)`);
                    return urls;
                }
                throw new Error('Task succeeded but no images in response');
            }

            if (status === 'TASK_STATUS_FAILED') {
                const reason = data.task?.reason || 'Unknown error';
                throw new Error(`Generation failed: ${reason}`);
            }

            // TASK_STATUS_QUEUED, TASK_STATUS_PROCESSING 继续轮询
        }

        throw new Error('Task timeout: exceeded maximum poll attempts');
    }

    /**
     * 发送异步请求并等待结果
     * @param {Object} payload - 请求载荷
     * @param {string} apiKey - API Key
     * @param {string} endpoint - API Endpoint URL
     * @returns {Promise<string[]>} - 结果图片 URL 数组
     */
    static async sendAsyncRequest(payload, apiKey, endpoint) {
        if (!apiKey) {
            throw new Error("API Key is missing for PPIO provider");
        }
        if (!endpoint) {
            throw new Error("API Endpoint is missing for PPIO provider");
        }

        console.log(`[PPIO] Sending async request to ${endpoint}...`);
        console.log("[PPIO] Request Payload:", JSON.stringify(truncateBase64ForLog(payload)));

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

        if (!data.task_id) {
            throw new Error("No task_id in response");
        }

        // 轮询结果
        return await this.pollTaskResult(data.task_id, apiKey);
    }

    /**
     * 延迟函数
     * @param {number} ms - 毫秒数
     */
    static sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

module.exports = { PpioApi };
