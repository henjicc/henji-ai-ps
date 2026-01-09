// modules/api/grsai.js
// Grsai API 适配器

const { truncateBase64ForLog } = require("../utils.js");

const API_BASE_URL = 'https://grsai.dakka.com.cn';
const POLL_INTERVAL = 2000;  // 2秒轮询间隔
const MAX_POLL_ATTEMPTS = 180; // 最多轮询180次（约6分钟）

class GrsaiApi {
    /**
     * 发送绘画请求（使用轮询模式）
     * @param {Object} payload - 请求载荷
     * @param {string} apiKey - API Key
     * @param {Function} [isCancelled] - 可选的取消检查回调，返回 true 表示已取消
     * @returns {Promise<string[]>} - 结果图片 URL 数组
     */
    static async sendRequest(payload, apiKey, isCancelled) {
        if (!apiKey) {
            throw new Error("API Key is missing for Grsai provider");
        }

        console.log('[Grsai] Sending request...');
        console.log('[Grsai] Request Payload:', JSON.stringify(truncateBase64ForLog(payload)));

        // 1. 提交任务，使用 webHook: "-1" 立即返回 taskId
        const response = await fetch(`${API_BASE_URL}/v1/draw/nano-banana`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                ...payload,
                webHook: "-1",
                shutProgress: true
            })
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
        console.log('[Grsai] Submit response:', JSON.stringify(data));

        if (data.code !== 0 || !data.data?.id) {
            throw new Error(`Submit task failed: ${data.msg || 'Unknown error'}`);
        }

        const taskId = data.data.id;
        console.log(`[Grsai] Task submitted, id: ${taskId}`);

        // 2. 轮询获取结果
        return await this.pollTaskResult(taskId, apiKey, isCancelled);
    }

    /**
     * 轮询任务结果
     * @param {string} taskId - 任务 ID
     * @param {string} apiKey - API Key
     * @param {Function} [isCancelled] - 可选的取消检查回调，返回 true 表示已取消
     * @returns {Promise<string[]>} - 结果图片 URL 数组
     */
    static async pollTaskResult(taskId, apiKey, isCancelled) {
        console.log(`[Grsai] Polling task: ${taskId}`);

        for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
            // 检查是否已取消
            if (isCancelled && isCancelled()) {
                console.log(`[Grsai] Task cancelled, stopping poll`);
                throw new Error('Task cancelled by user');
            }

            await this.sleep(POLL_INTERVAL);

            // 再次检查是否已取消（等待后可能已取消）
            if (isCancelled && isCancelled()) {
                console.log(`[Grsai] Task cancelled after sleep, stopping poll`);
                throw new Error('Task cancelled by user');
            }

            const response = await fetch(`${API_BASE_URL}/v1/draw/result`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`
                },
                body: JSON.stringify({ id: taskId })
            });

            if (!response.ok) {
                let errorMsg = `Poll error ${response.status}`;
                try {
                    const errText = await response.text();
                    errorMsg += `: ${errText}`;
                } catch (e) { }
                throw new Error(errorMsg);
            }

            const data = await response.json();

            // 检查任务是否不存在
            if (data.code === -22) {
                throw new Error('Task not found');
            }

            const taskData = data.data;
            const status = taskData?.status;
            const progress = taskData?.progress || 0;

            console.log(`[Grsai] Poll attempt ${attempt + 1}: status=${status}, progress=${progress}%`);

            if (status === 'succeeded') {
                // 解析结果
                const results = taskData?.results;
                if (!results || results.length === 0) {
                    throw new Error('Task succeeded but no results');
                }

                // 提取图片 URL
                const imageUrls = results
                    .filter(r => r.url)
                    .map(r => r.url);

                if (imageUrls.length === 0) {
                    throw new Error('Task succeeded but no image URLs');
                }

                console.log(`[Grsai] Task completed, got ${imageUrls.length} image(s)`);
                return imageUrls;
            }

            if (status === 'failed') {
                const failReason = taskData?.failure_reason || 'unknown';
                const errorDetail = taskData?.error || '';
                throw new Error(`Generation failed: ${failReason}${errorDetail ? ` - ${errorDetail}` : ''}`);
            }

            // running 状态继续轮询
        }

        throw new Error('Task timeout: exceeded maximum poll attempts');
    }

    /**
     * 发送 Completions 请求（GPT Image 1.5 等模型使用）
     * @param {Object} payload - 请求载荷
     * @param {string} apiKey - API Key
     * @param {Function} [isCancelled] - 可选的取消检查回调，返回 true 表示已取消
     * @returns {Promise<string[]>} - 结果图片 URL 数组
     */
    static async sendCompletionsRequest(payload, apiKey, isCancelled) {
        if (!apiKey) {
            throw new Error("API Key is missing for Grsai provider");
        }

        console.log('[Grsai] Sending completions request...');
        console.log('[Grsai] Request Payload:', JSON.stringify(truncateBase64ForLog(payload)));

        // 1. 提交任务，使用 webHook: "-1" 立即返回 taskId
        const response = await fetch(`${API_BASE_URL}/v1/draw/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                ...payload,
                webHook: "-1",
                shutProgress: true
            })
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
        console.log('[Grsai] Completions submit response:', JSON.stringify(data));

        if (data.code !== 0 || !data.data?.id) {
            throw new Error(`Submit task failed: ${data.msg || 'Unknown error'}`);
        }

        const taskId = data.data.id;
        console.log(`[Grsai] Completions task submitted, id: ${taskId}`);

        // 2. 轮询获取结果
        return await this.pollTaskResult(taskId, apiKey, isCancelled);
    }

    /**
     * 延迟函数
     * @param {number} ms - 毫秒数
     */
    static sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

module.exports = { GrsaiApi };
