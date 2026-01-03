const { entrypoints } = require("uxp");

// Modules
// 我们将在稍后创建这些模块
// import { initPanel } from "./modules/panel.js";

// Entry point structure
entrypoints.setup({
    panels: {
        "ai-gen-panel": {
            show(event) {
                const { node } = event;
                // initPanel(node); 
                // 此时我们先手动加载，稍后改为模块化
                require("./modules/panel.js").initPanel(node);
            }
        }
    }
});
