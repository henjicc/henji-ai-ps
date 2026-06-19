// modules/photoshop/layer.js
const app = require("photoshop").app;
const core = require("photoshop").core;
const action = require("photoshop").action;
const fs = require("uxp").storage.localFileSystem;
const { base64ToArrayBuffer } = require("../utils.js");
const { getLayerColor } = require("../storage.js");

function getDocumentById(documentId) {
    if (!documentId) return app.activeDocument || null;
    return app.documents.find(doc => doc.id === documentId) || null;
}

async function applySelectionMask(featherRadius) {
    const commands = [
        {
            "_obj": "set",
            "_target": [{ "_ref": "channel", "_property": "selection" }],
            "to": { "_ref": "channel", "_enum": "channel", "_value": "transparencyEnum" },
            "_isCommand": true
        }
    ];

    if (featherRadius && featherRadius > 0) {
        commands.push({
            "_obj": "contract",
            "by": { "_unit": "pixelsUnit", "_value": featherRadius * 2 },
            "selectionModifyEffectAtCanvasBounds": false,
            "_isCommand": true
        });
    }

    commands.push({
        "_obj": "make",
        "new": { "_class": "channel" },
        "at": { "_ref": "channel", "_enum": "channel", "_value": "mask" },
        "using": { "_enum": "userMaskEnabled", "_value": "revealSelection" },
        "_isCommand": true
    });

    if (featherRadius && featherRadius > 0) {
        commands.push({
            "_obj": "set",
            "_target": [{ "_ref": "layer", "_enum": "ordinal", "_value": "targetEnum" }],
            "to": {
                "_obj": "layer",
                "userMaskFeather": { "_unit": "pixelsUnit", "_value": featherRadius }
            },
            "_isCommand": true
        });
    }

    await action.batchPlay(commands, { synchronousExecution: true });
}

async function activateBrushWithWhiteForeground() {
    await action.batchPlay([
        {
            _obj: "set",
            _target: [{ _ref: "application", _property: "foregroundColor" }],
            to: {
                _obj: "RGBColor",
                red: 255,
                grain: 255,
                blue: 255
            },
            _isCommand: true
        },
        {
            _obj: "select",
            _target: [{ _ref: "paintbrushTool" }],
            _isCommand: true
        }
    ], { synchronousExecution: true });
}

async function applyHiddenMask() {
    await action.batchPlay([
        {
            "_obj": "make",
            "new": { "_class": "channel" },
            "at": { "_ref": "channel", "_enum": "channel", "_value": "mask" },
            "using": { "_enum": "userMaskEnabled", "_value": "hideAll" },
            "_isCommand": true
        }
    ], { synchronousExecution: true });

    await activateBrushWithWhiteForeground();
}

/**
 * Place generated image to selection region
 * @param {string} imageUrl - URL or base64 data URL of the image
 * @param {Object} selectionBounds - {left, top, right, bottom, width, height}
 * @param {string} layerName - Optional name for the new layer (e.g., user's prompt)
 * @returns {Promise<number|null>} - Returns the layer ID of the created layer
 */
async function placeImageToSelection(imageUrl, selectionBounds, layerName, featherRadius, targetDocumentId, maskMode = "selection") {
    if (!imageUrl) {
        throw new Error("placeImageToSelection received undefined imageUrl");
    }
    console.log("placeImageToSelection called with:", typeof imageUrl, String(imageUrl).substring(0, 50) + "...");

    // 1. Download/decode image to temp file
    const tempFolder = await fs.getTemporaryFolder();
    const tempFileName = `gen_${Date.now()}.png`;
    const tempFile = await tempFolder.createFile(tempFileName, { overwrite: true });
    let createdLayerId = null;

    try {
        if (imageUrl.startsWith("http")) {
            const response = await fetch(imageUrl);
            const buffer = await response.arrayBuffer();
            await tempFile.write(buffer, { format: require("uxp").storage.formats.binary });
        } else {
            let b64 = imageUrl;
            if (imageUrl.startsWith("data:")) {
                b64 = imageUrl.split(",")[1];
            }
            const buffer = base64ToArrayBuffer(b64);
            await tempFile.write(buffer, { format: require("uxp").storage.formats.binary });
        }

        // 2. Import image as new layer
        await core.executeAsModal(async (executionContext) => {
            const doc = getDocumentById(targetDocumentId);
            if (!doc) throw new Error("No active document");
            if (app.activeDocument?.id !== doc.id) {
                app.activeDocument = doc;
            }

            // Suspend history
            let suspensionID = null;
            if (executionContext && executionContext.hostControl) {
                suspensionID = await executionContext.hostControl.suspendHistory({
                    documentID: doc.id,
                    name: 'Place Generated Image'
                });
            }

            try {
                // Create session token for file
                const fileToken = fs.createSessionToken(tempFile);

                // Place image using batchPlay
                await action.batchPlay([{
                    _obj: 'placeEvent',
                    null: {
                        _path: fileToken,
                        _kind: 'local'
                    },
                    freeTransformCenterState: {
                        _enum: 'quadCenterState',
                        _value: 'QCSAverage'
                    },
                    _isCommand: true
                }], { synchronousExecution: true });

                // Get the newly placed layer
                const newLayer = doc.activeLayers[0];
                if (!newLayer) {
                    throw new Error("Failed to get the newly created layer");
                }

                // Set layer name (truncate to 50 chars if too long)
                const finalName = layerName
                    ? layerName.substring(0, 600).trim()
                    : `AI_Gen_${Date.now()}`;
                newLayer.name = finalName;
                console.log(`[Layer] Created layer: ${newLayer.name}`);
                createdLayerId = newLayer.id;  // Store layer ID for return

                // Set layer color if configured
                const layerColor = getLayerColor();
                if (layerColor && layerColor !== "none") {
                    await action.batchPlay([{
                        _obj: "set",
                        _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
                        to: {
                            _obj: "layer",
                            color: { _enum: "color", _value: layerColor }
                        },
                        _isCommand: true
                    }], { synchronousExecution: true });
                    console.log(`[Layer] Set color: ${layerColor}`);
                }

                // 3. Scale and position to selection bounds if provided
                if (selectionBounds) {
                    await resizeLayerToRegion(newLayer, selectionBounds);
                }

                if (maskMode === "selection") {
                    await applySelectionMask(featherRadius);
                } else if (maskMode === "hidden") {
                    await applyHiddenMask();
                }

                // Commit history
                if (suspensionID !== null && executionContext && executionContext.hostControl) {
                    await executionContext.hostControl.resumeHistory(suspensionID, true);
                }

            } catch (innerError) {
                // Rollback on error
                if (suspensionID !== null && executionContext && executionContext.hostControl) {
                    await executionContext.hostControl.resumeHistory(suspensionID, false);
                }
                throw innerError;
            }

        }, { commandName: "Place Generated Image" });

    } finally {
        // Cleanup temp file
        try {
            await tempFile.delete();
        } catch (e) {
            console.warn("Could not delete temp file:", e);
        }
        return createdLayerId;
    }
}

/**
 * Resize layer to fit and center within a region
 * Following PSBananaUXP's approach: scale first, then move
 */
async function resizeLayerToRegion(layer, region) {
    // Get layer current bounds
    const layerBounds = layer.bounds;
    const layerWidth = layerBounds.right - layerBounds.left;
    const layerHeight = layerBounds.bottom - layerBounds.top;

    console.log(`[Layer] Region: ${region.width}x${region.height}, Layer: ${layerWidth}x${layerHeight}`);

    // Calculate scale to fit region (cover, not contain)
    const regionRatio = region.width / region.height;
    const layerRatio = layerWidth / layerHeight;

    let scale;
    if (regionRatio > layerRatio) {
        // Region is wider, scale by width
        scale = (region.width / layerWidth) * 100;
    } else {
        // Region is taller, scale by height
        scale = (region.height / layerHeight) * 100;
    }

    console.log(`[Layer] Scaling by: ${scale.toFixed(2)}%`);

    // Apply scale transform
    await action.batchPlay([{
        _obj: 'transform',
        _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }],
        freeTransformCenterState: { _enum: 'quadCenterState', _value: 'QCSAverage' },
        width: { _unit: 'percentUnit', _value: scale },
        height: { _unit: 'percentUnit', _value: scale },
        interfaceIconFrameDimmed: { _enum: 'interpolationType', _value: 'bicubicSmoother' },
        _isCommand: true
    }], { synchronousExecution: true });

    // Now center layer to region
    await centerLayerToRegion(layer, region);
}

/**
 * Center layer to a specific region
 */
async function centerLayerToRegion(layer, region) {
    // Get updated layer bounds after scaling
    const layerBounds = layer.bounds;
    const layerWidth = layerBounds.right - layerBounds.left;
    const layerHeight = layerBounds.bottom - layerBounds.top;

    // Calculate region center
    const regionCenterX = region.left + region.width / 2;
    const regionCenterY = region.top + region.height / 2;

    // Calculate current layer center
    const layerCenterX = layerBounds.left + layerWidth / 2;
    const layerCenterY = layerBounds.top + layerHeight / 2;

    // Calculate offset needed
    const offsetX = regionCenterX - layerCenterX;
    const offsetY = regionCenterY - layerCenterY;

    console.log(`[Layer] Centering: offset (${offsetX.toFixed(2)}, ${offsetY.toFixed(2)})`);

    await action.batchPlay([{
        _obj: 'move',
        _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }],
        to: {
            _obj: 'offset',
            horizontal: { _unit: 'pixelsUnit', _value: offsetX },
            vertical: { _unit: 'pixelsUnit', _value: offsetY }
        },
        _isCommand: true
    }], { synchronousExecution: true });
}

/**
 * Check if a layer with the given ID exists in the active document
 * @param {number} layerId - The layer ID to check
 * @returns {boolean} - True if layer exists
 */
function layerExists(layerId, targetDocumentId) {
    const doc = getDocumentById(targetDocumentId);
    if (!doc || !layerId) return false;
    return doc.layers.some(l => l.id === layerId);
}

module.exports = { placeImageToSelection, replaceLayerContent, layerExists };

/**
 * Replace the content of an existing layer with a new image
 * @param {number} layerId - The ID of the layer to replace
 * @param {string} imageUrl - URL or base64 data URL of the new image
 * @param {Object} selectionBounds - {left, top, right, bottom, width, height}
 * @param {string} layerName - Optional name for the layer
 * @param {number} featherRadius - Optional feather radius
 * @returns {Promise<number|null>} - Returns the layer ID of the new layer (old layer is deleted)
 */
async function replaceLayerContent(layerId, imageUrl, selectionBounds, layerName, featherRadius, targetDocumentId, maskMode = "selection") {
    const doc = getDocumentById(targetDocumentId);
    if (!doc) {
        console.warn("[replaceLayerContent] No active document");
        return null;
    }

    if (app.activeDocument?.id !== doc.id) {
        app.activeDocument = doc;
    }

    // Find the layer by ID
    const oldLayer = doc.layers.find(l => l.id === layerId);
    if (!oldLayer) {
        console.warn(`[replaceLayerContent] Layer with ID ${layerId} not found, creating new layer`);
        return await placeImageToSelection(imageUrl, selectionBounds, layerName, featherRadius, targetDocumentId, maskMode);
    }

    console.log(`[replaceLayerContent] Replacing layer: ${oldLayer.name} (ID: ${layerId})`);

    // Delete old layer and create new one
    // We create new first, then delete old to avoid issues
    const newLayerId = await placeImageToSelection(imageUrl, selectionBounds, layerName, featherRadius, targetDocumentId, maskMode);

    // Now delete the old layer
    try {
        await core.executeAsModal(async () => {
            // Find layer again in case doc changed
            const layerToDelete = doc.layers.find(l => l.id === layerId);
            if (layerToDelete) {
                await layerToDelete.delete();
                console.log(`[replaceLayerContent] Deleted old layer ID: ${layerId}`);
            }
        }, { commandName: "Delete Old Layer" });
    } catch (e) {
        console.warn("[replaceLayerContent] Could not delete old layer:", e);
    }

    return newLayerId;
}

