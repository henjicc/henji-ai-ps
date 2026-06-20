const { entrypoints } = require("uxp");

// 使用新的模块化 panel
// 如需回退到旧版本，将下一行改为 require("./modules/panel.js")
const { initPanel } = require("./modules/panel/index.js");
const { initModelManager } = require("./modules/model_settings/index.js");

// Entry point structure
entrypoints.setup({
    panels: {
        "ai-gen-panel": {
            show(rootNode) {
                console.log("[ai-gen-panel] show called with rootNode:", rootNode);
                initPanel(rootNode);
            }
        },
        "model-manager-panel": {
            show(rootNode) {
                console.log("[model-manager-panel] show called with rootNode:", rootNode);
                initModelManager(rootNode);
            }
        }
    }
});
