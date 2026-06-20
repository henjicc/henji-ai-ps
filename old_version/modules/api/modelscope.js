// modules/api/modelscope.js

const BASE_URL = 'https://api-inference.modelscope.cn';
const POLL_INTERVAL = 3000; // 3秒轮询间隔
const MAX_POLL_ATTEMPTS = 60; // 最多轮询60次（3分钟）

class ModelScopeApi {
    /**
     * 发送生成请求到魔搭API
     * @param {Object} payload - 请求体
     * @param {string} apiKey - SDK Token
     * @returns {Promise<Array<string>>} - 图片URL数组
     */
    static async sendRequest(payload, apiKey) {
        if (!apiKey) {
            throw new Error("API Key is missing for ModelScope provider");
        }

        console.log(`[ModelScope] Sending request...`);
        // 安全日志（截断base64）
        const logPayload = JSON.parse(JSON.stringify(payload));
        console.log("[ModelScope] Request Payload:", JSON.stringify(logPayload));

        // 1. 提交生成任务
        const response = await fetch(`${BASE_URL}/v1/images/generations`, {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${apiKey}`,
                "Content-Type": "application/json",
                "X-ModelScope-Async-Mode": "true"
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
        console.log("[ModelScope] Initial Response:", JSON.stringify(data));

        // 2. 获取task_id并轮询结果
        const taskId = data.task_id;
        if (!taskId) {
            // 如果没有task_id，可能是同步返回的结果
            if (data.output_images && data.output_images.length > 0) {
                return data.output_images;
            }
            throw new Error("No task_id in response");
        }

        // 3. 轮询任务状态
        return await this.pollTaskResult(taskId, apiKey);
    }

    /**
     * 轮询任务结果
     * @param {string} taskId - 任务ID
     * @param {string} apiKey - SDK Token
     * @returns {Promise<Array<string>>} - 图片URL数组
     */
    static async pollTaskResult(taskId, apiKey) {
        console.log(`[ModelScope] Polling task: ${taskId}`);

        for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
            // 等待一段时间再查询
            await this.sleep(POLL_INTERVAL);

            const response = await fetch(`${BASE_URL}/v1/tasks/${taskId}`, {
                method: "GET",
                headers: {
                    "Authorization": `Bearer ${apiKey}`,
                    "X-ModelScope-Task-Type": "image_generation"
                }
            });

            if (!response.ok) {
                let errorMsg = `Task poll error ${response.status}`;
                try {
                    const errText = await response.text();
                    errorMsg += `: ${errText}`;
                } catch (e) { }
                throw new Error(errorMsg);
            }

            const data = await response.json();
            console.log(`[ModelScope] Poll attempt ${attempt + 1}: ${data.task_status}`);

            if (data.task_status === "SUCCEED") {
                if (data.output_images && data.output_images.length > 0) {
                    console.log(`[ModelScope] Task completed, got ${data.output_images.length} images`);
                    return data.output_images;
                }
                throw new Error("Task succeeded but no images returned");
            } else if (data.task_status === "FAILED") {
                const errorInfo = data.error || "Unknown error";
                throw new Error(`Image generation failed: ${errorInfo}`);
            }
            // 其他状态（PENDING, RUNNING等）继续轮询
        }

        throw new Error("Task timeout: exceeded maximum poll attempts");
    }

    /**
     * 延迟函数
     * @param {number} ms - 毫秒数
     */
    static sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

module.exports = { ModelScopeApi };
