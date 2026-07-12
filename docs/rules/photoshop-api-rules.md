# Photoshop / UXP API 规则

- 所有会改变文档的操作必须包在 `core.executeAsModal(...)` 中，统一经 `photoshop/modal.ts` 封装。
- 读操作放入 `photoshop/queries`，写操作放入 `photoshop/commands`；不要在业务/UI 代码中散落 `action.batchPlay`。
- batchPlay descriptor 集中存放于 `photoshop/batch-play`，不得散落各处。
- 选区截图等临时文件读写经 `infrastructure/filesystem`；读取大文件时尽量在 modal 作用域外进行以减少锁定时间（参考旧 `getSelectionBase64`）。
- 捕获选区时使用 `suspendHistory`/`resumeHistory` 避免产生永久历史记录。
- API Key 使用 `uxp.storage.secureStorage`，不得明文存储；偏好设置用 `localStorage`。
- 记录 payload/日志时对 base64 截断（参考旧 `truncateBase64ForLog`），不得输出完整 base64。
- UXP 缺少部分 Web API（如 `window.matchMedia`）；新增依赖前确认在 UXP 运行时可用。
- 长耗时上传/轮询循环中必须检查 `isCancelled`，从面板 → 模型 → Provider 适配器透传。
- manifest（`uxp.config.ts`）：manifestVersion 5、host PS minVersion 23.0.0 / apiVersion 2、面板 id 固定为 `ai-gen-panel` 与 `task-center-panel`，不得擅自更改；对应 `<uxp-panel>` 必须静态声明在 `index.html` 中。
