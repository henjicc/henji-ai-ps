# 痕迹AI - PS版 `.hjps` 官方示例扩展

本目录包含可直接打包安装的官方 `.hjps` 扩展源码：

- `openai-compatible/`：**OpenAI 兼容接口** — 接入任意 OpenAI `/v1/images/generations` 兼容中转或自建生图服务，在创作页直接使用自定义模型。
- `tapnow-mcp/`：**TapNow MCP** — 通过标准 MCP OAuth 2.1 + PKCE 授权连接 `platform.tapnow.plus/mcp`，在 Photoshop 中调用 TapNow 生图并同步至画布。
- `ps-layer-tools/`：**PS 图层效率工具** — 零 API 密钥离线运行，在 Photoshop 工具页提供「画布与图层速览」与「规范命名当前图层」。

## 本地打包 `.hjps`

```bash
pnpm ext:build
```

产物输出至 `installer/build/extensions/*.hjps`，在资源管理器中双击 `.hjps` 文件或拖入「痕迹AI - PS版」管理器即可安装，Photoshop 悬浮窗会在 2–3 秒内自动热加载生效。
