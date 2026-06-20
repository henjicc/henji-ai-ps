// modules/panel/size_utils.js
// 尺寸计算相关工具函数

const { getRatioPresets } = require("../storage.js");

/**
 * 解析比例字符串为数值比例
 * @param {string} ratioStr 如 "16:9", "1:1"
 * @returns {{ w: number, h: number, ratio: number } | null} 宽高和比例值
 */
function parseRatio(ratioStr) {
    const parts = ratioStr.split(":");
    if (parts.length !== 2) return null;
    const w = parseFloat(parts[0]);
    const h = parseFloat(parts[1]);
    if (isNaN(w) || isNaN(h) || h === 0) return null;
    return { w, h, ratio: w / h };
}

/**
 * 根据给定尺寸找到最接近的预设比例
 * @param {number} width 宽度
 * @param {number} height 高度
 * @param {string[] | null} customRatios 自定义比例列表（模型驱动），为 null 则使用用户设置
 * @returns {{ ratioStr: string, w: number, h: number, ratio: number } | null}
 */
function findClosestRatio(width, height, customRatios = null) {
    // 如果传入了自定义比例列表，使用它；否则使用用户配置的预设
    const presets = customRatios || getRatioPresets();
    const currentRatio = width / height;

    let closest = null;
    let minDiff = Infinity;

    presets.forEach(ratioStr => {
        const parsed = parseRatio(ratioStr);
        if (!parsed) return;

        const diff = Math.abs(parsed.ratio - currentRatio);
        if (diff < minDiff) {
            minDiff = diff;
            closest = { ratioStr, ...parsed };
        }
    });

    return closest;
}

/**
 * 根据比例扩展尺寸（以中心点为中心）
 * 扩展原则：取较大的边，另一边按比例计算
 * @param {number} width 原始宽度
 * @param {number} height 原始高度
 * @param {number} targetRatio 目标比例 (w/h)
 * @returns {{ width: number, height: number }}
 */
function expandToRatio(width, height, targetRatio) {
    const currentRatio = width / height;

    if (Math.abs(currentRatio - targetRatio) < 0.001) {
        // 已经是目标比例
        return { width, height };
    }

    if (currentRatio > targetRatio) {
        // 当前比例更宽，需要增加高度
        const newHeight = width / targetRatio;
        return { width, height: Math.round(newHeight) };
    } else {
        // 当前比例更高，需要增加宽度
        const newWidth = height * targetRatio;
        return { width: Math.round(newWidth), height };
    }
}

/**
 * 根据自动尺寸模式计算目标尺寸
 * @param {number} width 原始宽度
 * @param {number} height 原始高度
 * @param {'2K' | '4K'} mode 尺寸模式
 * @returns {{ width: number, height: number }}
 */
function calculateAutoSizeDimensions(width, height, mode) {
    const currentPixels = width * height;
    let targetPixels;
    let scale;

    if (mode === '4K') {
        // Target: 16,777,216 pixels (~4096x4096)
        targetPixels = 16777216;
        scale = Math.sqrt(targetPixels / currentPixels);
        console.log(`[AutoSize] 4K Mode: Scaling from ${width}x${height} (${currentPixels}px) to target ~${targetPixels}px`);
        return {
            width: Math.floor(width * scale),
            height: Math.floor(height * scale)
        };
    } else if (mode === '2K') {
        // Target: ~4,194,304 pixels
        targetPixels = 4194304;
        scale = Math.sqrt(targetPixels / currentPixels);
        console.log(`[Quality] 2K Mode: Scaling from ${width}x${height} (${currentPixels}px) to target ~${targetPixels}px`);
        return {
            width: Math.ceil(width * scale),
            height: Math.ceil(height * scale)
        };
    }

    return { width, height };
}

/**
 * 确保尺寸不超过最大像素限制（保持比例缩小）
 * @param {number} width 宽度
 * @param {number} height 高度
 * @param {number} maxPixels 最大像素数（默认 16777216）
 * @returns {{ width: number, height: number }}
 */
function clampToMaxPixels(width, height, maxPixels = 16777216) {
    const currentPixels = width * height;
    if (currentPixels <= maxPixels) {
        return { width, height };
    }

    // 按比例缩小到最大像素限制
    const scale = Math.sqrt(maxPixels / currentPixels);
    const newWidth = Math.floor(width * scale);
    const newHeight = Math.floor(height * scale);

    console.log(`[SizeUtils] Clamped from ${width}x${height} (${currentPixels}px) to ${newWidth}x${newHeight} (${newWidth * newHeight}px)`);
    return { width: newWidth, height: newHeight };
}

module.exports = {
    parseRatio,
    findClosestRatio,
    expandToRatio,
    calculateAutoSizeDimensions,
    clampToMaxPixels
};
