// modules/tools/quick_save.js
const app = require("photoshop").app;
const core = require("photoshop").core;
const fs = require("uxp").storage.localFileSystem;
const { t } = require("../localization.js");

module.exports = {
    id: "quick-save",
    get name() { return t("tool_quick_save_name"); },
    get description() { return t("tool_quick_save_desc"); },
    hideRunButton: true,

    get parameters() {
        return [
            {
                id: "format",
                type: "select",
                label: t("label_format"),
                options: [
                    { value: "jpg", label: "JPEG" },
                    { value: "png", label: "PNG" },
                    { value: "webp", label: "WebP" }
                ],
                default: "jpg"
            },
            {
                id: "quality",
                type: "slider",
                label: t("label_quality") + " (1-12)", // Consider localizing this format if needed
                min: 1,
                max: 12,
                default: 10,
                step: 1
            },
            {
                id: "naming",
                type: "select",
                label: t("label_file_naming"),
                options: [
                    { value: "doc_name", label: t("option_doc_name") }, // "{Doc Name}"
                    { value: "doc_time", label: t("option_doc_time") }, // "{Doc Name}_{Timestamp}"
                    { value: "timestamp", label: t("option_timestamp") } // "{Timestamp}"
                ],
                default: "doc_time"
            },
            {
                id: "targets",
                type: "save_target_list",
                label: t("label_save_targets"),
                default: []
            }
        ];
    },

    execute: async (params) => {
        const doc = app.activeDocument;
        if (!doc) {
            throw new Error(t("error_no_doc"));
        }

        // 确定保存目标
        let targetEntry = null;

        // 如果是通过行内按钮点击 (_actionTarget 存在)
        if (params._actionTarget) {
            // 解析 token 获取 entry
            try {
                const token = params._actionTarget.token;
                targetEntry = await fs.getEntryForPersistentToken(token);
            } catch (e) {
                // throw new Error(`Failed to access folder: ${params._actionTarget.name}`);
                throw new Error(t("error_invalid_target"));
            }
        } else {
            // 如果是点击通用运行按钮，检查是否有列表
            if (!params.targets || params.targets.length === 0) {
                throw new Error(t("error_no_target"));
            }
            // 默认保存到第一个？或者提示不支持批量？
            // 这里我们简单处理：保存到第一个有效目录
            try {
                const first = params.targets[0];
                targetEntry = await fs.getEntryForPersistentToken(first.token);
            } catch (e) {
                throw new Error(t("error_invalid_target"));
            }
        }

        if (!targetEntry || !targetEntry.isFolder) {
            throw new Error(t("error_invalid_target"));
        }

        // 构建文件名
        let filename = "Untitled";
        const docName = doc.name.replace(/\.[^/.]+$/, ""); // remove extension
        const now = new Date();
        const year = now.getFullYear();
        const month = (now.getMonth() + 1).toString().padStart(2, '0');
        const day = now.getDate().toString().padStart(2, '0');
        const hour = now.getHours().toString().padStart(2, '0');
        const minute = now.getMinutes().toString().padStart(2, '0');
        const second = now.getSeconds().toString().padStart(2, '0');
        const timeStr = `${year}${month}${day}${hour}${minute}${second}`;

        switch (params.naming) {
            case "doc_name":
                filename = docName;
                break;
            case "timestamp":
                filename = timeStr;
                break;
            case "doc_time":
            default:
                filename = `${docName}_${timeStr}`;
                break;
        }

        // 格式处理
        const format = params.format || "jpg";
        let saveFile;

        await core.executeAsModal(async () => {
            saveFile = await targetEntry.createFile(`${filename}.${format}`, { overwrite: true });
            const saveSession = await fs.createSessionToken(saveFile);

            const saveOptions = {
                _obj: "save",
                as: {},
                in: { _path: saveSession, _kind: "local" },
                copy: true,
                lowerCase: true
            };

            if (format === "jpg") {
                saveOptions.as = {
                    _obj: "JPEGFormat",
                    extendedQuality: params.quality || 10,
                    matte: { _enum: "matteColor", _value: "none" }
                };
            } else if (format === "png") {
                saveOptions.as = {
                    _obj: "PNGFormat",
                    compression: 0
                };
            } else if (format === "webp") {
                saveOptions.as = {
                    _obj: "WebPFormat",
                    compression: { _enum: "WebPCompression", _value: "compressionLossy" },
                    quality: params.quality ? (params.quality / 12) * 100 : 80
                };
            }

            const { batchPlay } = require("photoshop").action;
            await batchPlay([saveOptions], {});

        }, { commandName: "Quick Save" });

        return { success: true, message: t("msg_saved", { path: `${targetEntry.name}/${filename}.${format}` }) };
    }
};
