// modules/panel/generate.js
// Edit Tab 生成逻辑

const app = require("photoshop").app;
const { ModelManager } = require("../model_manager.js");
const { getApiKey, isAdjustRatioEnabled } = require("../storage.js");
const { getSelectionBounds, getSelectionBase64, setSelection, selectAll } = require("../photoshop/selection.js");
const { placeImageToSelection } = require("../photoshop/layer.js");
const { adaptSizeForApi } = require("../utils.js");
const { t } = require("../localization.js");
const { findClosestRatio, expandToRatio, calculateAutoSizeDimensions } = require("./size_utils.js");
const { renderResults } = require("./results.js");

/**
 * Edit Tab 生成函数
 * @param {HTMLElement} root - DOM 根节点
 * @param {string} currentModelId - 当前选中的模型 ID
 * @param {Function} getRefImages - 获取参考图的函数
 */
async function generate(root, currentModelId, getRefImages) {
    console.log("Generate called");
    const btn = root.querySelector("#btn-generate");
    if (!btn) {
        console.error("Generate button not found in DOM");
        return;
    }

    // Get Current Model
    const model = ModelManager.getModel(currentModelId);
    if (!model) {
        await app.showAlert("Selected model not found");
        return;
    }

    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = t("btn_generating");

    try {
        console.log(`[Generate] Started with model: ${model.id} (${model.provider})`);
        const prompt = root.querySelector("#prompt").value;
        if (!prompt.trim()) {
            throw new Error(t("error_no_prompt"));
        }

        // 1. Get selection bounds
        let bounds = await getSelectionBounds();
        let isAutoSelectAll = false;

        if (!bounds) {
            console.log("[Generate] No selection found, selecting entire document...");
            await selectAll();
            bounds = await getSelectionBounds();
            isAutoSelectAll = true;

            if (!bounds) {
                throw new Error(t("error_no_selection"));
            }
        }

        let width = Math.round(bounds.width);
        let height = Math.round(bounds.height);

        // 确保是8的倍数
        width = Math.round(width / 8) * 8;
        height = Math.round(height / 8) * 8;

        // 2. Adjust Ratio Logic
        const adjustRatioEnabled = isAdjustRatioEnabled();

        if (adjustRatioEnabled) {
            const closest = findClosestRatio(width, height);
            if (closest) {
                console.log(`Auto Adjust Ratio to ${closest.ratioStr}`);
                const expanded = expandToRatio(width, height, closest.ratio);

                const centerX = bounds.left + bounds.width / 2;
                const centerY = bounds.top + bounds.height / 2;

                const newLeft = Math.round(centerX - expanded.width / 2);
                const newTop = Math.round(centerY - expanded.height / 2);
                const newRight = newLeft + expanded.width;
                const newBottom = newTop + expanded.height;

                try {
                    await setSelection(newTop, newLeft, newBottom, newRight);
                    bounds = await getSelectionBounds();
                    if (bounds) {
                        width = Math.round(bounds.width);
                        height = Math.round(bounds.height);
                    }
                } catch (e) {
                    console.warn("Auto adjust selection failed:", e);
                }
            }
        }

        let selectionImage = null;
        try {
            selectionImage = await getSelectionBase64();
            if (selectionImage) console.log("Selection image captured successfully.");
        } catch (selErr) {
            console.warn("Selection capture warning:", selErr);
        }

        const watermark = false;
        const optimizePrompt = root.querySelector("#optimize-prompt")?.value || "disabled";

        // API Key
        const providerKey = model.providerId || model.provider;
        const apiKey = await getApiKey(providerKey);
        if (!apiKey) {
            throw new Error(t("error_no_api_key") + ` (${model.provider})`);
        }

        // AutoSize Scaling
        if (model.capabilities.auto_size) {
            const is2K = root.querySelector("#btn-size-2k")?.classList.contains("selected");
            const is4K = root.querySelector("#btn-size-4k")?.classList.contains("selected");

            if (is2K) {
                const dims = calculateAutoSizeDimensions(width, height, '2K');
                width = dims.width;
                height = dims.height;
            } else if (is4K) {
                const dims = calculateAutoSizeDimensions(width, height, '4K');
                width = dims.width;
                height = dims.height;
            }
        }

        const adapted = adaptSizeForApi(width, height);

        // Prepare reference images list
        const refImages = getRefImages();
        const referenceImages = [...refImages];

        if (selectionImage) {
            referenceImages.unshift(selectionImage);
        }

        // Quantity
        let quantity = 1;
        let quantityPrefix = "";

        if (model.capabilities.multi_image) {
            quantity = Number(root.querySelector("#quantity-slider")?.value || 1);
            if (quantity > 1) {
                quantityPrefix = t("prompt_generate_x_images").replace("{0}", quantity);
            }
        }

        // 收集标准参数
        const standardOptions = {
            prompt,
            width: adapted.width,
            height: adapted.height,
            referenceImages,  // 使用语义化参数名
            watermark,
            quantity,
            quantityPrefix
        };

        // 收集模型特有参数
        const modelSpecificOptions = {};

        if (model.capabilities.optimize_prompt) {
            modelSpecificOptions.optimizePrompt = optimizePrompt;
        }
        if (model.capabilities.negative_prompt) {
            modelSpecificOptions.negativePrompt = root.querySelector("#negative-prompt")?.value || "";
        }
        if (model.capabilities.steps) {
            modelSpecificOptions.steps = Number(root.querySelector("#steps-value")?.value || 30);
        }
        if (model.capabilities.guidance) {
            modelSpecificOptions.guidance = Number(root.querySelector("#guidance-value")?.value || 3.5);
        }
        if (model.capabilities.max_size_input) {
            modelSpecificOptions.maxSize = Number(root.querySelector("#max-size-value")?.value || 2048);
        }

        const payload = model.createPayload({ ...standardOptions, ...modelSpecificOptions });

        // Execute Request
        const resultUrls = await model.generate(payload, apiKey);

        if (!resultUrls || resultUrls.length === 0) {
            throw new Error(t("error_no_images"));
        }

        // Auto place first result
        let firstLayerId = null;
        if (resultUrls.length > 0) {
            btn.textContent = t("btn_placing");
            const feather = isAutoSelectAll ? 0 : Number(root.querySelector("#feather-value")?.value || 0);
            firstLayerId = await placeImageToSelection(resultUrls[0], bounds, prompt, feather);
        }

        renderResults(root, resultUrls, bounds, prompt, firstLayerId);

    } catch (e) {
        console.error("Generate error:", e);
        await app.showAlert(t("error_generate_failed") + `: ${e.message}`);
    } finally {
        btn.disabled = false;
        btn.textContent = originalText;
    }
}

module.exports = { generate };
