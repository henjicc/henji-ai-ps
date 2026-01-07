// modules/utils.js

function adaptSizeForApi(width, height) {
    const MIN_PIXELS = 3686400; // 约 1920x1920
    const MAX_PIXELS = 16777216; // 约 4096x4096
    const MIN_RATIO = 1 / 16;
    const MAX_RATIO = 16;

    let w = Number(width);
    let h = Number(height);

    if (!w || !h || w <= 0 || h <= 0) {
        return { width: 2048, height: 2048, needsResize: false };
    }

    const totalPixels = w * h;
    const ratio = w / h;

    if (ratio < MIN_RATIO) {
        w = h * MIN_RATIO;
    } else if (ratio > MAX_RATIO) {
        h = w / MAX_RATIO;
    }

    const currentPixels = w * h;
    if (currentPixels < MIN_PIXELS) {
        const scale = Math.sqrt(MIN_PIXELS / currentPixels);
        w *= scale;
        h *= scale;
    } else if (currentPixels > MAX_PIXELS) {
        const scale = Math.sqrt(MAX_PIXELS / currentPixels);
        w *= scale;
        h *= scale;
    }

    w = Math.round(w / 8) * 8;
    h = Math.round(h / 8) * 8;

    if (w * h < MIN_PIXELS) {
        const scale = Math.sqrt(MIN_PIXELS / (w * h)) * 1.01;
        w = Math.round((w * scale) / 8) * 8;
        h = Math.round((h * scale) / 8) * 8;
    }

    return {
        width: w,
        height: h,
        needsResize: (w !== Number(width) || h !== Number(height))
    };
}

function base64ToArrayBuffer(base64) {
    const binaryString = atob(base64);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes.buffer;
}

function debounce(func, wait) {
    let timeout;
    return function executedFunction(...args) {
        const later = () => {
            clearTimeout(timeout);
            func(...args);
        };
        clearTimeout(timeout);
        timeout = setTimeout(later, wait);
    };
}

/**
 * 递归遍历对象，截断所有 base64 数据用于日志输出
 * @param {any} obj - 要处理的对象
 * @param {number} maxLength - 超过此长度的字符串会被截断 (默认 200)
 * @returns {any} - 处理后的对象副本
 */
function truncateBase64ForLog(obj, maxLength = 200) {
    if (obj === null || obj === undefined) {
        return obj;
    }

    if (typeof obj === 'string') {
        // 检测 base64 数据: data:image/ 开头或者纯 base64 (很长的字母数字字符串)
        const isBase64 = obj.startsWith('data:image/') ||
            (obj.length > maxLength && /^[A-Za-z0-9+/=]+$/.test(obj.substring(0, 100)));

        if (isBase64 && obj.length > maxLength) {
            return obj.substring(0, 50) + `...[Base64 ${Math.round(obj.length / 1024)}KB]`;
        }
        return obj;
    }

    if (Array.isArray(obj)) {
        return obj.map(item => truncateBase64ForLog(item, maxLength));
    }

    if (typeof obj === 'object') {
        const result = {};
        for (const key of Object.keys(obj)) {
            result[key] = truncateBase64ForLog(obj[key], maxLength);
        }
        return result;
    }

    return obj;
}

module.exports = {
    adaptSizeForApi,
    base64ToArrayBuffer,
    debounce,
    truncateBase64ForLog
};
