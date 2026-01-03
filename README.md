# Photoshop AI Image Generator Plugin (UXP)

Photoshop 扩展，集成了 AI 图片生成能力，支持直接在 Photoshop 内部进行文生图、参考图生图以及选区内容回填。

## ✨ 核心功能 (Features)

*   **文生图 (Text to Image)**: 输入提示词直接生成高质量图片。
*   **选区感知 (Selection Aware)**:
    *   **尺寸自动同步**: 自动识别当前选区的大小作为生成尺寸。
    *   **选区内容参考**: 自动捕获当前选区内的图像内容作为 AI 生成的底图 (Image to Image)。
    *   **自动回填**: 生成结果自动缩放并填入选区位置。
*   **多图参考**: 支持上传本地参考图辅助生成。
*   **比例预设**: 内置常用画幅比例，支持自定义和锁定比例。

## ⚙️ 配置 (Configuration)

首次使用需要配置 API Key：
1.  在插件面板点击右上角的 **设置 (⚙️)** 图标。
2.  在 **PPIO API Key** 输入框中填入您的密钥。
3.  点击 **保存**。

## 🔗 参考项目 (References)

*   [PSBananaUXP](https://github.com/LiuYangArt/PSBananaUXP)