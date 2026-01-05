// modules/panel/results.js
// 结果展示逻辑

const app = require("photoshop").app;
const { placeImageToSelection, replaceLayerContent, layerExists } = require("../photoshop/layer.js");

/**
 * 渲染生成结果缩略图列表
 * @param {HTMLElement} root - DOM 根节点
 * @param {string[]} urls - 图片 URL/Base64 数组
 * @param {Object} savedBounds - 保存的选区边界
 * @param {string} savedPrompt - 保存的提示词
 * @param {number|null} initialLayerId - 初始图层 ID
 * @param {Object} options - 可选配置
 */
function renderResults(root, urls, savedBounds, savedPrompt, initialLayerId, options = {}) {
    const sectionId = options.resultSectionId || "#results-section";
    const galleryId = options.resultGalleryId || "#result-gallery";
    const featherElementId = options.featherElementId || "#feather-value";

    const section = root.querySelector(sectionId);
    const container = root.querySelector("#result-gallery");
    section.style.display = "flex";
    container.innerHTML = "";

    // Track the current layer ID and which url is currently displayed
    let currentLayerId = initialLayerId;
    let currentUrl = urls[0];

    urls.forEach((url, index) => {
        const thumb = document.createElement("img");
        thumb.src = url;
        thumb.style.width = "60px";
        thumb.style.height = "60px";
        thumb.style.objectFit = "contain";
        thumb.style.cursor = "pointer";
        thumb.style.margin = "4px";
        thumb.style.border = "2px solid transparent";

        // Store snapshot of bounds and prompt at generation time
        const snapshotBounds = savedBounds ? { ...savedBounds } : null;
        const snapshotPrompt = savedPrompt || "";

        thumb.addEventListener("click", async () => {
            // 检查图层是否存在
            const layerStillExists = layerExists(currentLayerId);

            // 如果图层存在且是同一张图片，不做操作
            if (layerStillExists && url === currentUrl) {
                console.log("[renderResults] Same image already displayed and layer exists, ignoring");
                return;
            }

            container.querySelectorAll("img").forEach(i => i.style.borderColor = "transparent");
            thumb.style.borderColor = "#2680eb";

            try {
                const feather = Number(root.querySelector(featherElementId)?.value || 0);

                // 如果图层存在，替换内容；如果不存在，创建新图层
                if (layerStillExists && currentLayerId) {
                    currentLayerId = await replaceLayerContent(currentLayerId, url, snapshotBounds, snapshotPrompt, feather);
                } else {
                    // 图层不存在或没有 ID，创建新图层
                    currentLayerId = await placeImageToSelection(url, snapshotBounds, snapshotPrompt, feather);
                }
                currentUrl = url;
            } catch (e) {
                await app.showAlert("上图失败: " + e.message);
            }
        });
        container.appendChild(thumb);
    });
}

module.exports = {
    renderResults
};
