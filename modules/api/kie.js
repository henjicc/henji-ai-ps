// modules/api/kie.js
// KIE API 适配器

const UPLOAD_BASE_URL = 'https://kieai.redpandaai.co';
const API_BASE_URL = 'https://api.kie.ai';
const POLL_INTERVAL_INITIAL = 2000; // 前30秒每2秒
const POLL_INTERVAL_LATER = 5000;   // 之后每5秒
const INITIAL_POLL_DURATION = 30000; // 30秒
const MAX_POLL_ATTEMPTS = 120;       // 最多轮询120次（约10分钟）

class KieApi {
    /**
     * 将 base64 图片上传到 KIE 服务器
     * @param {string} base64Data - 带前缀的 base64 数据 (data:image/xxx;base64,...)
     * @param {string} apiKey - API Key
     * @returns {Promise<string>} - 上传后的文件 URL
     */
    static async uploadBase64(base64Data, apiKey) {
        console.log(`[KIE] Uploading base64 image...`);

        // 移除可能存在的 Data URI 前缀 (API 通常只需要纯 Base64)
        const pureBase64 = base64Data.replace(/^data:image\/\w+;base64,/, "");

        const response = await fetch(`${UPLOAD_BASE_URL}/api/file-base64-upload`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                base64Data: pureBase64,
                uploadPath: 'ps-plugin',
                fileName: `image_${Date.now()}.png`
            })
        });

        if (!response.ok) {
            let errorMsg = `Upload failed: ${response.status}`;
            try {
                const errText = await response.text();
                errorMsg += `: ${errText}`;
            } catch (e) { }
            throw new Error(errorMsg);
        }

        const data = await response.json();
        console.log('[KIE] Upload response:', JSON.stringify(data));

        if (!data.success || !data.data?.downloadUrl) {
            throw new Error(`Upload failed: No downloadUrl in response. Response: ${JSON.stringify(data)}`);
        }

        console.log(`[KIE] Upload successful: ${data.data.downloadUrl}`);
        return data.data.downloadUrl;
    }

    /**
     * 批量上传图片
     * @param {string[]} base64Images - base64 图片数组
     * @param {string} apiKey - API Key
     * @returns {Promise<string[]>} - 上传后的 URL 数组
     */
    static async uploadImages(base64Images, apiKey) {
        const uploadedUrls = [];

        for (let i = 0; i < base64Images.length; i++) {
            console.log(`[KIE] Uploading image ${i + 1}/${base64Images.length}...`);
            const url = await this.uploadBase64(base64Images[i], apiKey);
            uploadedUrls.push(url);
        }

        return uploadedUrls;
    }

    /**
     * 创建生成任务
     * @param {Object} payload - 请求载荷
     * @param {string} apiKey - API Key
     * @returns {Promise<string>} - 任务 ID
     */
    static async createTask(payload, apiKey) {
        console.log(`[KIE] Creating task...`);

        // 安全日志（截断 image_input）
        const logPayload = JSON.parse(JSON.stringify(payload));
        if (logPayload.input?.image_input) {
            logPayload.input.image_input = logPayload.input.image_input.map(url =>
                url.length > 100 ? url.substring(0, 50) + '...[truncated]' : url
            );
        }
        console.log('[KIE] Request Payload:', JSON.stringify(logPayload));

        const response = await fetch(`${API_BASE_URL}/api/v1/jobs/createTask`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json'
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
        console.log('[KIE] Create Task Response:', JSON.stringify(data));

        if (data.code !== 200 || !data.data?.taskId) {
            throw new Error(`Create task failed: ${data.msg || 'Unknown error'}`);
        }

        return data.data.taskId;
    }

    /**
     * 轮询任务结果
     * @param {string} taskId - 任务 ID
     * @param {string} apiKey - API Key
     * @returns {Promise<string[]>} - 结果图片 URL 数组
     */
    static async pollTaskResult(taskId, apiKey) {
        console.log(`[KIE] Polling task: ${taskId}`);
        const startTime = Date.now();

        for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
            // 根据已轮询时间决定间隔
            const elapsed = Date.now() - startTime;
            const interval = elapsed < INITIAL_POLL_DURATION
                ? POLL_INTERVAL_INITIAL
                : POLL_INTERVAL_LATER;

            await this.sleep(interval);

            const response = await fetch(
                `${API_BASE_URL}/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`,
                {
                    method: 'GET',
                    headers: {
                        'Authorization': `Bearer ${apiKey}`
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
            const state = data.data?.state;
            console.log(`[KIE] Poll attempt ${attempt + 1}: state = ${state}`);

            if (state === 'success') {
                // 解析结果
                const resultJson = data.data?.resultJson;
                if (!resultJson) {
                    throw new Error('Task succeeded but no resultJson');
                }

                const result = JSON.parse(resultJson);
                if (!result.resultUrls || result.resultUrls.length === 0) {
                    throw new Error('Task succeeded but no result URLs');
                }

                console.log(`[KIE] Task completed, got ${result.resultUrls.length} image(s)`);
                return result.resultUrls;
            }

            if (state === 'fail') {
                const failMsg = data.data?.failMsg || 'Unknown error';
                throw new Error(`Generation failed: ${failMsg}`);
            }

            // waiting, queuing, generating 继续轮询
        }

        throw new Error('Task timeout: exceeded maximum poll attempts');
    }

    /**
     * 发送请求并获取结果（完整流程）
     * @param {Object} payload - 包含 payload 和需要上传的图片信息
     * @param {string} apiKey - API Key
     * @returns {Promise<string[]>} - 结果图片 URL 数组
     */
    static async sendRequest(payload, apiKey) {
        if (!apiKey) {
            throw new Error("API Key is missing for KIE provider");
        }

        // 1. 上传参考图片（如果有）
        if (payload._imagesToUpload && payload._imagesToUpload.length > 0) {
            console.log(`[KIE] Uploading ${payload._imagesToUpload.length} reference image(s)...`);
            const uploadedUrls = await this.uploadImages(payload._imagesToUpload, apiKey);

            // 确定目标字段名，默认为 image_input (Nano Banana Pro)，Seedream 为 image_urls
            const targetField = payload._uploadTargetField || 'image_input';
            payload.input[targetField] = uploadedUrls;

            delete payload._imagesToUpload;
            delete payload._uploadTargetField;
        }

        // 2. 创建任务
        const taskId = await this.createTask(payload, apiKey);

        // 3. 轮询结果
        return await this.pollTaskResult(taskId, apiKey);
    }

    /**
     * 延迟函数
     * @param {number} ms - 毫秒数
     */
    static sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

module.exports = { KieApi };
