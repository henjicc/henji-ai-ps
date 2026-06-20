// modules/api/base.js

class ApiProvider {
    constructor(config) {
        this.config = config;
    }

    async generate(options) {
        throw new Error("Method 'generate' must be implemented");
    }

    async validateKey(apiKey) {
        // 默认实现，实际应调用特定接口检查
        return !!apiKey;
    }
}

module.exports = { ApiProvider };
