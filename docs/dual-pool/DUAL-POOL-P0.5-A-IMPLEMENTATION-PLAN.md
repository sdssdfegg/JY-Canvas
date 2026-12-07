# DUAL-POOL-P0.5-A · 后续实施计划

> 本文仅规划后续阶段，不授权实施。当前阶段不得创建代码、配置、测试或 UI。

## 1. 阶段划分与依赖顺序

### P0.5-B：独立资源域基础设施与安全验证
目标：证明 CRH 可以独立存在，不触碰任何成熟业务链路。
范围：
1. 在 server/features/customer-resource-hub 建立 domain/accounts/providers/credentials/resources/models/capabilities/quotas/tasks/routing/settings/tests 结构。
2. 实现最小资源契约、owner policy、model identity、quota pool 和 task state 的纯逻辑层。
3. 做 OS Vault 技术验证：Windows Credential Manager 优先，DPAPI 备选；macOS Keychain、Linux Secret Service 兼容策略；Vault 不可用必须 fail closed。
4. 设计独立 data/customer-resource-hub 元数据存储与备份排除规则。
5. 新增 CRH 独立管理 API，但默认 feature flag 关闭；不注册任何现有功能自动调用。
6. WorkBuddy OAuth 只做文档/官方证据核验；public-client/PKCE 或可信后端兑换未证实前不写真实 OAuth。
验收：owner 隔离契约测试、Vault mock 测试、启动隔离测试、旧功能请求快照不变；无真实供应商凭据。
停止点：B 完成后停止等待负责人审核。

### P0.5-C：首个供应商适配器（优先火山方舟 API Key）
前置：B PASS；方舟 API Key 官方接口/模型目录/额度边界复核；客户资源设置入口获得独立授权。
范围：仅实现火山方舟 provider adapter、模型版本清单同步、单项能力证据、独立 quota unknown/limited 状态、客户 owner task adapter。
不做：WorkBuddy OAuth、CLI、Local Assistant；不接管旧图片/视频路由；不做跨 owner fallback。
建议先以一个隔离的文本模型任务或独立实验入口验证；图像/视频需要各自能力和费用证据，不能顺带宣称支持。
验收：测试 Key/模拟 API；无真实扣费；明确显示客户资源 owner；unknown quota 不伪装余额；超时 needs_confirm。

### P0.5-D：单一业务入口试点与用户选择体验
前置：C PASS，资源选择、费用确认、任务状态 UI 设计获批。
范围：只选择一个低风险业务入口；用户每次显式选 customer 或 canvas；canvas 收费前确认；customer 资源异常不 fallback。
验收：owner mismatch 拒绝、费用确认审计、超时无重复请求、关闭 CRH 后旧功能完全不变；提供关闭/删除/重新授权流程。
停止点：试点审核后才考虑扩展其他业务入口。

## 2. 建议顺序

P0.5-A（本设计） → P0.5-B（独立基础设施与 Vault 验证） → P0.5-C（火山方舟首个适配器） → P0.5-D（单功能试点）。WorkBuddy Open API OAuth 与 Local Assistant 应在官方 public-client/PKCE 或安全后端授权问题解决后另立子任务；WorkBuddy CLI Beta 应单独评估高权限风险，不与 OAuth 任务混为一谈。豆包个人网页/桌面账号保持 BLOCKED/UNKNOWN。

## 3. 文件级零回归红线

P0.5-B/C/D 默认不修改：
- server/core/ai-chat-shared.js
- server/channel.js
- server/billing-gateway.js
- server/features/api-gateway/**
- server/features/auth/**
- server/routes/images.routes.js
- server/routes/videos.routes.js
- server/features/detail-studio/**
- server/features/ai-canvas-agent* 与现有画布 Agent 业务实现
- src/shared/app-defaults.js
- src/features/settings/settings-state.js
- 现有模型目录、渠道配置、计费配置和依赖清单

若后续确有必要改动其中任一文件，必须单独提交影响分析与回归计划，取得负责人书面授权后另开任务，不可借 P0.5-B/C/D 默许。

## 4. 必须建立的测试矩阵

| 场景 | 预期 |
|---|---|
| CRH flag=false | 所有旧请求路径不调用 CRH |
| 无账号/无资源 | 旧功能不变；新入口提示配置 |
| Vault unavailable | 不保存秘密；不影响旧服务启动 |
| OAuth state 错误/授权失败 | 账号不进入 authorized；旧功能不受影响 |
| 客户资源 capability=unknown | 拒绝执行并提示需验证 |
| customer quota=unknown | 不显示余额；遵循用户确认/供应商规则，不能推断免费 |
| customer quota exhausted | 停止，不调用 canvas |
| customer provider timeout | needs_confirm，不自动重发、不切换 owner |
| owner mismatch | 服务端拒绝，产生脱敏安全审计 |
| canvas paid resource | 执行前明确确认并记录 confirmation ID |
| 同名模型不同来源/版本 | 目录、任务、结果保持区分 |
| 删除客户账号 | 只清理 CRH 数据/凭据，不碰 canvas 资源 |
| CRH disabled after setup | 旧功能仍按旧配置和调用链工作 |
| WorkBuddy CLI 非 loopback / auth disabled | 默认拒绝连接 |

## 5. 每阶段交付物

- B：架构实现说明、Vault ADR、资源/额度/任务契约、独立测试报告、零回归差异报告、UNKNOWN 清单。
- C：供应商证据索引、provider adapter 契约、模型版本目录证据、额度未知策略、mock 测试报告。
- D：单功能 UI/调用边界说明、用户确认文案、owner 审计报告、端到端隔离报告、回滚说明。

## 6. 本阶段结论

P0.5-A 仅建立设计方向。建议先审核四份文档，尤其是 WorkBuddy OAuth client_secret 的安全前置条件、OS Vault 可行性、资源 owner 不可变与不自动 fallback 四项。不得把本计划视为 P0.5-B 的实施授权。


## R1 架构一致性修订：CRH customer-only

- CRH 只管理 customer owner 的客户账号、凭据引用、资源、模型能力、客户额度和客户资源任务。
- canvas owner 继续由现有 api-gateway、channel.js、billing-gateway.js 和现有模型/渠道配置管理。CRH 不注册 canvas 资源、不管理 canvas 凭据/额度/账本、不签发 canvas ExecutionGrant。
- 同屏展示可使用只读 UnifiedResourceOption 投影；customer 选项由 CRH 提供，canvas 选项由现有画板资源系统提供。两个底层资源事实源和执行路径独立。
- customer 路径：用户选择 customer → CRH 校验 → customer-only ExecutionGrant → 客户资源执行。
- canvas 路径：用户选择 canvas → 现有画板资源系统 → 原有计费门禁及逐任务收费确认 → 画板资源执行。

## R1 画板逐任务收费确认

由现有画板收费域负责。确认记录必须绑定 confirmationId、taskId、resourceOwner=canvas、providerId、accountId、resourceId、providerModelId、modelVersion、inputFingerprint、parameterFingerprint、pricingSnapshot、pricingRuleVersion、confirmedAt、confirmationStatus。

执行前服务端必须重新计算输入/参数 fingerprint 并核验资源、模型版本、价格快照和规则版本。只有确认状态 confirmed、未过期、未使用、未撤销且字段全部匹配时才允许创建收费 attempt；创建 attempt 与标记 consumed 必须原子化。

更换收费资源、provider/account、模型/版本、任务输入、影响价格的参数、价格或规则版本变化，以及确认过期/已使用/取消/撤销/任务取消，都必须重新确认。取消确认不扣费。没有有效确认不得发起收费调用。超时或执行状态未知不得自动创建新的收费 attempt。

## R1 P0.5-B 本机安全前置

P0.5-B 首先完成无真实凭据的本机安全原型：核验当前 127.0.0.1 监听和动态端口；实现/验证精确 Host 与 Origin allowlist、DNS Rebinding 防护、独立本机用户会话、CSRF nonce、Fetch Metadata、可信本机来源限制及 Vault unavailable fail closed。loopback 不等于认证；CORS 不等于 CSRF。原型未通过前不得接入真实 Token、refresh_token 或供应商账号。

