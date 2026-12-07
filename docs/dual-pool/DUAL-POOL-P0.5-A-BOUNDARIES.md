# DUAL-POOL-P0.5-A · 资源边界与零回归约束

## 1. 资源所有权边界

系统中存在两种不同所有权资源：
- canvas：JY-Canvas/静音中转站提供或管理的现有收费资源。
- customer：用户自己持有、授权或付费的供应商账号与资源。

两类资源不是同一个池的不同渠道。不得共享凭据记录、额度记录、用量账本、任务归属、失败重试状态或收费确认。

## 2. 现有代码边界（指定基线 b369ae8）

### 现有画板资源链路
- 静音中转站注册：server/features/api-gateway/gateway-registry.js → server/features/api-gateway/gateways/jingyin-online.js。
- 图像：server/app.js → server/routes/images.routes.js → server/channel.js → server/core/image-concurrency.js → server/core/billing-attempts.js → server/billing-gateway.js。
- 视频：server/app.js → server/routes/videos.routes.js → server/video-config.js / server/billing-gateway.js / server/core/video-route-session.js。
- 文本：各业务模块构建请求体后调用 server/core/ai-chat-shared.js 的 postChatCompletion。
- 前端设置：src/shared/app-defaults.js 的 jingyin-internal-settings-v3；src/features/settings/settings-state.js。
- 任务示例：server/features/detail-studio/generation/orchestrator.js / task-model.js / task-store.js 使用独立 detail-studio 目录。

这些链路是当前功能资产。CRH 不能通过修改它们来承载客户资源。

## 3. V207“不新增 Provider/KEY/网关”约束解释

V207 约束的是智能执行层，不允许再造一套并行的通用模型调用/渠道/KEY/网关底座。CRH 则是客户资源所有权与账号管理域。两者可以通过显式执行许可协作，但不共享内部职责：
- V207 Agent/Tool 负责理解意图与受控调用；
- CRH 只负责登记 customer 资源、核验客户能力/额度、签发 customer-only ExecutionGrant；
- 单个业务功能适配器负责将任务交给许可指定的 provider；
- 现有画板请求仍走既有适配与计费链路。

不允许把客户 API Key 注册成静音中转站 gateway/channel，也不允许把 WorkBuddy OAuth Token 当作全局模型 KEY。

## 4. 文件级保护清单

### 绝对禁止作为全局接入点
- server/core/ai-chat-shared.js：禁止加入客户资源自动识别/切换/fallback。
- server/channel.js：禁止混合两种资源的模型目录、渠道选择、请求规范化。
- server/billing-gateway.js：禁止混合客户供应商计费与画板收费签发/结算。
- server/features/api-gateway/**：禁止把客户账号注册为画板网关。
- server/features/auth/**：当前职责不扩展为客户 OAuth/Token Vault。
- src/shared/app-defaults.js、src/features/settings/settings-state.js：不得保存 CRH Token 或把 CRH 状态并入现有全局设置键。
- server/routes/images.routes.js、server/routes/videos.routes.js、现有 outfit/detail-studio/ai-canvas Agent 路由与业务模块：P0.5-A/B 不修改。

### 仅在后续专项授权下可触及
- server/app.js：最多新增独立 CRH route registrar；须证明未改变现有中间件和路由顺序。
- server/core/app-paths.js：可经专项审查增加 CRH 独立数据目录常量。
- 单一新功能调用入口：可增加显式资源选择与 execution grant；必须 owner 固定、默认关闭、可独立回滚。

## 5. 显式资源选择协议

执行前必须生成资源选择摘要：
resourceOwner / providerId / accountId / resourceId / logicalModelId / providerModelId / modelVersion / quotaPoolId / pricing.state / availability.state / capability evidence / userConfirmationId。

用户选择 customer 后，CRH 服务端重新读取 customer 资源注册表与能力/额度状态，拒绝客户端伪造 owner 或 resourceId；仅在校验成功时签发短时、单次、绑定任务的 customer-only ExecutionGrant。Grant 至少绑定 owner=customer、账号、资源、模型版本、客户额度池、任务 ID、功能 ID、参数摘要和过期时间。用户选择 canvas 时完全不调用 CRH，改由现有画板资源系统及计费门禁处理。

规则：
1. 用户选择 customer：仅 customer 资源执行；不满足能力、授权或额度前置条件时 fail closed。
2. 用户选择 canvas：走现有画板路径，并在收费调用前确认；确认记录绑定现有画板收费系统管理的 canvas task，不属于 CRH Task，也不得写入或映射到 CRH 的 awaiting_user_confirmation 状态。canvas 收费确认记录、状态、attempt 与账本均由现有画板收费系统独立管理。
3. 用户未选择：不调用 CRH；现有功能保持原行为。不得默认替用户选择客户或画板资源。
4. customer 资源耗尽、unknown、timeout、provider unavailable：只停止并说明原因；不自动转 canvas。
5. 用户想换 owner：结束/取消当前 attempt，重新呈现费用和资源摘要，由用户重新选择并确认，创建新的 task/attempt。
6. 一旦执行开始，owner 不可变；任何 owner mismatch 均拒绝执行并记录安全事件。

## 6. 额度与计费隔离

- QuotaPool 的 owner 是强制字段；customer 与 canvas 不可共池。
- 客户资源的免费/付费/未知由供应商证据决定。未知不是免费、也不是有余额。
- 方舟 API Key 无法取得账户限额证据时保持 unknown；不得用“模型可见”推断“额度可用”。
- 画板收费确认必须在执行前发生；不能用过去的全局同意、默认勾选或客户资源授权替代。
- WorkBuddy CLI Beta 的本机服务访问凭据不等同于供应商模型费用余额。
- 任务账本与调用审计至少记录 owner、provider、account、resource、model version、quota pool、pricing snapshot、confirmation ID、attempt ID、provider request/task ID（若有）、状态和时间戳；严禁保存 Authorization header 或 Token 原文。

## 7. 幂等、重试与任务状态

- 每个 owner 独立的幂等命名空间；幂等键应包含 owner、provider、account、resource、modelVersion、业务任务 ID、参数摘要。
- 明确区分“未发出请求”“供应商确认未执行”“供应商确认已执行”“执行状态未知”。
- 连接超时发生在请求可能送达之后，进入 needs_confirm；禁止自动重试或换到另一个 owner。
- 只有供应商官方接口提供可验证的状态查询/幂等键时，才可按其契约恢复；不能推定所有供应商支持幂等。
- 供应商无状态查询接口时，保留未知状态并要求用户确认后新建 attempt，不把“没有拿到响应”解释为“没有扣费”。

## 8. 零回归策略

- CRH feature flag 默认 false；旧业务无 CRH import、无 CRH 请求、无 CRH 状态依赖。
- CRH 初始化失败、Vault 不可用、供应商 OAuth 失败，不影响服务启动和旧链路。
- 不改变旧链路的模型默认值、选线、重试、超时、请求体、计费调用点和存储。
- CRH 关闭/删除时只清理 CRH 自己的数据与凭据，不触碰现有应用设置和用户资产。
- 单功能接入先做行为快照/契约测试，再以一个入口试点；不做全功能一次性迁移。
- 任何全局 fallback、共享 API Key、跨 owner quota 汇总、静默收费都视为阻断级缺陷。

## 9. P0.5-B 前置核验

1. 对指定基线源码复核 CRH 新目录、app-paths 接入、独立持久化方案。
2. 先完成 OS Vault 技术探针（无真实供应商凭据）：Windows Credential Manager / DPAPI、macOS Keychain、Linux Secret Service。
3. 取得 WorkBuddy OAuth public-client/PKCE 或受信任后端兑换的官方书面证据。
4. 确认火山方舟 Models API 返回字段和账户级权限；额度查询需要 Access Key 的边界。
5. 将资源 owner、quota pool、task state、execution grant 写成独立契约测试。
6. 只实现 CRH 基础域，不接入现有图片/视频/详情/画布调用，直到 P0.5-C 的单功能接入授权。

## 10. UNKNOWN

- 现有 V207 文档中的部分路径/行号来自 V207 自己的历史核验基线；P0.5-A 对本任务指定 b369ae8 复核了关键文件存在及当前内容，但未对 V207 每个子结论逐行重跑全部 grep/测试。
- WorkBuddy OAuth 本地 public-client/PKCE 可行性尚未确认。
- WorkBuddy Local Assistant 的内部模型、供应商计费、完整任务状态查询能力未知。
- WorkBuddy CLI Beta 的版本兼容、稳定性承诺、与 Open API OAuth 账号的身份关联未知。
- 方舟仅 API Key 可读取的账号余额/限额信息范围未知；Models API 不等于额度 API。
- 各模型对特定客户账号的实际能力和额度须运行时核验。


## R1 规范性修订：CRH 仅管理 customer owner

本节优先于本文前文中任何可能被理解为 CRH 管理 canvas 资源的表述。

- CRH 只管理客户自己持有或明确授权的资源。CRH ResourceDescriptor.resourceOwner 与 CRH QuotaPool.resourceOwner 均固定为 customer。
- canvas 资源继续由现有 api-gateway、channel.js、billing-gateway.js、模型/渠道配置和原有计费系统管理。禁止把 canvas 资源注册进 CRH；CRH 不保存 canvas 凭据、不管理 canvas 额度、不维护 canvas 计费账本、不签发 canvas ExecutionGrant。
- 如需同屏展示两类资源，使用只读 UnifiedResourceOption 展示投影；customer 选项从 CRH 来，canvas 选项从现有画板资源系统来。展示层不成为统一资源注册表。
- customer 执行：用户选择 customer → CRH 校验 → CRH 签发 customer-only ExecutionGrant → 客户资源执行。
- canvas 执行：用户选择 canvas → 现有画板资源系统 → 现有授权/计费门禁与逐任务收费确认 → 原有画板执行路径。

## R1 画板收费确认：任务、输入、参数和价格规则绑定

画板收费确认由现有画板收费域负责，不能由 CRH 代管。每条确认记录至少绑定：
confirmationId、taskId、resourceOwner=canvas、providerId、accountId、resourceId、providerModelId、modelVersion、inputFingerprint、parameterFingerprint、pricingSnapshot、pricingRuleVersion、confirmedAt、confirmationStatus。

服务端执行前重新读取实际任务、资源、模型版本、输入、参数、价格和规则版本并核验。只有 confirmed、未过期、未使用、未撤销且全部字段一致时才允许创建收费 attempt；attempt 创建与确认标记 consumed 必须原子化。

更换资源/provider/account、模型或版本、输入内容、任何影响价格/执行范围的参数，或价格/规则版本变化，均必须重新确认。过期、已使用、取消、撤销或任务取消的确认记录无效。取消确认不扣费；没有有效确认不得发起收费调用。customer 与 canvas 确认不得互相复用。

收费请求可能已送达但超时/响应丢失时，进入 needs_confirm / execution_unknown；不得自动创建新的收费 attempt，不得自动跨 owner fallback。



## R1 BLOCKED / UNKNOWN 状态一致性

- WorkBuddy Open API OAuth：在官方 public-client/PKCE 或可信后端 client_secret 托管/兑换方案得到证据并完成安全审查前，保持 BLOCKED；不得把 client_secret 随本地应用分发。
- WorkBuddy Local Assistant：实际模型身份/版本、计费归属和完整任务状态能力保持 UNKNOWN；授权成功不代表通用模型能力。
- WorkBuddy CLI HTTP API Beta：版本兼容、权限边界、身份关联和稳定性保持 UNKNOWN；仅能作为单独评估的本机执行端，不与 Open API OAuth 混同。
- 豆包个人网页/桌面账号：保持 BLOCKED/UNKNOWN；无官方授权证据前，禁止 Cookie 注入、浏览器凭据读取、本地会话抓取或绕过验证。
- 火山方舟仅 API Key 的账户级余额/限额范围保持 UNKNOWN；Models API 可见不等于额度可用。
