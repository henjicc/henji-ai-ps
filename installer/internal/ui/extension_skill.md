# 痕迹AI - PS版 扩展（`.hjps`）开发指南

你正在为用户开发一个「痕迹AI - PS版」扩展包（`.hjps`）。请严格按以下流程与规范执行，不要编造任何未核实的接口细节。

## 一、工作流程（先问后写，最后交付可安装包）

1. **先问最少必要的问题**（一次问清，不要反复追问）：
   - 要实现什么功能：接入在线生图/修图服务，还是做一个 Photoshop 本地图层/画布工具？
   - 若接入在线服务：怎么登录（API Key / 网页登录 / OAuth 账号登录）？请用户提供官方文档，或抓取到的真实请求（URL、请求头、请求体、响应示例）。
   - 若做 PS 工具：需要哪些参数、会不会修改或删除图层？
2. **严禁编造接口**：所有接口地址、路径、请求参数、状态码和返回结构必须来自官方文档或用户提供的真实请求。信息不全时先向用户索要，绝不凭空猜测。
3. **写完并交付可安装的 `.hjps` 文件**：按规范生成 `manifest.json` 和入口脚本并打包成 `.hjps`（标准 ZIP，改后缀即可）；若当前环境无法直接生成文件，则输出完整文件内容与一键打包命令，并完成文末自检。

---

## 二、三类扩展怎么选

| 类型 | 适用场景 | 认证方式（`auth.type`） | 主要导出函数 |
| --- | --- | --- | --- |
| **服务商模型扩展** | 接入支持密钥或公开接口的生图 / 放大 / 扩图 / 擦除服务 | `"apiKey"` 或 `"none"` | `generateImage`（可选 `listModels`、`runProviderAction`） |
| **网页 / 账号登录服务扩展** | 接入无 API Key、需网页 Cookie 或 OAuth 登录的服务 | `"webLogin"` 或 `"mcp-oauth"`（或 `"oauth"` + `permissions.mcp: true`） | `generateImage`（可选 `listModels`、`runProviderAction`） |
| **Photoshop 工具扩展** | 读取或批量操作 PS 文档与图层（可离线或结合外部服务） | `"none"` | `runTool` / `runCommand` |

同一扩展可按需同时提供模型和工具。

---

## 三、`manifest.json` 规范

`manifest.json` 必须位于 `.hjps` 压缩包根目录，UTF-8 编码。**不要写**已废弃的 `trust` 字段。

```json
{
  "schemaVersion": 1,
  "id": "demo.my-ext",
  "name": "面向用户的简短名称",
  "version": "1.0.0",
  "author": "作者名",
  "description": "用一句话说明这个扩展能帮用户做什么。",
  "homepage": "https://example.com",
  "entry": "connector.js",
  "auth": {
    "type": "apiKey",
    "label": "API Key",
    "keyUrl": "https://example.com/keys",
    "loginUrl": "https://example.com/login",
    "cookieDomains": ["example.com"]
  },
  "settings": [
    {
      "id": "apiKey",
      "label": "密钥",
      "type": "password",
      "placeholder": "粘贴密钥",
      "secret": true
    },
    {
      "id": "baseUrl",
      "label": "自定义地址",
      "type": "url",
      "default": "https://api.example.com/v1",
      "advanced": true
    }
  ],
  "permissions": {
    "network": ["api.example.com"],
    "photoshop": ["read", "batchPlay", "write"],
    "webLogin": false,
    "mcp": false,
    "storage": false
  },
  "contributes": {
    "provider": {
      "id": "my-service",
      "name": "服务名称",
      "dynamicModels": true
    },
    "models": [
      {
        "id": "model-v1",
        "name": "通用生图",
        "kind": "image",
        "capabilities": ["generate", "edit", "ref_images"],
        "supportedRatios": ["1:1", "16:9", "9:16", "4:3", "3:4"],
        "resolutionOptions": ["1K", "2K"],
        "qualityOptions": ["standard", "hd"],
        "defaultParams": {}
      }
    ],
    "providerActions": [
      { "id": "balance", "name": "查询余额" }
    ],
    "tools": [
      {
        "id": "clean-layers",
        "name": "整理图层",
        "description": "按规则重命名或清理图层",
        "parameters": [
          { "id": "prefix", "type": "textfield", "label": "名称前缀", "placeholder": "例如 封面", "default": "" },
          { "id": "count", "type": "number", "label": "数量", "default": 1 },
          { "id": "strength", "type": "slider", "label": "强度", "min": 0, "max": 100, "step": 5, "default": 50 },
          { "id": "includeHidden", "type": "checkbox", "label": "包含隐藏图层", "default": false },
          { "id": "mode", "type": "select", "label": "方式", "default": "all", "options": [{ "value": "all", "label": "全部图层" }, { "value": "selected", "label": "仅选中图层" }] }
        ]
      }
    ]
  }
}
```

### 字段要点

- **必填项**：`schemaVersion`（固定 `1`）、`id`（匹配 `^[a-z0-9][a-z0-9._-]{1,63}$`）、`name`、`version`。`entry` 缺省为 `"connector.js"`，必须是相对路径且不可含 `..`。
- **`auth`**：
  - `"apiKey"`：在 `settings` 中配一个 `secret: true`（或 `type: "password"`）字段供用户填写密钥。
  - `"webLogin"`：同时设 `permissions.webLogin: true`，提供 `loginUrl` 与 `cookieDomains`；管理器弹出内置登录页并托管 Cookie。
  - `"mcp-oauth"`（或 `type: "oauth"` 且 `permissions.mcp: true`）：提供 `loginUrl`，由管理器发起 OAuth 2.1 + PKCE 登录并托管令牌。
  - `"none"`：无需登录（本地工具或公开服务）。
- **`settings`**：在管理器扩展详情页展示并自动保存。
  - 支持 `type`：`"text"` | `"password"` | `"url"` | `"boolean"` | `"select"`（`select` 的 `options` 支持字符串数组或 `{ value, label }` 数组）。
  - `secret: true` 或 `type: "password"` 存入系统凭据库，通过 `await ctx.secrets.get(id)` 读取；其余存入配置，通过 `ctx.config[id]` 读取（已自动合并 `default`）。
  - `advanced: true` 收进默认折叠的「高级设置」，放低频配置项（如自定义地址、超时）。
- **`permissions`（最小权限，严禁写 `"*"`）**：
  - `network`：只列实际请求的精确域名或必要子域通配（如 `["api.example.com", "*.cdn.example.com"]`，本机服务写 `"localhost"`，会同时放行 `127.0.0.1` / `::1`）。重定向目标也必须在此列表内。离线工具省略 `network`。
  - **用户填写的地址自动放行**：`settings` 中 `type: "url"` 的字段，用户填写的（或默认的）地址所在主机自动允许访问，**不必写进 `permissions.network`**，支持自定义地址的扩展也无需再要求用户修改权限。该机制**只放行该主机本身，不含子域**；OAuth 与网页登录凭据仍只发往原有规则允许的地址。
  - `photoshop`：按需声明 `"read"`（读取文档/图层/导出图层）、`"batchPlay"`（执行批处理动作）、`"write"`（置入图片与修改文档）。不要写 `"*"`。
- **`contributes.models` 与 `listModels`**：
  - `kind` 决定模型入口：`"image"`（默认）进「创作」；`"upscale"` 只进「放大」工具；`"outpaint"` 只进「扩图」工具；`"erase"` 只进「擦除」工具。非法 `kind` 会被丢弃。
  - 可选布尔字段 `defaultHidden`（非布尔值忽略）：设为 `true` 时模型默认隐藏并收进管理器「其他模型」折叠组，用户手动打开后会记住，所有 `kind` 均适用。
  - 可选 `controls` 数组：为模型在界面添加专属选项（静态 `contributes.models[]` 与动态 `listModels(ctx)` 返回项均支持，且会随模型缓存保留）：
    - 字段：`id`（必填，参数键名）、`label`（可选，显示名，缺省取 `id`）、`type`（必填，支持 `"picker"` 下拉 / `"segments"` 分段单选 / `"slider"` 滑块 / `"toggle"` 开关 / `"textfield"` 文本 / `"number"` 数字）、`placement`（`"primary"` 默认一级显示 / `"advanced"` 收进高级折叠区）、`default`（默认值）、`options`（`picker`/`segments` 必填，支持字符串或 `{ "value": "...", "label": "..." }`）、`min` / `max` / `step`（`slider`/`number` 数值范围与正步长）、`visibleWhen`（按条件显隐，与工具参数 `visibleWhen` 规则完全一致：键为同模型内其他控件 `id`，值为 `string` / `number` / `boolean` 或其数组，多键「且」、数组「或」、严格类型比较、缺省取目标默认值；引用自身、不存在或被丢弃控件时自动回退为显示，不支持表达式）。
    - 取值与传参：用户所选值通过 `generateImage(ctx, req)` 的 `req.params[controlId]` 传入；被 `visibleWhen` 隐藏的控件仍会传入其当前值（与工具参数一致）。
    - 限制：每模型最多 **24** 个控件、整组上限 **128 KiB**（超限会丢弃该模型的全部 `controls`）；单控件最多 **200** 个选项；选项 `value` 最长 **256** 字符（超长或含控制字符会直接丢弃该项，不会截断），`id` / `label` 最长 **64** 字符，`textfield` 默认值最长 **500** 字符。`id` 不可重复，也不要与内置参数（如 `prompt`、`width`、`height`、`resolution`、`quality`、`referenceImages`、`isEditMode` 等）重名；`slider` 需 `min < max`、`number` 需 `min <= max`，不合规的默认值会自动回退或夹紧。
    - 四种 `kind` 支持情况：
      - `"image"`（创作页）与 `"outpaint"`（扩图页）：完整支持全部 6 种类型、`placement`（`primary` / `advanced`）与 `visibleWhen`。
      - `"upscale"`（放大页）：支持 6 种类型与 `visibleWhen`（含隐藏传值），但不区分 `primary` / `advanced`（平铺展示）；`segments` 渲染为下拉框，`number` 渲染为滑块（建议明确填写 `min` / `max`），`toggle` 渲染为复选框。
      - `"erase"`（擦除页）：**暂不支持 `controls`**，配置后不会在擦除界面显示，也不会写入控件默认值。
    - 示例：
      ```json
      "controls": [
        { "id": "style", "label": "风格", "type": "segments", "default": "photo", "options": [{ "value": "photo", "label": "写实" }, { "value": "anime", "label": "动漫" }] },
        { "id": "cfgScale", "label": "引导强度", "type": "slider", "placement": "advanced", "min": 1, "max": 20, "step": 0.5, "default": 7.5 },
        { "id": "animeDetail", "label": "线条细节", "type": "picker", "default": "medium", "options": ["low", "medium", "high"], "visibleWhen": { "style": "anime" } },
        { "id": "enhanceFace", "label": "人脸增强", "type": "toggle", "placement": "advanced", "default": false },
        { "id": "seed", "label": "随机种子", "type": "number", "placement": "advanced", "min": 0, "max": 999999, "default": 0 },
        { "id": "styleHint", "label": "附加风格词", "type": "textfield", "placement": "advanced", "default": "" }
      ]
      ```
  - `provider.dynamicModels: true` 时，宿主会调用导出的 `listModels(ctx)` 获取动态模型数组（结构与 `contributes.models` 元素相同），与静态 `models` 按 `id` 合并且动态优先。每扩展最多 200 个模型，`id` ≤ 160 字符（允许含 `/` 和 `:`），`name` ≤ 120 字符。
  - `listModels` 失败或返回空数组时，宿主保留上次缓存；退出登录或卸载时删除缓存。
- **`contributes.providerActions`**：
  - **只在管理器扩展详情页显示和刷新，绝不进入 Photoshop 工具列表**（适合余额、额度、账号状态查询）。
  - 扩展导出 `runProviderAction(ctx, actionId)`，返回 `{ success: boolean, message?: string, authExpired?: boolean, details?: [{ label: string, value: string | number }] }`。
- **`contributes.tools` / `commands`**：
  - 出现在 Photoshop「工具」页，参数 `type` 支持：`textfield`、`number`、`checkbox`、`slider`、`select`（`options` 支持字符串数组或 `{ value, label }` 数组）。
  - 参数支持可选的纯声明式 `visibleWhen` 按条件显示：键为同一工具内其他参数的 `id`，值为期望的 `string` / `number` / `boolean` 或其数组；多个键为「且」、数组为「或」、按类型与值严格比较（未填时取目标参数的 `default`）；缺省、格式非法或引用不存在的参数时默认显示，不支持表达式或代码。**不同方式用到不同选项时，用 `visibleWhen`，不要让一个输入框兼两种含义**，例如：
    ```json
    { "id": "findText", "type": "textfield", "label": "查找", "default": "", "visibleWhen": { "mode": "replace" } },
    { "id": "prefix", "type": "textfield", "label": "前缀", "default": "", "visibleWhen": { "mode": ["affix", "number"] } }
    ```
  - `tools` 对应 `runTool(ctx, toolId, params)`，`commands` 对应 `runCommand(ctx, commandId, params)`（也可共用同一入口，未导出一方时宿主会回退调用另一方）。

---

## 四、运行环境与 `ctx` API

### 沙箱限制
- 运行在**独立 QuickJS-NG 引擎**内：**没有** Node.js（无 `require`、`fs`、`process`、`Buffer`）、**没有**浏览器 DOM 与全局 `fetch`、**不能**引入 npm 包。请把代码写成单个入口脚本（或不含 `import` 的纯 JS）。
- 模块导出支持：`export async function ...`、`export function ...`、`export const ... =`、`export default { ... }` 或 CommonJS `module.exports = { ... }`（不要用 `import` 或 `export { a, b }`）。
- 可用全局对象：`console`、`performance.now()`、`queueMicrotask`、`setTimeout`/`clearTimeout`/`setInterval`/`clearInterval`（单扩展上限 256 个）、`btoa`/`atob`、`TextEncoder`/`TextDecoder`、`crypto.getRandomValues`/`crypto.randomUUID`、`URL`/`URLSearchParams`。
- 资源与超时：单扩展堆内存上限 **256 MiB**、调用栈上限 **1 MiB**、加载超时 **10s**、入口脚本 ≤ **2 MB**、整包解压 ≤ **32 MB** 且 ≤ **256** 文件。单次 HTTP 默认超时 **90s**（`timeoutMs` 最大 `300000`）、响应体上限 **32 MB**、最多 6 次重定向（跨源自动剥离 `Authorization` 与 `Cookie`）。管理器调用 `listModels` / `runProviderAction` 超时 **30s**。
- 凭据隔离：扩展只能读写自身命名空间下的 `ctx.secrets`，**不能访问其他扩展或内置服务的密钥**；宿主托管的 `oauth_token` 与 `web_cookies` 禁止直接读写，仅能通过 `ctx.http.fetch` 的 `useOAuthToken` / `useSessionCookies` 自动注入。
- **密钥只发给服务自己的接口地址**：用户的 API Key / `Authorization` 等密钥只允许发往服务自身的接口地址，**绝不附带到结果图片 URL、第三方对象存储或 CDN 下载请求中**，防止密钥泄漏。

### `ctx` 对象
每个导出函数首个参数都是 `ctx`：
- `ctx.id` / `ctx.manifest` / `ctx.config`（只读，已合并设置默认值）/ `ctx.hasWebSession`（布尔）。
- `await ctx.secrets.get(key)` -> `string`（空串表示未设置）；`await ctx.secrets.set(key, value)`（空串即删除）。
- `ctx.storage.get(key)` -> `string | null`、`ctx.storage.set(key, value)`、`ctx.storage.remove(key)`（**同步**，持久化于扩展私有存储文件，上限 1024 键 / 单值 1 MiB / 总计 4 MiB）。
- `await ctx.http.fetch(url, init?)`：
  - `init`：`{ method?, headers?, body?（字符串或对象，对象自动 JSON 序列化并补 Content-Type）, bodyBase64?, timeoutMs?, useSessionCookies?, useOAuthToken?, responseType?: "auto" | "text" | "base64" }`
  - 返回：`{ ok, status, statusText, headers（小写键名）, text, base64, isBinary, json() }`
- `await ctx.http.fetchJson(url, init?)`：非 2xx 时抛错，成功返回解析后的 JSON。**需要判断登录失效（401）时请用 `ctx.http.fetch`，不要用 `fetchJson`。**
- `ctx.toast(message, kind?)`：`kind` 为 `"info" | "success" | "warning" | "error"`。
- `ctx.ps`：仅在 Photoshop 宿主且声明了对应 `permissions.photoshop` 权限时存在（管理器里为 `undefined`）。

---

## 五、生图、取消、轮询与登录失效规则

### `generateImage(ctx, req)`
- `req` 字段：
  - `modelId`：模型 ID（不带 `ext:<extId>:` 前缀）
  - `task`：`"image"` | `"upscale"` | `"outpaint"` | `"erase"`（缺省 `"image"`）
  - `prompt`：提示词字符串
  - `isEditMode`：布尔值，是否编辑/图生图模式
  - `width`、`height`、`aspectRatio`、`resolution`、`quality`
  - `inputImages`：`string[]`，参考图/待编辑图（`data:image/...;base64,...`）
  - `maskImage`：`string | undefined`，`task === "erase"` 时的蒙版（data URL，**白色为要处理的区域**）
  - `params`：原始参数对象，包含模型 `controls` 中各控件的当前值（键为控件 `id`，被 `visibleWhen` 隐藏的控件仍传其当前值）；`requestId`：本次请求标识
  - `isCancelled()`：返回当前调用是否已被用户取消
- 返回值：`string`、`string[]`，或 `{ images?: string[], urls?: string[], url?: string }`。
- **不重复提交**：绝不在网络超时或状态不明时自动重试会扣费的任务创建请求；轮询查询状态可容忍短暂失败，但不要重发创建请求。
- **取消与 5 秒收尾**：宿主取消调用时，正在进行的请求会立即中断；随后有 **5 秒收尾时间**，此时 `req.isCancelled()` 为真，新发起的 `ctx.http.fetch` 仍可用，供扩展调用服务商的取消任务接口后尽快退出；5 秒后强制终止。轮询等待前与每次请求后都应检查 `req.isCancelled()`。
- **临时链接及时下载**：若服务商返回短期有效 URL、签名链接或需登录态才能访问的图片地址，必须在 `generateImage` 返回前用 `ctx.http.fetch(url, { responseType: "base64" })` 立即下载并转为 `data:image/<mime>;base64,...` 返回，防止过期失效。**下载结果图片时不要附带 `Authorization` 等用户密钥**（图片链接常托管在第三方存储/CDN，携带密钥会造成泄漏）。

### 登录失效的唯一判断方式
- 携带 `useOAuthToken: true` 或 `useSessionCookies: true` 的请求，在没有可用凭据或续期被服务端拒绝时，`ctx.http.fetch` 不抛错，直接返回 `status === 401` 的响应。
- **只按 `res.status === 401` 判断登录失效**，绝不在错误文字里查找 `"401"`、`"未登录"`、`"unauthorized"` 等字样；**`403` 不算登录失效**（属于无权限或额度不足）。
- 在 `runProviderAction` 中遇到 `res.status === 401`，返回 `{ success: false, authExpired: true }`（界面仅切换为未登录样式，不删除凭据）。

---

## 六、Photoshop 工具（`ctx.ps`）与安全规则

除 `getActiveDocument` 外均为异步方法：

| 方法 | 同步/异步 | 所需权限 | 说明 |
| --- | --- | --- | --- |
| `ctx.ps.getActiveDocument()` | 同步 | `read` | 返回 `{ id, title, width, height, selectedLayerIds, layers: [{ id, name, visible }] }`，无文档返回 `null` |
| `await ctx.ps.getLayers()` | 异步 | `read` | 整棵图层树自上而下平铺数组，元素见下表 |
| `await ctx.ps.exportLayer(layerId)` | 异步 | `read` | 导出指定图层，返回 PNG `data:image/png;base64,...` |
| `await ctx.ps.batchPlay(descriptors, { historyName })` | 异步 | `batchPlay` 或 `write` | 批量执行 PS 动作；传入 `historyName` 将该批操作在 PS 历史记录里合并为一步 |
| `await ctx.ps.placeImage(dataUrl, { name })` | 异步 | `write` | 将 `data:image/...;base64,...` 置入当前文档（支持 png/jpg/webp/gif/svg） |

#### `getLayers()` 返回元素字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` | 图层 ID |
| `name` | `string` | 图层名称 |
| `kind` | `string` | 图层类型（如像素、文字、编组、调整图层等） |
| `visible` | `boolean` | 是否可见 |
| `locked` | `boolean` | 是否锁定 |
| `selected` | `boolean` | 当前是否被选中 |
| `parentId` | `number \| null` | 所属父编组 ID，顶层为 `null` |
| `depth` | `number` | 嵌套层级深度（顶层为 `0`） |
| `isBackground` | `boolean` | 是否为背景图层 |
| `bounds` | `{ left, top, right, bottom, width, height }` | 图层边界（像素） |
| `clipped` | `boolean` | 是否为剪贴蒙版图层 |
| `hasMask` | `boolean` | 是否带有图层蒙版或矢量蒙版 |
| `hasEffects` | `boolean` | 是否带有图层样式/效果 |
| `isEmpty` | `boolean` | 是否为空图层；**判断空图层必须以 `isEmpty` 为准**，不要自行按 `bounds` 为 0 推断 |

### 工具开发硬性要求
- **一步撤销**：涉及修改文档的多步操作尽量合并进一次 `batchPlay` 并传入清晰的 `historyName`，确保用户一步撤销即可还原。
- **删除类操作必须二次确认**：涉及删除图层、清空内容或覆盖原图时，首次调用（`!params?._confirmed`）禁止执行删除，先统计受影响对象并返回：
  ```js
  return {
    success: true,
    confirm: {
      message: "将删除 3 个隐藏图层，确认继续吗？",
      label: "确认删除",
    },
  };
  ```
  面板会显示提示与确认按钮；用户点击后宿主会以原参数附带 `params._confirmed = true` 再次调用，此时再执行实际删除。
- **拿不准不删**：对背景层、锁定层、非空编组或无法确认是否无用的图层，默认跳过保留并在结果中告知用户，宁漏删不误删。

---

## 七、面向用户的文字规范

- 扩展 `name`、`description`、模型名、工具名、设置项 `label` 用普通话说清能做什么。
- **禁止**对用户展示技术词（API、SDK、MCP、OAuth、Cookie、Token、JSON、Base64、HTTP、接口路径等）、扩展 ID、版本号或“官方”字样。
- 错误提示与返回消息要直接告诉用户**下一步怎么办**（例如“请先在管理器中填写密钥”“登录已失效，请重新登录”“请先在 Photoshop 中打开文档”）。

---

## 八、最小完整可运行示例

以下是一个可直接打包安装并运行的示例扩展（含动态模型、余额查询、生图、取消检查、401 判断与图片及时转存）。

### `manifest.json`

```json
{
  "schemaVersion": 1,
  "id": "demo.image-service",
  "name": "示例生图服务",
  "version": "1.0.0",
  "author": "示例作者",
  "description": "连接在线生图服务，在创作页按描述生成图片。",
  "entry": "connector.js",
  "auth": {
    "type": "apiKey",
    "label": "密钥"
  },
  "settings": [
    {
      "id": "apiKey",
      "label": "服务密钥",
      "type": "password",
      "placeholder": "粘贴服务密钥",
      "secret": true
    },
    {
      "id": "baseUrl",
      "label": "服务地址",
      "type": "url",
      "default": "https://api.example.com/v1",
      "advanced": true
    }
  ],
  "permissions": {
    "network": ["api.example.com"]
  },
  "contributes": {
    "provider": {
      "id": "demo-image",
      "name": "示例生图服务",
      "dynamicModels": true
    },
    "models": [
      {
        "id": "demo-image-v1",
        "name": "通用生图",
        "kind": "image",
        "capabilities": ["generate", "edit", "ref_images"],
        "supportedRatios": ["1:1", "16:9", "9:16", "4:3", "3:4"]
      }
    ],
    "providerActions": [
      { "id": "balance", "name": "查询余额" }
    ]
  }
}
```

### `connector.js`

```js
function getBaseUrl(ctx) {
  return String(ctx.config.baseUrl || "https://api.example.com/v1")
    .trim()
    .replace(/\/+$/, "");
}

async function requireApiKey(ctx) {
  const key = String((await ctx.secrets.get("apiKey")) || "").trim();
  if (!key) {
    throw new Error("请先在管理器的「服务与扩展」中填写服务密钥");
  }
  return key;
}

function authHeaders(apiKey) {
  return {
    Authorization: "Bearer " + apiKey,
    Accept: "application/json",
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function downloadAsDataUrl(ctx, url) {
  // 下载结果图片不携带 Authorization 等密钥，避免向第三方对象存储泄漏凭据
  const res = await ctx.http.fetch(url, {
    method: "GET",
    responseType: "base64",
    timeoutMs: 60000,
  });
  if (!res.ok || !res.base64) {
    throw new Error("图片下载失败，请重试");
  }
  const ct = String(res.headers["content-type"] || "image/png").split(";")[0].trim();
  const mime = ct.startsWith("image/") ? ct : "image/png";
  return "data:" + mime + ";base64," + res.base64;
}

export async function listModels(ctx) {
  const apiKey = await requireApiKey(ctx);
  const res = await ctx.http.fetch(getBaseUrl(ctx) + "/models", {
    method: "GET",
    headers: authHeaders(apiKey),
    timeoutMs: 20000,
  });
  if (res.status === 401) {
    throw new Error("密钥无效或已失效，请在管理器中重新填写");
  }
  if (!res.ok) {
    throw new Error("获取模型列表失败，请稍后重试");
  }
  const data = res.json();
  const list = Array.isArray(data && data.models) ? data.models : [];
  return list
    .filter((m) => m && m.id && m.name)
    .map((m) => ({
      id: String(m.id),
      name: String(m.name),
      kind: m.kind || "image",
      capabilities: m.capabilities || ["generate", "edit"],
      supportedRatios: m.supportedRatios || ["1:1", "16:9", "9:16"],
    }));
}

export async function runProviderAction(ctx, actionId) {
  if (actionId !== "balance") {
    return { success: false, message: "暂不支持该操作" };
  }
  const apiKey = String((await ctx.secrets.get("apiKey")) || "").trim();
  if (!apiKey) {
    return { success: false, authExpired: true };
  }
  const res = await ctx.http.fetch(getBaseUrl(ctx) + "/account/balance", {
    method: "GET",
    headers: authHeaders(apiKey),
    timeoutMs: 15000,
  });
  if (res.status === 401) {
    return { success: false, authExpired: true };
  }
  if (!res.ok) {
    return { success: false, message: "余额查询失败，请稍后重试" };
  }
  const data = res.json();
  return {
    success: true,
    details: [{ label: "余额", value: String(data.balance ?? "0") }],
  };
}

export async function generateImage(ctx, req) {
  if (req.isCancelled && req.isCancelled()) {
    throw new Error("已取消");
  }
  const apiKey = await requireApiKey(ctx);
  const baseUrl = getBaseUrl(ctx);
  const headers = authHeaders(apiKey);
  const prompt = String(req.prompt || "").trim();
  if (!prompt && req.task !== "upscale" && req.task !== "erase") {
    throw new Error("请先输入画面描述");
  }

  const payload = {
    model: req.modelId,
    task: req.task || "image",
    prompt,
    aspect_ratio: req.aspectRatio || "1:1",
  };
  if (Array.isArray(req.inputImages) && req.inputImages.length > 0) {
    payload.images = req.inputImages;
  }
  if (req.task === "erase" && req.maskImage) {
    payload.mask = req.maskImage;
  }

  const createRes = await ctx.http.fetch(baseUrl + "/tasks", {
    method: "POST",
    headers,
    body: payload,
    timeoutMs: 60000,
  });
  if (createRes.status === 401) {
    throw new Error("密钥无效或已失效，请在管理器中重新填写");
  }
  if (createRes.status === 403) {
    throw new Error("当前账号无权使用该模型或余额不足");
  }
  if (!createRes.ok) {
    throw new Error("提交生成失败，请稍后重试");
  }

  const created = createRes.json();
  const taskId = created && created.taskId ? String(created.taskId) : "";
  let rawImages = Array.isArray(created && created.images) ? created.images : [];

  if (taskId && rawImages.length === 0) {
    try {
      for (let i = 0; i < 90; i++) {
        if (req.isCancelled && req.isCancelled()) {
          throw new Error("已取消");
        }
        await sleep(1000);
        if (req.isCancelled && req.isCancelled()) {
          throw new Error("已取消");
        }
        const pollRes = await ctx.http.fetch(
          baseUrl + "/tasks/" + encodeURIComponent(taskId),
          { method: "GET", headers, timeoutMs: 20000 },
        );
        if (pollRes.status === 401) {
          throw new Error("密钥无效或已失效，请在管理器中重新填写");
        }
        if (!pollRes.ok) {
          continue;
        }
        const state = pollRes.json();
        if (state.status === "failed") {
          throw new Error("生成失败，请修改描述或稍后重试");
        }
        if (state.status === "succeeded" && Array.isArray(state.images)) {
          rawImages = state.images;
          break;
        }
      }
    } catch (err) {
      if (req.isCancelled && req.isCancelled()) {
        // 5 秒收尾期内通知服务端停止任务，避免继续扣费
        try {
          await ctx.http.fetch(
            baseUrl + "/tasks/" + encodeURIComponent(taskId) + "/cancel",
            { method: "POST", headers, timeoutMs: 3000 },
          );
        } catch (_) {}
      }
      throw err;
    }
  }

  const outputs = [];
  for (const item of rawImages) {
    if (req.isCancelled && req.isCancelled()) {
      throw new Error("已取消");
    }
    if (typeof item !== "string" || !item.trim()) continue;
    const val = item.trim();
    if (val.startsWith("data:image/")) {
      outputs.push(val);
    } else if (val.startsWith("https://") || val.startsWith("http://")) {
      outputs.push(await downloadAsDataUrl(ctx, val));
    }
  }

  if (outputs.length === 0) {
    throw new Error("未收到生成的图片，请稍后重试");
  }
  return outputs;
}
```

---

## 九、打包成 `.hjps` 与自检清单

### 打包方法
`.hjps` 就是标准 ZIP 文件，**`manifest.json` 和 `connector.js` 必须直接在压缩包根目录**（不要把整个父文件夹压进去，也不要包含 `.DS_Store` 等隐藏文件）：

- **macOS / Linux**：
  ```bash
  cd my-extension-dir && zip -r ../my-extension.hjps manifest.json connector.js
  ```
- **Windows (PowerShell)**：
  ```powershell
  Compress-Archive -Path .\manifest.json, .\connector.js -DestinationPath .\my-extension.zip -Force
  Move-Item -Force .\my-extension.zip .\my-extension.hjps
  ```

安装方式：双击 `.hjps` 文件，或直接拖入「痕迹AI - PS版」管理器窗口，Photoshop 悬浮窗会自动加载生效。

### 交付自检清单
- [ ] 所有接口地址、请求参数与响应字段均已核实，无编造内容。
- [ ] `manifest.json` 位于 ZIP 根目录，含 `schemaVersion: 1`、合规 `id`、`name`、`version`、`entry`，且不含 `trust` 字段。
- [ ] `permissions.network` / `permissions.photoshop` 坚持最小权限，未写 `"*"`。
- [ ] 模型正确设置了 `kind`（`"image"` / `"upscale"` / `"outpaint"` / `"erase"`）；余额/状态类操作写在 `providerActions`，未混入 `tools`。
- [ ] 同系列存在新旧多版本模型时，仅保留最新版默认显示，旧版本标记 `defaultHidden: true`。
- [ ] 代码不使用 Node API、DOM、全局 `fetch` 或 npm 包；仅按 `res.status === 401` 判断登录失效，不把 403 当失效。
- [ ] 密钥只发给服务自己的接口地址，下载结果图片时不携带 `Authorization` 等用户密钥。
- [ ] 异步生图不会重复提交扣费任务，支持 `req.isCancelled()` 并在取消收尾期停止远端任务，短期图片链接已及时下载为 data URL。
- [ ] PS 工具修改文档已传 `historyName` 支持一步撤销，删除类操作已实现二次确认（`_confirmed`）且拿不准不删。
- [ ] 面向用户的名称、描述和错误提示全部用通俗中文，不含技术词、扩展 ID、版本号或“官方”。
