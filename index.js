const { entrypoints } = require("uxp");

// 使用新的模块化 panel
// 如需回退到旧版本，将下一行改为 require("./modules/panel.js")
const { initPanel } = require("./modules/panel/index.js");

// Entry point structure
entrypoints.setup({
    panels: {
        "ai-gen-panel": {
            show(event) {
                const { node } = event;
                initPanel(node);
            }
        }
    }
});
