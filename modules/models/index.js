// modules/models/index.js
const seedream45 = require("./ppio/seedream_4_5.js");
const seedream40 = require("./ppio/seedream_4_0.js");
const zImageTurbo = require("./modelscope/z_image_turbo.js");

const MODELS = [
    seedream40,
    seedream45,
    zImageTurbo
];

module.exports = { MODELS };
