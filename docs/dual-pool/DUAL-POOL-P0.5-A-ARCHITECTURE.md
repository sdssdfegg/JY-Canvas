# DUAL-POOL-P0.5-A · 客户自有资源中心架构设计

> 状态：设计稿，未实现。基线：main / b369ae81337034e08a0615dec20d5678f8032489。证据口径：E1=指定 Commit 源码/仓库文档；E2=官方公开文档；不把 E1/E2 等同于真实运行 E3/E4。

## 1. 架构裁决

新增独立 Customer Resource Hub（CRH）客户资源管理域，只管理客户自己持有或明确授权的供应商账号及其客户资源：账号身份、授权状态、客户凭据引用、客户资源注册、模型版本、能力证据、客户额度观察和客户资源任务。CRH 不管理、不注册、不代理、不记账任何画板收费资源。它不是静音中转站的新渠道，不是 V207 智能执行架构的 Provider/KEY/Gateway 扩展，也不替换现有模型调用链。

- CRH 内所有 ResourceDescriptor、QuotaPool、客户凭据引用和 CRH Task 的 resourceOwner 固定为 customer。画板资源继续由现有 api-gateway、channel.js、billing-gateway.js 及现有模型/渠道配置管理，绝不注册进 CRH；其凭据、额度账本、任务与计费仍归现有系统。
- CRH 默认关闭。未启用、未配置、授权失败、故障或资源未知时，原有功能继续走原链路，CRH 不得自动介入。
- CRH 只为客户资源调用校验并签发 customer-scoped ExecutionGrant，绑定 customer owner、provider/account/resource/model/version/quota/task；不得签发 canvas grant。画板收费资源继续使用现有授权与计费门禁。
- 资源来源由用户明确选择。客户额度耗尽/未知/供应商故障/超时，不得自动回落到画板收费资源。
- 账号授权、模型发现、能力检测、额度查询是不同事实。不得以授权成功推断全模型/图像/视频/视觉/编辑能力。
- 本阶段只设计，不新增 OAuth 回调、不保存真实 Token、不调用供应商 API、不修改业务代码。

## 2. 指定基线架构核验（E1）

### 应用形态
- Vite + React + Express + Node.js；不是 Electron。证据：package.json、server/app.js、server/index.js。
- server/index.js 调用 app.js 的 attachFrontend / listenOnPort；开发模式由 app.js 创建 Vite server。CRH 不得依赖 Electron safeStorage。

### 现有成熟功能与调用链
| 子系统 | 指定基线真实路径/关系 | 保护边界 |
|---|---|---|
| 静音中转站注册 | server/features/api-gateway/gateway-registry.js → gateways/jingyin-online.js；billingMode=gateway、billingChannelId=jingyin-gateway | 只属于现有画板中转站资源 |
| 图像 | server/app.js → registerImagesRoutes → server/routes/images.routes.js → server/channel.js 模型/线路归一化 → server/core/image-concurrency.js → server/core/billing-attempts.js → server/billing-gateway.js | 不让 CRH 接管现有选线、请求、计费 |
| 视频 | server/app.js → registerVideosRoutes → server/routes/videos.routes.js → server/video-config.js / billing-gateway.js / video-route-session.js | 保留现有视频计费门禁与任务会话 |
| 文本模型 | server/core/ai-chat-shared.js 的 postChatCompletion({baseUrl,apiKey,body,signal})；各业务调用方自行构造请求体 | V207 既有共享请求壳，不是客户账号管理域 |
| API Key 工具 | server/features/auth/api-key.js 仅规范化输入；server/core/image-error-policy.js 的 resolveApiKey 调用它 | 不扩展为 CRH Token 仓库 |
| 前端设置 | src/shared/app-defaults.js 定义 jingyin-internal-settings-v3；src/features/settings/settings-state.js、src/features/storage/storage-store.js 读写 | 现有前端设置存储不是安全凭据库 |
| 运行时数据 | server/core/app-paths.js 定义 rootDir/dataDir/appSettingsFile；server/core/app-settings.js 当前管理 app-settings.json 的 saveDirectory | 只可新增独立子域目录，不能复用设置文件保存秘密 |
| 详情任务 | server/features/detail-studio/generation/orchestrator.js → task-model.js / task-store.js；task-store 使用 detailStudioGenerationTasksDir | 有独立状态机/幂等/存储；CRH 不依赖旧 DetailStudio |
| 画布 Agent | server/app.js 注册 registerAiCanvasAgentRoutes；V207-01 说明当前为动作规划+前端白名单应用，不直接自动生图 | 未来只允许在明确功能边界接入 |

### 当前资源与存储边界
- src/shared/app-defaults.js 的 defaultState 含 apiKey，STORAGE_KEY 为 jingyin-internal-settings-v3；不得把新增客户 Token 写入此键或 localStorage。
- 图像/视频端点当前从请求参数读取现有 API Key，经 resolveApiKey 规范化；它不是账号身份、OAuth 授权或客户资源注册模型。
- server/core/app-paths.js 是数据根路径出口；DetailStudio 已用 data/detail-studio/generation/tasks 独立隔离。CRH 应使用独立 data/customer-resource-hub 子目录，不能共表。
- server/core/image-error-policy.js 的 sanitizeClientDiagnosticValue 会隐藏 key/token/authorization 字段；新域仍需日志白名单，不能把现有脱敏器当唯一防护。

## 3. V207 冲突解释

V207-01/02/03 审查的是现有智能执行架构（Agent/Skill/Tool/Context/Model Adapter）。V207-02“不新增第二套 Provider/KEY/网关”的目的，是防止智能执行层为文本/图像模型调用再造一套与 postChatCompletion、/api/images、全局 KEY 和渠道目录并行的模型执行出口。

CRH 处理的是不同问题：客户拥有哪些外部账号/授权/凭据/额度，以及用户选择哪份资源。裁决：
1. 不推翻 V207；Agent/Tool/Context/Orchestration 仍按 V207 既定方向演进。
2. 不把客户账号塞入现有 api-gateway/auth/channel/billing-gateway，不增加新的 billingMode 或中转站渠道。
3. 客户 provider adapter 只适配其官方 API，不得成为可接管画板现有请求的通用转发网关。
4. 未来单一功能可显式请求 CRH 签发资源执行许可；只允许该次请求使用已选资源，不做全局 hook 或隐式 fallback。
5. 若未来作为 V207 Tool 暴露，只能注册窄范围、owner 显式的资源选择/执行 Tool，不修改全局模型适配器和成熟任务内核。

## 4. 推荐目录（设计建议，未创建）

server/features/customer-resource-hub/
- domain/：resource-contract.js、owner-policy.js、model-identity.js
- accounts/：account-store.js、account-service.js
- providers/：provider-registry.js；volcengine-ark/；workbuddy-openapi/；workbuddy-cli/
- credentials/：credential-vault.js、credential-ref.js、platform/windows-credential-manager.js、macos-keychain.js、linux-secret-service.js
- resources/：resource-registry.js
- models/：model-catalog-store.js、model-version-map.js
- capabilities/：capability-probe.js、capability-policy.js
- quotas/：quota-pool-store.js、quota-observer.js
- tasks/：task-store.js、task-state.js
- routing/：explicit-resource-selector.js、execution-grant.js
- settings/：settings-store.js
- tests/：contract/、isolation/、security/、provider-fixtures/

前端建议 src/features/customer-resource-hub/{api,components,state,pages}/。持久化元数据建议 data/customer-resource-hub/；Token 只进 OS Vault，JSON/数据库只存 opaque credentialRef。具体 store 实现须在 P0.5-B 结合现有 task-store-core、备份与迁移策略再定。不得放入静态资源目录。

## 5. 模块职责

| 模块 | 唯一职责 | 禁止 |
|---|---|---|
| accounts | 账号身份、授权 scope、连接/撤销/删除状态 | 存 Token 原文、推断模型能力 |
| providers | 官方协议适配与供应商元数据 | 改写画板渠道候选/全局网关 |
| credentials | OS Vault 存取/轮换/删除，输出引用 | 前端读取秘密、日志输出秘密 |
| resources | 注册账号×资源×owner | 用显示名称作为唯一键 |
| models | 模型 ID、来源、版本、供应商模型名 | 同名模型覆盖/隐式别名 |
| capabilities | 按版本和证据检测能力/模态/约束 | 授权成功即全能力 |
| quotas | 独立额度池、状态、观察时间与可信度 | 未知余额显示为有余额/跨 owner 汇总 |
| tasks | CRH 生命周期与 owner 快照 | 与 DetailStudio 共用任务表 |
| routing | 仅校验客户资源选择并签发 customer-scoped ExecutionGrant | 注册/选择 canvas 资源、签发 canvas grant、自动跨 owner fallback |
| settings | CRH 独立启停与展示偏好 | 写入 jingyin-internal-settings-v3 |

## 6. 数据契约

ResourceDescriptor 最少字段：
- resourceId（CRH 唯一 ID）、providerId、accountId、resourceOwner（固定 customer；canvas 不属于本契约）
- logicalModelId、providerModelId、modelVersion
- capabilities[]、inputModalities[]、outputModalities[]、constraints
- pricing {state: free/paid/unknown/unavailable, currency?, unit?, amount?, evidenceUrl?, observedAt?}
- quotaPoolId、availability {state: available/degraded/unavailable/auth_required/disabled/unknown, checkedAt?, reasonCode?}
- credentialRef（Vault opaque ref 或 null）、evidence（verified/partial/unknown/blocked）、evidenceRefs[]

模型身份至少使用 providerId + providerModelId + modelVersion + resourceId；logicalModelId 仅作 UI 分组。显示名不得用于最终匹配。同名不同版本、同模型不同来源都必须保留为独立记录。

CapabilityEvidence 记录 capabilityId、supported(true/false/unknown)、evidenceType(official_catalog/provider_probe/observed_task/manual_assertion)、evidenceRef、observedAt、modelVersion。模态独立记录 text/image/audio/video/file/structured-data。能力分别表达 chat、vision、image_generation、image_edit、video_generation、embedding、agent_task；未经验证即 unknown。

CRH QuotaPool 仅表示 customer owner 下由客户供应商账号提供或观察到的额度池，至少包括 quotaPoolId、resourceOwner（固定 customer）、providerId、accountId、poolKind(account/model/endpoint/subscription/task/unknown)、sharingScope(private/shared/unknown)、unit、limit/used/remaining/resetAt、state(free/paid/unknown/unavailable/exhausted)、observedAt、evidenceRef。账号可有多个池；共享池使用同一 ID，不能把观测值相加。画板额度不进入此结构。

CRH Task 创建时冻结 owner/provider/account/resource/model/version/quotaPool，且 CRH Task 只属于 customer owner。其状态建议 draft → awaiting_user_confirmation → queued → running → succeeded/failed/cancelled/needs_confirm/unknown_terminal。

- awaiting_user_confirmation 仅表示该 customer 资源任务自身尚需用户完成授权或确认（例如客户账号授权、客户资源使用授权或该 customer 任务自身的必要确认）；它不是画板收费确认状态。
- canvas 收费确认不属于 CRH Task，不得映射为、触发或复用 CRH 的 awaiting_user_confirmation 或其他任务状态。
- canvas 收费确认记录、确认状态、收费 attempt 与计费账本全部由现有画板收费系统管理；CRH 不保存、不签发、不消费、不读取、不核验任何 canvas 收费确认记录，也不管理其 attempt 或账本。
- customer 与 canvas 的任务状态机、确认状态、attempt 和账本相互独立，不得混用、映射或跨 owner 复用。canvas 任务及其收费状态继续由现有画板系统管理，不属于 CRH Task。
- customer 上游请求已发出但响应不确定时，CRH customer Task 进入 needs_confirm，先查询对应客户供应商任务状态；无查询能力则须按 customer 任务规则人工确认后才能发起新 attempt。此规则不适用于 canvas 收费确认/attempt。

## 7. 供应商适配边界

### 火山方舟 API Key
- 官方文档确认 ModelArk API Key 用于模型 API 鉴权，OpenAI 兼容 Base URL 为 https://ark.cn-beijing.volces.com/api/v3；官方提示泄露 API Key 会导致他人消耗模型用量。
- 官方 Models API GET /api/v3/models 返回当前账号可见模型版本、领域、能力、模态、Token 限制和支持 API；按账号实际结果建目录，不靠名称猜能力。
- ListModelInferenceLimits 查询模型推理限额仅支持 Access Key 鉴权，不是 ModelArk API Key。只接 API Key 时余额/额度标 unknown；调用时遇到限额错误可记录 exhausted/limited 证据。
- 官方用量上限有模型级与推理接入点级两层；不能把两个池相加。图像生成与编辑也必须分别核验。

### WorkBuddy Open API OAuth 2.1
- 官方文档描述 Authorization Code Flow：第三方应用注册取得 clientId/clientSecret；回调 code 单次使用、有效 10 分钟，state 用于 CSRF 校验；token 响应含 access_token、expires_in、refresh_token、scope、open_id。
- refresh_token 用于续期；官方明确 client_secret 不得暴露到前端/客户端代码。每个接口按实际 scope 授权，不能把授权成功视为全权限。
- 官方 API 类别包括 UserProfile、Local Assistant、Cloud Task、ACP Channel、Session Artifacts；这不是通用模型清单或通用图像/视频 API，不得宣称可选用所有 WorkBuddy 模型。
- Cloud Task 有任务状态字段；ACP token 有独立有效期，可能需重新查询任务获取新 token。HTTP 创建成功不等于任务完成。
- **前置 UNKNOWN/BLOCKER**：已核验公开文档未说明本地桌面/Node public-client、PKCE 或安全的 client_secret 托管方式。不得把应用 client_secret 打包发给客户。P0.5-B 必须先取得官方 public-client/PKCE 或可信后端兑换方案证据，否则 OAuth 实施 BLOCKED。

### WorkBuddy Local Assistant
- 官方 Open API 将本地助理列为独立 API 能力：OAuth token + user.localassistant.readable / user.localassistant.invokable scope，可查询 PC 助理在线状态、发消息、查询历史。
- 作为 WorkBuddy OAuth 账号下的独立 capability adapter，不是另一套模型供应商账号。在线状态不等于执行成功；发消息受理不等于任务完成。
- 官方接口未证明其内部实际模型 ID/版本、图像编辑能力或计费归属可被调用方查询；缺少字段时一律 unknown，不得伪装模型目录。

### WorkBuddy CLI HTTP API Beta
- 官方 CLI 文档将 HTTP API 标为 Beta，公开 REST /api/v1/* 与 ACP SSE/JSON-RPC，通过 codebuddy --serve 启动。
- 默认密码认证；API 请求需 Authorization Bearer 或等价凭据及 X-CodeBuddy-Request: 1，并受 CORS allowlist 限制。接口含 Agent runs、sessions、PTY、process、文件读写等高权限能力。
- 这不是 Open API OAuth，也不是方舟 API Key。凭据属于本机 CLI 服务访问认证；仅允许 loopback，用户明确启用；禁止自动 --auth none、LAN/公网暴露。
- 仅作为本地 Agent 执行端，不推断图像生成/编辑模型能力。Beta 版本必须展示，记录 CLI/API 版本。process/files/PTY 未来必须有路径白名单、命令授权、最小权限和用户确认。

### 豆包个人网页/桌面账号
BLOCKED/UNKNOWN。无已核验官方授权 API 证据。禁止 Cookie 注入、浏览器凭据读取、本地会话抓取、绕过登录/风控或模拟个人账号网页操作。

## 8. 双资源来源展示、独立执行路径与逐任务收费确认

### 8.1 展示层与底层所有权分离

如产品需要在同一资源选择界面展示两类选项，只允许建立独立只读展示投影（建议 UnifiedResourceOption），用于呈现名称、来源标签、模型版本、能力摘要、费用提示和可用状态。它是 UI view-model，不是资源注册表、ResourceDescriptor、QuotaPool，也不保存凭据或执行权限。

customer option 只从 CRH 的 customer ResourceDescriptor 投影；canvas option 只从现有画板资源/模型渠道配置投影。CRH 不读取、复制或注册 canvas 底层凭据和额度账本。同名模型不得合并成一个可执行资源。选择后必须按 sourceOwner 分流。

### 8.2 两条独立执行路径

- customer：用户明确选择 customer option → CRH 服务端校验账号授权、客户资源、模型版本、能力证据和客户 QuotaPool → CRH 签发仅适用于 customer owner 的一次性 ExecutionGrant → 客户 provider adapter 执行。
- canvas：用户明确选择 canvas option → 现有画板资源系统解析模型/渠道 → 现有授权与计费门禁执行逐任务收费确认 → 现有画板请求链路执行。CRH 不参与此路径，不签发许可、不管理凭据、不查询或记账画板额度。

未选择来源时不自动选择；客户资源失败不得切换到 canvas。用户主动改选另一来源时，必须结束当前 attempt 并重新创建任务/确认，不复用原 owner 状态。

### 8.3 画板收费确认（由现有画板收费系统负责）

每一次可能产生画板收费的任务，都必须在实际发起收费调用前具备一条服务端可验证、一次性、任务级、输入级、参数级、价格规则级的确认记录。不能以“用户曾经同意过”“已启用画板资源”或“本次会话已确认”代替。

确认记录至少包含：
- confirmationId
- taskId
- resourceOwner（固定 canvas）
- providerId
- accountId
- resourceId
- providerModelId
- modelVersion
- inputFingerprint（规范化任务输入摘要）
- parameterFingerprint（所有影响执行或价格参数的摘要）
- pricingSnapshot（确认时价格、计价单位、币种、计费维度及来源证据快照）
- pricingRuleVersion
- confirmedAt
- confirmationStatus（pending / confirmed / cancelled / expired / consumed / revoked）

执行前服务端必须重新读取当前任务、资源、模型版本、输入、价格规则与参数，重新计算 fingerprint 并逐项核对。只有状态为 confirmed、未过期、未使用且所有绑定字段完全一致时，才允许创建收费 attempt。收费 attempt 创建与 confirmationStatus=consumed 必须原子化，防止并发重放。

以下情况必须使旧确认失效并重新确认：更换画板收费资源/provider/account/resourceId；更换模型或 modelVersion；修改任务输入；修改任何影响价格或执行范围的参数；价格或 pricingRuleVersion 变化；确认记录过期、已使用、被撤销或关联任务已取消。取消确认不扣费。没有有效确认记录不得发起画板收费调用。

客户资源确认与画板收费确认属于不同 owner 域，不得互相复用。客户资源授权、客户 API Key 有效、客户额度状态均不能替代 canvas 收费确认。

### 8.4 超时与收费 attempt

收费 attempt 发出后若超时、连接中断或服务重启，且无法证明供应商未执行，任务必须进入 needs_confirm / execution_unknown。不得自动创建新的收费 attempt，不得自动切换到 customer 或其他 canvas 资源。先按供应商可验证的 request/task ID 查询；没有可用查询证据时保留未知状态，等待用户明确处理。

### 8.5 账本与任务归属

CRH 只保存 customer owner 的资源任务与客户额度观察；画板收费账本、确认记录、attempt 和 usage 仍归现有画板系统。两边不共用 QuotaPool、凭据、任务主记录或幂等命名空间。跨来源 UI 展示只允许只读聚合，不允许合并账本或推导余额。

## 9. 最小接入点与严禁修改

未来可能的接入点（需独立任务授权）：新增 server/features/customer-resource-hub/**、src/features/customer-resource-hub/**；server/app.js 仅新增独立 route registrar；server/core/app-paths.js 经评审增加 customerResourceHubDir；具体业务仅在明确授权的单功能入口调用 CRH。

严禁作为 CRH 接入点：server/core/ai-chat-shared.js、server/channel.js、server/billing-gateway.js、server/features/api-gateway/**、server/features/auth/**、src/shared/app-defaults.js、src/features/settings/settings-state.js，以及现有图片/视频/换装/详情/画布 Agent 实现。除非后续任务书单独授权并完成影响审查。

## 10. 零回归策略

- CRH feature flag 默认关闭；无资源选择时旧请求完全不感知 CRH。
- CRH API/凭据/存储故障不得阻塞 Express 启动、前端加载或现有请求。
- 仅新资源选择入口和被授权的功能入口调用 CRH；禁止公共 AI 调用壳加入自动切换。
- 删除 CRH 账号只清理 CRH 元数据和对应 Vault 凭据，不碰原有设置、渠道、历史任务和素材。
- 独立测试覆盖 disabled、vault unavailable、OAuth failure、provider timeout、unknown quota、customer quota exhausted、canvas charge confirmation、owner mismatch、needs_confirm。
- 接入前后对旧请求体、选线顺序、重试策略、计费调用点、存储路径做基线比较；“页面能打开”不是回归证据。

## 11. 证据与官方参考

仓库证据均来自指定 Commit：V207-01/02/03/05；server/features/api-gateway/gateway-registry.js、gateways/jingyin-online.js；server/core/ai-chat-shared.js、server/channel.js、server/billing-gateway.js；server/core/app-paths.js、app-settings.js；server/routes/images.routes.js、videos.routes.js；server/features/detail-studio/generation/orchestrator.js、task-model.js、task-store.js；src/shared/app-defaults.js、src/features/settings/settings-state.js、src/features/storage/storage-store.js。

官方文档（核验 2026-12-07）：
- 火山方舟 API Key：https://docs.volcengine.com/docs/ark/api-key?lang=zh
- 方舟 OpenAI 兼容调用：https://docs.volcengine.com/docs/ark/compatible-with-openai-sdk?lang=zh
- 方舟 Models API：https://docs.volcengine.com/docs/ark/models-api?lang=en
- 方舟模型推理限额：https://docs.volcengine.com/docs/ark/list-model-inference-limits-api?lang=en
- 方舟用量上限：https://docs.volcengine.com/docs/ark/activation-management?lang=zh
- WorkBuddy Open API：https://open.workbuddy.cn/docs/openapi
- WorkBuddy CLI HTTP API Beta：https://www.workbuddy.ai/docs/cli/http-api

未知项详见 SECURITY-RISKS：WorkBuddy OAuth public-client/PKCE；Local Assistant 实际模型/费用/任务状态；CLI Beta 与 Open API 账号身份关系；方舟仅 API Key 可查询额度范围；账号级模型能力与价格。
