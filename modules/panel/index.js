// modules/panel/index.js
// 面板模块主入口

const { initPanel, switchTab, updateUIForModel, getCurrentModelId } = require("./init.js");
const { generate } = require("./generate.js");
const { initGenerateTab, generateFromTab, getGenModelId } = require("./generate_tab.js");

module.exports = {
    initPanel,
    switchTab,
    updateUIForModel,
    getCurrentModelId,
    generate,
    initGenerateTab,
    generateFromTab,
    getGenModelId
};
