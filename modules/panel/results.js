// modules/panel/results.js
// 结果展示逻辑

const app = require("photoshop").app;
const { placeImageToSelection, replaceLayerContent, layerExists } = require("../photoshop/layer.js");
const TaskStore = require("./document_task_store.js");

/**
 * 渲染生成结果缩略图列表
 * @param {HTMLElement} root - DOM 根节点
 * @param {string[]} urls - 图片 URL/Base64 数组
 * @param {Object} savedBounds - 保存的选区边界
 * @param {string} savedPrompt - 保存的提示词
 * @param {Object} options - 可选配置
 */
function renderResults(root, urls, savedBounds, savedPrompt, options = {}) {
    const sectionId = options.resultSectionId || "#results-section";
    const galleryId = options.resultGalleryId || "#result-gallery";
    const featherElementId = options.featherElementId || "#feather-value";
    const taskId = options.taskId;
    const documentId = options.documentId;
    const state = taskId ? TaskStore.getTask(taskId) : null;
    const maskMode = state?.maskMode || "selection";

    const section = root.querySelector(sectionId);
    const container = root.querySelector(galleryId);
    section.style.display = "flex";
    container.innerHTML = "";

    // Track the current layer ID and which url is currently displayed
    let currentLayerId = state?.lastPlacedLayerId || null;
    let currentUrl = state?.currentSelectedUrl || urls[0];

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
            const layerStillExists = layerExists(currentLayerId, documentId);

            // 如果图层存在且是同一张图片，不做操作
            if (layerStillExists && url === currentUrl) {
                console.log("[renderResults] Same image already displayed and layer exists, ignoring");
                return;
            }

            container.querySelectorAll("img").forEach(i => i.style.borderColor = "transparent");
            thumb.style.borderColor = "#2680eb";

            try {
                const feather = maskMode === "selection"
                    ? Number(root.querySelector(featherElementId)?.value || 0)
                    : 0;

                // 如果图层存在，替换内容；如果不存在，创建新图层
                if (layerStillExists && currentLayerId) {
                    currentLayerId = await replaceLayerContent(currentLayerId, url, snapshotBounds, snapshotPrompt, feather, documentId, maskMode);
                } else {
                    // 图层不存在或没有 ID，创建新图层
                    currentLayerId = await placeImageToSelection(url, snapshotBounds, snapshotPrompt, feather, documentId, maskMode);
                }
                currentUrl = url;
                if (taskId) {
                    TaskStore.updatePlacementState(taskId, {
                        layerId: currentLayerId,
                        selectedUrl: currentUrl,
                        clearPendingPlacement: true
                    });
                }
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
