// modules/api/grsai.js
// Grsai API 适配器

const { truncateBase64ForLog } = require("../utils.js");

const API_BASE_URL = 'https://grsai.dakka.com.cn';
const POLL_INTERVAL = 2000;  // 2秒轮询间隔
const MAX_POLL_ATTEMPTS = 180; // 最多轮询180次（约6分钟）

class GrsaiApi {
    static extractImageUrls(results) {
        if (!Array.isArray(results) || results.length === 0) {
            throw new Error('Task succeeded but no results');
        }

        const imageUrls = results
            .filter((result) => result && result.url)
            .map((result) => result.url);

        if (imageUrls.length === 0) {
            throw new Error('Task succeeded but no image URLs');
        }

        return imageUrls;
    }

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
                const imageUrls = this.extractImageUrls(taskData?.results);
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
     * 发送 GPT Image 2 请求（同步 JSON 返回）
     * @param {Object} payload - 请求载荷
     * @param {string} apiKey - API Key
     * @param {Function} [isCancelled] - 可选的取消检查回调，返回 true 表示已取消
     * @returns {Promise<string[]>} - 结果图片 URL 数组
     */
    static async sendGenerateRequest(payload, apiKey, isCancelled) {
        if (!apiKey) {
            throw new Error("API Key is missing for Grsai provider");
        }

        if (isCancelled && isCancelled()) {
            throw new Error('Task cancelled by user');
        }

        console.log('[Grsai] Sending generate request...');
        console.log('[Grsai] Request Payload:', JSON.stringify(truncateBase64ForLog(payload)));

        const response = await fetch(`${API_BASE_URL}/v1/api/generate`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                ...payload,
                replyType: 'async'
            })
        });

        if (isCancelled && isCancelled()) {
            throw new Error('Task cancelled by user');
        }

        if (!response.ok) {
            let errorMsg = `API Error ${response.status}`;
            try {
                const errText = await response.text();
                errorMsg += `: ${errText}`;
            } catch (e) { }
            throw new Error(errorMsg);
        }

        const data = await response.json();
        console.log('[Grsai] Generate response:', JSON.stringify(data));

        const status = data?.status;
        if (!data?.id) {
            throw new Error(data?.error || 'Generate request did not return task id');
        }

        if (status === 'violation' || status === 'failed') {
            throw new Error(data?.error || `Generation failed: ${status}`);
        }

        if (status !== 'running' && status !== 'succeeded') {
            throw new Error(`Unexpected generate response status: ${status || 'unknown'}`);
        }

        if (status === 'succeeded') {
            const imageUrls = this.extractImageUrls(data.results);
            console.log(`[Grsai] Generate completed immediately, got ${imageUrls.length} image(s)`);
            return imageUrls;
        }

        console.log(`[Grsai] Generate task submitted, id: ${data.id}`);
        return await this.pollGenerateResult(data.id, apiKey, isCancelled);
    }

    /**
     * 轮询 GPT Image 2 异步结果
     * @param {string} taskId - 任务 ID
     * @param {string} apiKey - API Key
     * @param {Function} [isCancelled] - 可选的取消检查回调
     * @returns {Promise<string[]>} - 结果图片 URL 数组
     */
    static async pollGenerateResult(taskId, apiKey, isCancelled) {
        console.log(`[Grsai] Polling generate task: ${taskId}`);

        for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
            if (isCancelled && isCancelled()) {
                console.log('[Grsai] Generate task cancelled, stopping poll');
                throw new Error('Task cancelled by user');
            }

            await this.sleep(POLL_INTERVAL);

            if (isCancelled && isCancelled()) {
                console.log('[Grsai] Generate task cancelled after sleep, stopping poll');
                throw new Error('Task cancelled by user');
            }

            const response = await fetch(`${API_BASE_URL}/v1/api/result?id=${encodeURIComponent(taskId)}`, {
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${apiKey}`
                }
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
            const status = data?.status;
            const progress = data?.progress || 0;

            console.log(`[Grsai] Generate poll attempt ${attempt + 1}: status=${status}, progress=${progress}%`);

            if (status === 'succeeded') {
                const imageUrls = this.extractImageUrls(data.results);
                console.log(`[Grsai] Generate task completed, got ${imageUrls.length} image(s)`);
                return imageUrls;
            }

            if (status === 'violation' || status === 'failed') {
                throw new Error(data?.error || `Generation failed: ${status}`);
            }
        }

        throw new Error('Task timeout: exceeded maximum poll attempts');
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
