// modules/param_schema.js
// 参数 Schema 定义文件

/**
 * 参数类型枚举
 */
const ParamType = {
    STRING: 'string',
    NUMBER: 'number',
    INTEGER: 'integer',
    BOOLEAN: 'boolean',
    ARRAY: 'array',
    ENUM: 'enum'
};

/**
 * 标准参数定义 - 所有模型共享的参数
 * 这些参数名应该在代码中统一使用
 */
const STANDARD_PARAMS = {
    prompt: {
        type: ParamType.STRING,
        required: true,
        description: '生成提示词'
    },
    width: {
        type: ParamType.INTEGER,
        min: 64,
        max: 4096,
        description: '图像宽度'
    },
    height: {
        type: ParamType.INTEGER,
        min: 64,
        max: 4096,
        description: '图像高度'
    },

    // === 图片输入 ===
    selectionImage: {
        type: ParamType.STRING,
        description: '选区截图 (base64)。Edit Tab: 始终有值 (无选区则自动全选)；Generate Tab: null'
    },
    referenceImages: {
        type: ParamType.ARRAY,
        itemType: ParamType.STRING,  // base64 encoded
        description: '用户手动上传的参考图 (不含选区图片)'
    },

    // === 模式标识 ===
    isEditMode: {
        type: ParamType.BOOLEAN,
        description: 'true = Edit Tab (编辑模式，有选区图片)；false = Generate Tab (生成模式)'
    },

    // === 可选参数 ===
    quantity: {
        type: ParamType.INTEGER,
        min: 1,
        max: 10,
        default: 1,
        description: '生成图像数量'
    },
    quantityPrefix: {
        type: ParamType.STRING,
        description: '批量生成时的提示词前缀'
    },
    watermark: {
        type: ParamType.BOOLEAN,
        default: false,
        description: '是否添加水印'
    }
};

/**
 * 模型特定参数定义
 * 这些参数通常只被部分模型支持
 */
const MODEL_SPECIFIC_PARAMS = {
    // PPIO 特有
    optimizePrompt: {
        type: ParamType.ENUM,
        options: ['disabled', 'auto', 'style', 'content'],
        default: 'disabled',
        description: '提示词优化模式'
    },

    // ModelScope / Z-Image-Turbo 特有
    negativePrompt: {
        type: ParamType.STRING,
        default: '',
        description: '负面提示词'
    },
    steps: {
        type: ParamType.INTEGER,
        min: 1,
        max: 100,
        default: 9,
        description: '采样步数'
    },
    guidance: {
        type: ParamType.NUMBER,
        min: 1.5,
        max: 20,
        default: 1.5,
        description: '引导系数'
    },
    maxSize: {
        type: ParamType.INTEGER,
        min: 64,
        max: 4096,
        default: 2048,
        description: '尺寸最大值'
    },

    // KIE 特有 - 分辨率选择
    resolution: {
        type: ParamType.ENUM,
        options: ['1K', '2K', '4K'],
        default: '2K',
        description: '生成图像的分辨率'
    },
    quality: {
        type: ParamType.ENUM,
        options: ['auto', 'low', 'medium', 'high'],
        default: 'auto',
        description: '生成图像的质量'
    }
};

module.exports = {
    ParamType,
    STANDARD_PARAMS,
    MODEL_SPECIFIC_PARAMS
};
