# DUAL-POOL-P0.5-A · 凭据安全与风险登记

> 设计审查，不是安全实现。无凭据写入、无真实 OAuth、无供应商调用。威胁模型以本地 Node 服务 + 浏览器前端为基准。

## 1. 安全目标与威胁面

保护客户 API Key、OAuth access_token/refresh_token、WorkBuddy CLI 本地服务密码，以及账号/任务元数据。威胁面包括：浏览器脚本/XSS、恶意扩展、同机其他进程/用户、日志与崩溃转储、备份/同步、Git 误提交、应用卸载、设备丢失、OAuth 授权码重放、refresh_token 泄露、恶意供应商响应、localhost 服务被跨站请求滥用。

安全原则：
- Token 原文只存在于 Node 服务内存短暂生命周期和操作系统凭据库；不返回浏览器。
- 前端只持有 accountId、credentialRef 的不可逆展示 ID、授权状态、scope、过期时间、错误码，不持有秘密。
- 持久化业务数据只保存 opaque credentialRef，不保存 Token、client_secret、CLI 密码。
- 所有日志字段白名单化；禁止记录 headers、request body 中的密钥、OAuth code、state、refresh token、CLI auth secret。
- 不把本地凭据库当云同步数据；不把密钥纳入 Git、普通备份、导出包。

## 2. Windows Credential Manager 与 DPAPI

### Windows Credential Manager（优先候选）
优点：系统级凭据库，按当前 Windows 用户身份访问；支持应用关闭后仍持久保存，用户可在系统凭据管理界面管理。建议 credential target 以应用/环境/账号随机 ID 组成，避免把邮箱、Token 放入 target 名称。
限制：Node.js 没有可直接依赖的内置 Credential Manager API；需要经过审查的原生桥接/受维护库或 Windows 命令/系统 API 适配。P0.5-A 不引入 SDK、不选定具体库。需确认发布打包、签名、权限与并发行为。
适用：Windows 本地 Node 服务以当前登录用户身份运行时，凭据可绑定当前用户。

### DPAPI（备选/可组合）
优点：Windows DPAPI 可用当前用户或机器范围保护小型秘密；当前用户范围通常更符合个人桌面软件，解密依赖该 Windows 用户上下文。
限制：DPAPI 只提供加密保护，不是完整凭据管理 UI；若密文与应用数据一同备份，攻击者仍可能尝试在原用户上下文解密；机器范围会扩大可解密主体，不建议默认使用。需考虑账户迁移、Windows 重装、用户配置文件损坏、加密熵管理和恢复。
适用：当 Credential Manager API 无法满足批量 secret/原子更新时，作为封装层底层加密方案，密文单独存储并严格 ACL。

### 推荐裁决
优先 Windows Credential Manager；DPAPI 作为实现不可行时的替代或保护本地加密 blob 的底层机制。不要自创 AES 主密钥并把密钥与密文放同一目录。不能把 DPAPI 误称为跨设备同步/备份能力。

## 3. Node 服务端凭据代理

建议接口抽象（概念契约，非现有 API）：
- putSecret({accountId, kind, secret}) → credentialRef
- getSecret(credentialRef, purpose) → 仅服务端内部短时使用
- rotateSecret(credentialRef, nextSecret)
- deleteSecret(credentialRef)
- withSecret(credentialRef, purpose, callback) → 限制秘密暴露窗口，禁止返回值包含 secret

安全约束：
1. 只允许 Express 服务端模块调用 vault；前端不直接访问 Credential Manager/DPAPI。
2. 所有管理 API 必须本机用户会话授权与 CSRF 防护；绑定 loopback 监听，拒绝远程来源访问凭据管理端点。
3. 浏览器只能提交用户刚输入的 API Key 到本地服务的一次性 HTTPS/loopback 请求体；服务端成功保存后立即清空前端输入状态，不回显原文。若本地服务监听非 loopback，必须另行设计设备认证和 TLS，不允许默认暴露 LAN。
4. getSecret 仅对已验证的 provider adapter 开放，不提供“读取凭据”通用 HTTP API；使用目的、账号、provider、任务必须匹配。
5. Token 不写入 localStorage、sessionStorage、IndexedDB、jingyin-internal-settings-v3、app-settings.json、日志、错误对象、崩溃报告或分析事件。
6. OAuth code/state/PKCE verifier 只短暂保存在服务端受保护的授权事务中；成功/失败/超时后清理。
7. refresh_token 更新必须原子化：新 Token 验证保存成功后再替换旧值；刷新失败不得删除可用旧 Token，除非供应商明确撤销。
8. 供应商返回错误时仅记录状态码、provider error code、request ID；不得直接记录完整响应 body 或 header。
9. credentialRef 使用随机不可猜测 ID，不含账号名、邮箱、供应商 Token 片段；数据库访问需 owner 校验。

## 4. 非 Windows 兼容策略

- macOS：优先 Keychain（当前用户登录钥匙串）；不把凭据放入 app bundle 或 Application Support 普通 JSON。
- Linux：优先 Secret Service / libsecret；若无可用桌面密钥服务，默认禁用持久化客户凭据，提示用户安装系统密钥服务。不得悄悄降级成明文文件。
- CI/无桌面环境：仅使用临时测试替身/mock vault，不接受真实账号；不把环境变量作为长期客户凭据仓库。
- 可移植导出/迁移：只导出非秘密元数据和 credentialRef 无效占位；跨设备迁移要求用户在新设备重新授权或安全导入，不导出 refresh_token。

## 5. OAuth 2.1 风险（WorkBuddy）

官方 Open API 文档要求应用注册 clientId/clientSecret，Authorization Code 回调 code/state，token 响应含 access_token、refresh_token、scope、open_id；官方要求 client_secret 不得暴露前端/客户端代码。

风险与要求：
- 当前应用是本地 Node 服务 + 浏览器。若 client_secret 随软件分发，所有客户都能提取，不能视为秘密。
- 只有官方明确支持 public client + PKCE，或项目拥有受信任后端服务代为兑换/保管 client_secret，才可实施。不得自行假设 PKCE 已支持。
- state 必须一次性、强随机、短时有效并绑定发起浏览器会话；授权回调校验精确 redirect URI、state、code 仅使用一次。
- access_token 与 refresh_token 都进 Vault；refresh_token 视为高价值长期凭据，轮换必须防止并发刷新导致新 Token 覆盖/旧 Token 误删。
- scope 采用最小权限；用户撤销授权后清除 Vault secret 并将账号标记 revoked。
- 未确认本地 public-client/PKCE 之前，WorkBuddy OAuth 实际接入 BLOCKED。

## 6. 生命周期

### 应用关闭
- 内存中的 Token 引用和 provider client 缓存释放；不把秘密写入临时文件。
- 不主动撤销用户 OAuth 授权（除非用户选择断开并调用官方 revoke endpoint）；系统 Vault 保留以便下次启动。
- 进程退出时不保证 Node 内存被安全擦除；减少复制、避免长期缓存、避免 heap dump。

### 用户删除账号
- 先标记 account deleting，阻止新任务。
- 对进行中的任务按供应商查询能力收敛状态；不能确认结果时保留脱敏审计记录并置 needs_confirm。
- 清理 provider session/cache；如官方支持 revoke，先按用户确认撤销。
- 删除 Vault credential；若失败则账号保留 credential_cleanup_pending，明确告警并允许重试。
- 删除/匿名化非必要账号元数据；按法律/账务/审计要求保留的任务记录必须去除秘密。
- 删除动作不能触碰 canvas owner 的渠道设置、画板收费账本或历史任务。

### 应用卸载
- 卸载程序不应未经用户明确选择就静默删除账号授权；首次卸载/账号管理页应说明凭据保留策略。
- 提供“卸载时删除本机客户凭据”选项，明确该动作不可逆；卸载清理只能按本应用 target 前缀删除，绝不能清空整个 Windows Credential Manager。
- 数据目录备份不包含凭据。若系统卸载清理失败，向用户说明如何在系统凭据管理器中删除对应条目。

## 7. 日志、异常、Git 与备份防泄露

- 结构化日志只允许 requestId、providerId、accountId（可散列/内部 ID）、taskId、stage、status、errorCode、duration、capability ID。
- 对 headers、authorization、token、apiKey、secret、code、state、verifier、prompt 和任意未知对象默认拒绝记录；不依赖黑名单正则。
- 异常边界将第三方错误映射为稳定错误码；不把 request config、Axios/fetch options、完整 response、cause chain 原样序列化。
- Git：提供文档级禁止项；未来实现应有 secret scan、pre-commit/CI 扫描、测试夹具仅用虚构格式密钥。
- 备份：data/customer-resource-hub 只含元数据；Vault 不纳入 zip/云同步/普通备份；备份恢复后 credentialRef 若不可解析则账号状态变为 credential_missing。
- 导出：账号信息可导出脱敏 JSON；绝不导出 Token、client_secret、CLI password 或 PKCE verifier。

## 8. 风险登记

| ID | 风险 | 等级 | 当前状态 | 缓解 |
|---|---|---|---|---|
| S1 | WorkBuddy client_secret 分发泄露 | Critical | UNKNOWN/BLOCKED | 官方 public-client/PKCE 或可信后端方案前不开发 |
| S2 | 浏览器 XSS/扩展窃取 Token | Critical | 可通过服务端代理降低 | Token 永不回前端；CSP/本机管理 API 会话保护 |
| S3 | Windows Vault 桥接供应链风险 | High | UNKNOWN | P0.5-B 选库前审计维护状态、源码、签名与打包 |
| S4 | DPAPI 用户/机器范围误配置 | High | UNKNOWN | 默认当前用户；不将密文/熵与密钥同目录 |
| S5 | Linux 无系统密钥库而降级明文 | Critical | 禁止 | Vault 不可用时拒绝保存客户凭据 |
| S6 | 日志/异常泄露 refresh_token | Critical | 设计约束 | 日志白名单、错误归一化、虚构凭据扫描 |
| S7 | 备份迁移导致 credentialRef 失效 | Medium | 预期情况 | 迁移后标 credential_missing，要求重新授权 |
| S8 | 删除账号后 Vault 清理失败 | High | UNKNOWN | cleanup_pending 状态与重试清理 |
| S9 | WorkBuddy CLI HTTP API 暴露高权限执行能力 | Critical | Beta；部署威胁模型待核验 | loopback-only、认证必开、命令/路径白名单、用户确认 |
| S10 | 客户资源超时后重复扣费 | High | 可设计防护 | needs_confirm、查询供应商任务、人工重试 |
| S11 | DNS Rebinding / 恶意 Host 指向 loopback | Critical | CRH 管理 API 尚未实现 | 精确 Host/Origin allowlist、socket/解析地址一致性校验、负向原型测试 |
| S12 | 将 localhost 误当作身份认证 | Critical | 当前服务绑定 127.0.0.1，但不构成认证 | 独立本机会话、CSRF nonce、Fetch Metadata；loopback 不替代授权 |
| S13 | 端口 fallback 后可信 Origin 错配 | High | 当前服务会递增尝试端口 | 启动时绑定实际端口和 origin；端口变更后重新建立会话/校验 |
| S14 | CORS 配置被误当作 CSRF 防护 | High | 尚未验证未来 CRH 管理 API | 不反射任意 Origin；Host/Origin、会话和 CSRF 多层校验 |

## 9. UNKNOWN 清单

1. Windows Credential Manager 的 Node 桥接库、许可、维护活跃度、打包兼容性尚未选定。
2. DPAPI 绑定当前用户的 Node 端可靠实现及恢复流程尚未做原型验证。
3. macOS Keychain / Linux Secret Service 的运行环境覆盖范围尚未验证。
4. WorkBuddy OAuth 是否支持本地 public-client/PKCE 未证实；当前阻断真实 OAuth。
5. WorkBuddy 官方 revoke endpoint、refresh token 轮换规则、并发刷新行为须按官方细则确认。
6. WorkBuddy CLI Beta 的 auth token 生命周期、默认 bind address 与版本兼容矩阵需实际本地无凭据验证。
7. 当前 Windows Node 服务是否始终以交互登录用户身份运行，需在实际安装/启动方式确认。
8. 供应商数据保留/审计要求与客户账号删除后的法定保留期限需产品/法务确认。
9. 现有服务绑定 127.0.0.1，但未来 CRH 管理 API 的 Host/Origin/CSRF/会话保护尚未实现或验证。
10. DNS Rebinding 防护及端口 fallback 场景下可信 origin 绑定尚待 P0.5-B 原型验证。


## R1 本机安全补充：loopback 不是认证

### 已核验的现有监听代码

直接核验当前 PR 分支：
- server/index.js 调用 listenOnPort(PORT)。
- server/core/app-bootstrap.js 使用 app.listen(port, "127.0.0.1")，明确绑定 IPv4 loopback。
- 端口来自 server/core/runtime-config.js 的 PORT；EADDRINUSE 时按现有逻辑递增尝试。
- server/app.js 当前装配 Express、中间件与路由。

因此当前服务监听地址已确认是 127.0.0.1，但端口不是安全设计可硬编码的常量。现有代码不能证明未来 CRH 管理 API 已具备 Host/Origin、DNS Rebinding、独立本机会话或 CSRF 防护；CRH 管理 API 尚未实现。只监听 localhost 不能省略安全审查。

### 强制控制

1. **Host 校验**：管理端点只接受当前服务实际绑定的 loopback 地址和当前端口精确组合；拒绝外部域名、自定义 Host、内网地址、通配符和错误端口。
2. **Origin 校验**：浏览器管理请求必须与服务启动时登记的精确可信 origin（scheme/host/port）完全一致。缺失、null、跨源或异常 Origin 一律拒绝；禁止宽松后缀匹配。
3. **DNS Rebinding**：不能只检查解析 IP 是否为 loopback。必须同时校验 Host、Origin、实际 socket remoteAddress、解析地址和监听端口；攻击者域名即使解析到 127.0.0.1 也必须拒绝。
4. **Fetch Metadata**：结合 Sec-Fetch-Site 等字段拒绝跨站请求；不得将其作为唯一防线。
5. **独立本机用户会话**：凭据管理 API 必须有独立的本机用户会话授权和用户可感知的解锁动作。来自 127.0.0.1、能打开普通应用页面或持有普通业务会话，不等于有 Vault 管理权限。
6. **CSRF**：有状态操作必须校验一次性/短时 CSRF nonce，并结合 Origin、Fetch Metadata。CORS 不是 CSRF 防护；不得反射任意 Origin、使用通配符 CORS 或仅依赖 SameSite。
7. **可信来源限制**：只接受可信本机来源和授权会话；拒绝远程、LAN、未知 Host/Origin 和无法证明安全上下文的请求。不得为了方便改为监听 0.0.0.0。
8. **会话秘密**：会话秘密不得放 localStorage/sessionStorage。若用 Cookie，需 HttpOnly、SameSite=Strict、最小 Path 和短期过期；若当前 HTTP loopback 部署无法满足安全属性，P0.5-B 必须先验证更安全的本机握手/HTTPS 方案。
9. **Vault fail closed**：Vault 不可用、Host/Origin 不匹配、会话失败、CSRF 缺失/重放时，不保存、不读取、不轮换、不删除凭据，不继续授权。
10. **不返回 Token**：不存在通用读取 Token API；Token 不得返回浏览器、写日志、异常、崩溃报告或测试输出。

### P0.5-B 必须先做无真实凭据本机安全原型

至少测试：可信 Host/Origin；伪造 Host/错误端口；缺失/null/跨源 Origin；DNS Rebinding 模拟；跨站表单/fetch/导航；CSRF 缺失/重放；无效/过期会话；端口 fallback 后 origin 绑定；Vault unavailable；Token 不进入浏览器/日志。全部使用 mock Vault 和虚构凭据，不访问真实供应商。未通过独立安全审查前，不得接入真实凭据或 OAuth refresh_token。

