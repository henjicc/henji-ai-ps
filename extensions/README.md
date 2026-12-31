# 痕迹AI - PS版 扩展（`.hjps`）

本目录存放内置示例扩展源码。

## 扩展开发规范（单一权威文档）

完整的 `.hjps` 协议说明、manifest 字段、隔离运行环境限制、生图/工具 API、打包方式与最小可运行示例，均维护在：

- **[扩展开发指南与 AI 提示词](../installer/internal/ui/extension_skill.md)**（管理器「制作扩展」弹窗直接嵌入同一份文档）

## 示例扩展目录

- `openai-compatible/`：连接兼容 OpenAI 格式的生图服务（API Key 认证示例）。
- `ps-layer-tools/`：离线 Photoshop 图层工具（`ctx.ps` 与工具参数示例）。
- `tapnow-mcp/`：账号登录型服务商扩展示例。

## 本地打包 `.hjps`

```bash
pnpm ext:build
```

打包产物位于 `installer/build/extensions/*.hjps`。双击 `.hjps` 文件或拖入「痕迹AI - PS版」管理器即可安装，Photoshop 悬浮窗会自动加载生效。
