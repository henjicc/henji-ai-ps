// modules/panel/ref_image_manager.js
// 参考图管理器 - 通用工厂函数，供 Edit Tab 和 Generate Tab 复用

const app = require("photoshop").app;
const fs = require("uxp").storage.localFileSystem;
const { ModelManager } = require("../model_manager.js");
const { t } = require("../localization.js");
const { arrayBufferToBase64 } = require("./utils.js");
const { getActiveLayersInStackOrder, quickExportLayersToPngBase64 } = require("../photoshop/layer_export.js");

/**
 * MIME 类型映射
 */
const MIME_TYPES = {
    'png': 'image/png',
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'webp': 'image/webp',
    'bmp': 'image/bmp',
    'tiff': 'image/tiff',
    'tif': 'image/tiff',
    'gif': 'image/gif'
};

/**
 * 创建参考图管理器实例
 * @param {Object} config - 配置对象
 * @param {string} config.containerId - 容器元素 ID，如 "#ref-images"
 * @param {string} config.buttonId - 添加按钮 ID，如 "#btn-add-ref"
 * @param {Function} config.modelIdGetter - 获取当前模型 ID 的函数
 * @returns {Object} 参考图管理器
 */
function createRefImageManager(config) {
    const { containerId, buttonId, modelIdGetter } = config;

    // 内部状态
    let images = [];
    let dragState = {
        isDragging: false,
        draggedIndex: -1,
        draggedElement: null,
        targetIndex: -1
    };

    /**
     * 添加参考图
     */
    function getMaxRefImages() {
        const model = ModelManager.getModel(modelIdGetter());
        const prop = config.maxReferenceImagesProperty;
        return (prop && model?.capabilities?.[prop])
            ? model.capabilities[prop]
            : (model?.capabilities?.maxRefImages || 8);
    }

    async function add() {
        const maxRefImages = getMaxRefImages();

        if (images.length >= maxRefImages) {
            await app.showAlert(`最多只能上传 ${maxRefImages} 张参考图`);
            return;
        }

        const remainingSlots = maxRefImages - images.length;
        const files = await fs.getFileForOpening({ allowMultiple: true });
        if (!files) return;

        const fileArray = Array.isArray(files) ? files : [files];
        const filesToProcess = fileArray.slice(0, remainingSlots);

        if (fileArray.length > remainingSlots) {
            console.log(`[RefImage] 用户选择了 ${fileArray.length} 张，但只能再上传 ${remainingSlots} 张，已截断`);
        }

        for (const file of filesToProcess) {
            try {
                const data = await file.read({ format: require("uxp").storage.formats.binary });
                const rawData = data.binary_data || data;
                const base64 = arrayBufferToBase64(rawData);

                const ext = file.name.split('.').pop().toLowerCase();
                const mimeType = MIME_TYPES[ext] || 'image/png';
                const prefix = `data:${mimeType};base64,` + base64;

                images.push({
                    id: Date.now().toString() + Math.random().toString(36).substr(2, 9),
                    base64: prefix
                });
            } catch (e) {
                console.error(`[RefImage] 读取文件失败: ${file.name}`, e);
            }
        }

        render();
    }

    /**
     * 从当前选中图层导入参考图 (Quick Export PNG)
     */
    async function addFromActiveLayers() {
        const maxRefImages = getMaxRefImages();

        if (images.length >= maxRefImages) {
            await app.showAlert(`最多只能上传 ${maxRefImages} 张参考图`);
            return;
        }

        if (!app.activeDocument) {
            await app.showAlert(t("error_no_doc"));
            return;
        }

        const remainingSlots = maxRefImages - images.length;
        let layerInfos = await getActiveLayersInStackOrder();
        console.log(`[RefImage] Active layers count: ${layerInfos.length}`);
        console.log(`[RefImage] Active layers order:`, layerInfos.map(l => `${l.itemIndex}:${l.name || l.id}`));

        if (!layerInfos || layerInfos.length === 0) {
            await app.showAlert(t("error_no_layers_selected"));
            return;
        }

        if (layerInfos.length > 1) {
            console.log(`[RefImage] 选中了 ${layerInfos.length} 个图层，已简化为仅使用第一个图层`);
            layerInfos = layerInfos.slice(0, 1);
        }

        if (layerInfos.length > remainingSlots) {
            console.log(`[RefImage] 选中了 ${layerInfos.length} 个图层，但只能再添加 ${remainingSlots} 张参考图，已截断`);
            layerInfos = layerInfos.slice(0, remainingSlots);
        }

        let exported = [];
        try {
            console.log("[RefImage] Quick exporting layer ids:", layerInfos.map(l => l.id));
            exported = await quickExportLayersToPngBase64(layerInfos.map(l => l.id));
            console.log(`[RefImage] Exported base64 count: ${exported.filter(Boolean).length}/${exported.length}`);
        } catch (e) {
            console.error("[RefImage] 图层快速导出失败:", e);
        }

        let added = 0;
        for (const base64 of exported) {
            if (!base64) continue;
            images.push({
                id: Date.now().toString() + Math.random().toString(36).substr(2, 9),
                base64
            });
            added++;
        }

        if (added === 0) {
            await app.showAlert(t("error_export_layer_failed"));
            return;
        }

        render();
    }

    /**
     * 移除参考图
     * @param {string} id - 图片 ID
     */
    function remove(id) {
        images = images.filter(img => img.id !== id);
        render();
    }

    /**
     * 渲染参考图列表
     */
    function render() {
        const container = document.querySelector(containerId);
        if (!container) return;

        const btn = container.querySelector(buttonId);
        container.querySelectorAll(".ref-image-item").forEach(el => el.remove());

        images.forEach((img, index) => {
            const div = document.createElement("div");
            div.className = "ref-image-item";
            div.dataset.index = index;
            div.innerHTML = `
                <img src="${img.base64}" />
                <div class="remove-btn">✕</div>
            `;
            div.querySelector(".remove-btn").addEventListener("click", (e) => {
                e.stopPropagation();
                remove(img.id);
            });

            // 拖拽逻辑
            div.addEventListener("pointerdown", (e) => {
                if (e.target.classList.contains("remove-btn")) return;
                dragState.isDragging = true;
                dragState.draggedIndex = index;
                dragState.draggedElement = div;
                dragState.targetIndex = -1;
                div.classList.add("dragging");
                div.setPointerCapture(e.pointerId);
            });

            div.addEventListener("pointerup", (e) => {
                if (dragState.isDragging && dragState.draggedElement === div) {
                    div.classList.remove("dragging");
                    div.releasePointerCapture(e.pointerId);
                    container.querySelectorAll(".drag-over").forEach(el => el.classList.remove("drag-over"));

                    if (dragState.targetIndex !== -1 && dragState.targetIndex !== dragState.draggedIndex) {
                        const [moved] = images.splice(dragState.draggedIndex, 1);
                        images.splice(dragState.targetIndex, 0, moved);
                        resetDragState();
                        render();
                        return;
                    }
                    resetDragState();
                }
            });

            div.addEventListener("pointermove", (e) => {
                if (!dragState.isDragging) return;
                const items = container.querySelectorAll(".ref-image-item");
                items.forEach(item => {
                    if (item === dragState.draggedElement) return;
                    const rect = item.getBoundingClientRect();
                    const isOver = e.clientX >= rect.left && e.clientX <= rect.right &&
                        e.clientY >= rect.top && e.clientY <= rect.bottom;
                    if (isOver) {
                        item.classList.add("drag-over");
                        dragState.targetIndex = parseInt(item.dataset.index);
                    } else {
                        item.classList.remove("drag-over");
                    }
                });
            });

            container.insertBefore(div, btn);
        });

        // 控制按钮显示
        const model = ModelManager.getModel(modelIdGetter());
        const prop = config.maxReferenceImagesProperty;
        // 如果指定了属性名且模型有该属性，则使用该属性，否则回退到 maxRefImages 或默认值 8
        const maxRefImages = (prop && model?.capabilities?.[prop])
            ? model.capabilities[prop]
            : (model?.capabilities?.maxRefImages || 8);
        if (btn) {
            btn.style.display = images.length >= maxRefImages ? "none" : "flex";
        }
    }

    function resetDragState() {
        dragState.isDragging = false;
        dragState.draggedElement = null;
        dragState.draggedIndex = -1;
        dragState.targetIndex = -1;
    }

    /**
     * 获取所有图片的 base64 数组
     * @returns {string[]}
     */
    function getImages() {
        return images.map(img => img.base64);
    }

    /**
     * 清空所有图片
     */
    function clear() {
        images = [];
        render();
    }

    /**
     * 获取图片数量
     * @returns {number}
     */
    function count() {
        return images.length;
    }

    return {
        add,
        addFromActiveLayers,
        remove,
        render,
        getImages,
        clear,
        count
    };
}

module.exports = { createRefImageManager };
