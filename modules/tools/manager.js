// modules/tools/manager.js
const { TOOLS } = require("./index.js");

class ToolManager {
    constructor() {
        this.tools = TOOLS || [];
    }

    /**
     * 获取所有可用工具
     */
    getTools() {
        return this.tools;
    }

    /**
     * 根据 ID 获取工具
     * @param {string} id 
     */
    getTool(id) {
        return this.tools.find(t => t.id === id);
    }

    /**
     * 获取默认工具
     */
    getDefaultTool() {
        return this.tools.length > 0 ? this.tools[0] : null;
    }
}

module.exports = {
    ToolManager: new ToolManager()
};
