# RunningHub · 供应商基础文档

| 项目 | 内容 |
|---|---|
| 最后更新 | 2027-01-02 |
| 供应商类型 | 云端 AI 应用与 ComfyUI 工作流平台（内置引擎，非 `@henjicc/ai-sdk`） |
| 项目内 `providerId` | `runninghub` |
| 模型 ID 约定 | `runninghub:app:<19位编号>`、`runninghub:workflow:<19位编号>`（全程字符串，禁止转 Number） |
| 国内站域名 | `https://www.runninghub.cn` |
| 国际站域名 | `https://www.runninghub.ai` |
| 鉴权 | `Authorization: Bearer <API Key>`；旧版任务与查询接口同时在 body / query 传 `apiKey`（账户状态为小写 `apikey`） |
| 凭据键 | 国内站 `api_key_runninghub`（服务商键 `runninghub`）；国际站 `api_key_runninghub-intl`（服务商键 `runninghub-intl`） |
| 站点偏好键 | 共享 prefs `runninghub_site`（`"cn"` \| `"intl"`，默认 `"cn"`） |
| 支持范围 | 仅创作页（AI 应用 + ComfyUI 工作流生图）；不做模型 API、不做 LLM 提示词润色、不走 `/proxy/` 原生 ComfyUI 接口 |

## 1. 国内站与国际站区别

| 维度 | 国内站 (`cn`) | 国际站 (`intl`) |
|---|---|---|
| API 域名 | `https://www.runninghub.cn` | `https://www.runninghub.ai` |
| 获取 API Key 页面 | `https://www.runninghub.cn/enterprise-api/consumerApi` | `https://www.runninghub.ai/enterprise-api/consumerApi` |
| 账号 / 密钥 / 余额 | 独立 | 独立 |
| 结果图片 CDN 域名 | `rh-images.xiaoyaoyou.com` | `rh-hk-images.xiaoyaoyou.com` |
| 上传回链域名 | `rh-images-switch-1252422369.cos.ap-guangzhou.myqcloud.com` | 同左 |
| 接口路径 / 响应结构 / 错误码 | 一致，仅域名不同 | 一致，仅域名不同 |
| AI 应用编号 | 两站通用（同一编号可能返回不同语言名称） | 两站通用 |

本地保存的应用/工作流列表两站共用；切换站点后缓存仍可离线列出，若提交时提示参数不匹配（`803` / `433`），刷新条目即可同步最新节点定义。

## 2. 核心接口端点

| 用途 | 方法与路径 | 请求与响应要点 |
|---|---|---|
| 获取账户余额 | `POST /uc/openapi/accountStatus` | Body `{ apikey }`；响应 `data` 含 `remainPoint`、`remainCoins`、`remainMoney`、`currency`、`currentTaskCounts` |
| 获取 AI 应用参数定义 | `GET /api/webapp/apiCallDemo?apiKey=...&webappId=...` | 响应 `data` 含 `webappName`、`nodeInfoList`、`accessEncrypted` |
| 获取工作流 API JSON | `POST /api/openapi/getJsonApiFormat` | Body `{ apiKey, workflowId }`；响应 `data.prompt` 为 ComfyUI API 格式 JSON 字符串 |
| 二进制文件上传 | `POST /openapi/v2/media/upload/binary` | `multipart/form-data` 字段 `file`；**失败文案字段为 `message` 而非 `msg`**；成功返回 `data.fileName` 供 `LoadImage` 节点使用 |
| 发起 AI 应用任务 | `POST /task/openapi/ai-app/run` | Body `{ apiKey, webappId, nodeInfoList }`；`webappId` 全程字符串；返回 `data.taskId` |
| 发起工作流任务 | `POST /task/openapi/create` | Body `{ apiKey, workflowId, nodeInfoList }`；`workflowId` 全程字符串；返回 `data.taskId` |
| 查询任务结果 V2 | `POST /openapi/v2/query` | Body `{ taskId }`；看 `status`（`CREATE`/`QUEUED`/`RUNNING`/`SUCCESS`/`FAILED`）、`errorCode`、`errorMessage`、`results[].{ url, outputType }` |
| 取消任务 | `POST /task/openapi/cancel` | Body `{ apiKey, taskId }`；`code=0` 成功，`code=807` 表示任务不存在或已结束 |

## 3. 响应与错误处理要点

- **HTTP 状态几乎恒为 200**：必须检查响应体 `code`（`0` 为成功，非 `0` 为失败）；`/openapi/v2/query` 即使 HTTP 200 也可能返回非空 `errorCode`（如 `806`）。
- **19 位编号精度保护**：`webappId`、`workflowId`、`taskId` 均为 19 位雪花 ID，JSON 解析前对裸大整数加引号，全程以 `string` 存储和传输，绝不转 JS `Number`。
- **上传与结果下载**：
  - 上传后取 `data.fileName` 填入 `nodeInfoList` 的 `fieldValue`。
  - 结果图片下载**不携带 `Authorization` 密钥头**；下载失败仅重试下载或通过检查点恢复重试下载，绝不重新提交任务。
  - 若任务仅返回视频/音频等非图片结果，明确报错提示。
- **提交幂等与恢复**：
  - 提交任务绝不自动盲重；传输中断或状态不明时报错提示“可能已提交并扣费，请到 RunningHub 任务记录查看”。
  - 仅明确返回未创建任务的并发满错误（`421` / `415`）时退避排队，最长约 10 分钟，期间可取消。
  - 提交途中取消不中断提交请求：拿到 `taskId` 后再调用取消接口，避免远端任务无人认领。
  - 轮询遇到 `1003` / `1005` / `1010` / `1011` / `500` / `1000` 视为短暂失败，累计约 2 分钟才放弃并保留检查点；`804` / `813` 表示运行中 / 排队中，不是错误。
  - 检查点 `checkpoint.engine = "runninghub"` 记录 `taskId` 与提交时的 `site`；重启恢复时强制使用提交时站点及对应密钥查询 `/openapi/v2/query`，与当前站点设置无关。

### 常见错误码映射

| 错误码 | 含义 | 处理建议 |
|---|---|---|
| `802` / `806` / `811` / `1002` / `332` / `401` / `301 (user not exist)` | 密钥无效或用户不存在 | 检查密钥及国内站/国际站是否选错 |
| `801` | 免费用户不支持 API | 升级账户或改用企业级密钥 |
| `416` / `812` | 余额不足 | 充值后重试 |
| `421` / `415` / `1520` | 并发已满 | `421`/`415` 允许有限等待重试；超限后提示稍后重试 |
| `810` | 工作流未保存或未运行 | 在 RunningHub 网页端保存并手动运行一次 |
| `901` / `380` | AI 应用 / 工作流不存在 | 核对链接或编号 |
| `803` / `433` | 节点参数不匹配或校验失败 | 在设置中刷新应用/工作流定义后重试 |
| `435` | 所选机器规格不可用 | 换用其他“运行机器”规格 |
| `1501` / `1505` | 内容审核未通过 / 禁止生成写实真人 | 调整提示词或参考图 |

## 4. 参数映射规则

- **AI 应用（`nodeInfoList`）**：
  - `IMAGE`：按顺序映射画布图与参考图；有图片输入但一张未提供时提交前报错；图片少于字段数时其余保留默认值。
  - `STRING`：主提示词字段对应提示词框（留空沿用应用默认值）；其余文本字段转为 `textfield` 控件。
  - `LIST`：从 `fieldData` 解析选项（支持对象数组 `name`/`index`/`description` 并忽略含 `default` 的项，及 `[[...], {...}]` 形式），转为 `picker` 控件；标签优先 `description`。
  - `INT` / `FLOAT` / `NUMBER`：转为 `number` 控件；`BOOLEAN` / `SWITCH`：转为 `toggle` 控件。
  - `AUDIO`、`VIDEO` 及未识别类型：保留默认值，不阻断整个应用。
- **ComfyUI 工作流（`getJsonApiFormat`）**：
  - 复用 `infrastructure/comfyui/graph-analyzer.ts` 识别提示词、图片输入和采样参数；原 JSON 中值为数组（`[nodeId, slot]`）的连线字段绝不暴露或修改。
  - 仅当能唯一识别空潜空间节点且宽高为数值时，才显示插件自带“输出比例”，并按工作流原总像素量换算、8 像素对齐；识别不到及所有 AI 应用均隐藏自带比例。
- **运行机器**：标准 24G 不传 `instanceType`，48G 传 `plus`，84G 传 `ultra`。

## 5. 项目实现位置

| 职责 | 路径 |
|---|---|
| 客户端、映射、存储、桥接与运行时 | `src/infrastructure/runninghub/` |
| 服务商登记与双站密钥/站点存取 | `src/infrastructure/storage/index.ts`、`src/infrastructure/storage/plugin-reset.ts` |
| 生成编排与检查点恢复 | `src/core/use-cases/run-generation.ts`、`src/features/task-center/generation-lifecycle.ts`、`src/store/task-store.ts`、`src/store/task-persistence.ts` |
| 悬浮窗 RPC 与快照 | `src/webview-bridge/host/rpc/runninghub.ts`、`src/webview-bridge/host/snapshot.ts` |
