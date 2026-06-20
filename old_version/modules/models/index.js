// modules/models/index.js
const ppioNanoBanana2 = require("./ppio/nano_banana_2.js");
const seedream50Lite = require("./ppio/seedream_5_0_lite.js");
const seedream45 = require("./ppio/seedream_4_5.js");
const seedream40 = require("./ppio/seedream_4_0.js");
const ppioZImageTurbo = require("./ppio/z_image_turbo.js");
const zImageTurbo = require("./modelscope/z_image_turbo.js");
const qwenImage2512 = require("./modelscope/qwen_image_2512.js");
const kieNanoBanana2 = require("./kie/nano_banana_2.js");
const nanoBananaPro = require("./kie/nano_banana_pro.js");
const kieSeedream40 = require("./kie/seedream_4_0.js");
const kieSeedream45 = require("./kie/seedream_4_5.js");
const kieSeedream50Lite = require("./kie/seedream_5_0_lite.js");
const kieGptImage2 = require("./kie/gpt_image_2.js");
const kieGptImage15 = require("./kie/gpt_image_1_5.js");
const kieZImageTurbo = require("./kie/z_image_turbo.js");
const grsaiNanoBanana2 = require("./grsai/nano_banana_2.js");
const grsaiNanoBananaPro = require("./grsai/nano_banana_pro.js");
const grsaiGptImage2 = require("./grsai/gpt_image_2.js");
const grsaiGptImage15 = require("./grsai/gpt_image_15.js");

const MODELS = [
    ppioNanoBanana2,
    seedream50Lite,
    seedream45,
    seedream40,
    ppioZImageTurbo,
    zImageTurbo,
    qwenImage2512,
    kieNanoBanana2,
    nanoBananaPro,
    kieSeedream40,
    kieSeedream45,
    kieSeedream50Lite,
    kieGptImage2,
    kieGptImage15,
    kieZImageTurbo,
    grsaiNanoBanana2,
    grsaiNanoBananaPro,
    grsaiGptImage2,
    grsaiGptImage15
];

module.exports = { MODELS };
