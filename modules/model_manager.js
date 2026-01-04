// modules/model_manager.js
const { MODELS } = require("./models/index.js");

class ModelManager {
    constructor() {
        this.models = MODELS;
    }

    getAllModels() {
        return this.models;
    }

    getModel(id) {
        return this.models.find(m => m.id === id);
    }

    /**
     * Get the first available model as default
     */
    getDefaultModel() {
        return this.models[0];
    }
}

module.exports = {
    ModelManager: new ModelManager()
};
