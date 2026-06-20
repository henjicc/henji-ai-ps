// modules/photoshop/selection.js
const app = require("photoshop").app;
const core = require("photoshop").core;
const action = require("photoshop").action;
const fs = require("uxp").storage.localFileSystem;

async function getSelectionBounds() {
    if (!app.activeDocument) return null;

    try {
        const result = await action.batchPlay([{
            _obj: "get",
            _target: [
                { _property: "selection" },
                { _ref: "document", _enum: "ordinal", _value: "targetEnum" }
            ],
            _options: { dialogOptions: "dontDisplay" }
        }], { synchronousExecution: true });

        const selection = result[0].selection;

        if (!selection) return null;

        const left = selection.left._value;
        const top = selection.top._value;
        const right = selection.right._value;
        const bottom = selection.bottom._value;

        return {
            left, top, right, bottom,
            width: right - left,
            height: bottom - top
        };

    } catch (e) {
        return null;
    }
}

async function getSelectionBase64() {
    console.log("getSelectionBase64 called");
    const bounds = await getSelectionBounds();
    if (!bounds) {
        console.log("No selection bounds found.");
        return null;
    }
    console.log("Selection bounds:", bounds);

    let base64 = null;
    let tempFile = null;
    let suspensionID = null;

    try {
        await core.executeAsModal(async (executionContext) => {
            const doc = app.activeDocument;

            // Suspend history to avoid making permanent changes
            if (executionContext && executionContext.hostControl) {
                suspensionID = await executionContext.hostControl.suspendHistory({
                    documentID: doc.id,
                    name: 'Capture Selection'
                });
            }

            try {
                // 1. Merge Visible (creates a new layer with merged content)
                // We use 'duplicate: true' in mergeVisible usually? 
                // Actually PSBananaUXP used: _obj: 'mergeVisible', duplicate: true.
                await action.batchPlay([{
                    _obj: 'mergeVisible',
                    duplicate: true,
                    _isCommand: true
                }], { synchronousExecution: true });

                // 2. Crop to selection
                await doc.crop({
                    left: bounds.left,
                    top: bounds.top,
                    right: bounds.right,
                    bottom: bounds.bottom
                });

                // 2.5 Resize if exceeds 36MP (PPIO Limit)
                const maxPixels = 36000000;
                const currentWidth = doc.width;
                const currentHeight = doc.height;
                // Ensure we proceed only if valid numbers (UXP usually returns numbers for pixel docs)
                if (currentWidth * currentHeight > maxPixels) {
                    const scale = Math.sqrt(maxPixels / (currentWidth * currentHeight));
                    const newWidth = Math.floor(currentWidth * scale);
                    const newHeight = Math.floor(currentHeight * scale);
                    console.log(`Image too large (${currentWidth}x${currentHeight}), resizing to ${newWidth}x${newHeight}`);
                    await doc.resizeImage(newWidth, newHeight);
                }

                // 3. Flatten (handles transparency)
                await doc.flatten();

                // 4. Save to temp file
                const tempFolder = await fs.getTemporaryFolder();
                tempFile = await tempFolder.createFile(`sel_temp_${Date.now()}.jpg`, { overwrite: true });
                const fileToken = await fs.createSessionToken(tempFile);

                // Save as PNG
                await action.batchPlay([{
                    _obj: "save",
                    as: {
                        _obj: "JPEGFormat",
                        extendedQuality: 10,
                        matte: { _enum: "matteColor", _value: "none" }
                    },
                    in: { _path: fileToken, _kind: "local" },
                    copy: true,
                    _options: { dialogOptions: "dontDisplay" }
                }], { synchronousExecution: true });

            } catch (innerError) {
                throw innerError;
            } finally {
                // Ensure we rollback history even if save fails
                if (suspensionID !== null && executionContext && executionContext.hostControl) {
                    await executionContext.hostControl.resumeHistory(suspensionID, false);
                }
            }

        }, { commandName: "Get Selection Image" });

        // Read file outside modal scope to minimize locking time
        if (tempFile) {
            const rawData = await tempFile.read({ format: require("uxp").storage.formats.binary });
            // Handle both ArrayBuffer and {binary_data: ArrayBuffer} formats
            const data = rawData.binary_data || rawData;

            // ArrayBuffer to Base64
            let binary = '';
            const bytes = new Uint8Array(data);
            const len = bytes.byteLength;
            for (let i = 0; i < len; i++) {
                binary += String.fromCharCode(bytes[i]);
            }
            // Return with data URL prefix for API compatibility
            base64 = "data:image/jpeg;base64," + btoa(binary);
            console.log("Selection image base64 ready, length:", base64.length);

            // Cleanup
            await tempFile.delete();
        }

    } catch (e) {
        console.error("Failed to capture selection:", e);
        return null;
    }

    return base64;
}

/**
 * 设置矩形选区
 * @param {number} top 
 * @param {number} left 
 * @param {number} bottom 
 * @param {number} right 
 */
async function setSelection(top, left, bottom, right) {
    const { batchPlay } = require("photoshop").action;
    const { executeAsModal } = require("photoshop").core;

    await executeAsModal(async () => {
        await batchPlay(
            [
                {
                    _obj: "set",
                    _target: [
                        {
                            _ref: "channel",
                            _property: "selection"
                        }
                    ],
                    to: {
                        _obj: "rectangle",
                        top: { _unit: "pixelsUnit", _value: top },
                        left: { _unit: "pixelsUnit", _value: left },
                        bottom: { _unit: "pixelsUnit", _value: bottom },
                        right: { _unit: "pixelsUnit", _value: right }
                    }
                }
            ],
            {}
        );
    }, { commandName: "Set Selection" });
}

/**
 * 选择整个文档（相当于 Ctrl+A）
 */
async function selectAll() {
    const { batchPlay } = require("photoshop").action;
    const { executeAsModal } = require("photoshop").core;

    await executeAsModal(async () => {
        await batchPlay(
            [
                {
                    _obj: "set",
                    _target: [
                        {
                            _ref: "channel",
                            _property: "selection"
                        }
                    ],
                    to: {
                        _enum: "ordinal",
                        _value: "allEnum"
                    },
                    _isCommand: false
                }
            ],
            {}
        );
    }, { commandName: "Select All" });
}

/**
 * 取消当前选区（相当于 Ctrl+D）
 */
async function clearSelection() {
    const { batchPlay } = require("photoshop").action;
    const { executeAsModal } = require("photoshop").core;

    await executeAsModal(async () => {
        await batchPlay(
            [
                {
                    _obj: "set",
                    _target: [
                        {
                            _ref: "channel",
                            _property: "selection"
                        }
                    ],
                    to: {
                        _enum: "ordinal",
                        _value: "none"
                    },
                    _isCommand: false
                }
            ],
            {}
        );
    }, { commandName: "Clear Selection" });
}

module.exports = {
    getSelectionBounds,
    getSelectionBase64,
    setSelection,
    selectAll,
    clearSelection
};
