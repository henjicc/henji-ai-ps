# 发布与构建产物

> 读取时机：修改打包、发布流程、压缩、sourcemap 或源码保护策略时。

## 构建模式

以 [vite.config.ts](../../vite.config.ts) 和 [package.json](../../package.json) 为权威来源。

| 命令 / 模式                            | 用途             | 产物要求                  |
| -------------------------------------- | ---------------- | ------------------------- |
| `pnpm dev` / dev                       | 构建监听与调试   | 不压缩，inline sourcemap  |
| `pnpm build` / build                   | 一次性可调试构建 | 不压缩，inline sourcemap  |
| `pnpm ccx` / package、`pnpm zip` / zip | 发布打包         | terser 压缩，无 sourcemap |

- 不手改 `dist`，不把调试产物当作发布包。打包检查按 [testing.md](testing.md) 协调共享目录，结束后恢复可调试产物。
- 首次加载空白不能直接归因于 terser；静态面板节点约束见 [photoshop-api-rules.md](photoshop-api-rules.md)，不通过关闭压缩掩盖根因。
- 安装包使用构建产物；对应源码的分发按项目 [LICENSE](../../LICENSE)、[README](../../README.md) 及既有发布流程处理，不将产物压缩等同于改变项目许可。

## 发布授权与验证

- 普通提交与推送不等于发布授权。[release.yml](../../.github/workflows/release.yml) 由 `v*` tag 触发；没有发布授权不创建或推送发布 tag。
- 发布流程先调用 [check.yml](../../.github/workflows/check.yml)，再生成 CCX。验证包内容、清单、许可证与 sourcemap 边界，不能用本地构建成功宣称 CI、Release 或实机安装通过。
- 仅在当前任务需要时执行 CCX / ZIP 验证，产物与宿主安装验证分开报告。

## 范围

混淆、UXP Hybrid C++、服务器端逻辑均不在当前实施范围；后续确有需求时再比较复杂度、维护、性能、许可与部署成本。压缩不作为秘密保护机制，密钥仍遵守 [security.md](security.md)。
