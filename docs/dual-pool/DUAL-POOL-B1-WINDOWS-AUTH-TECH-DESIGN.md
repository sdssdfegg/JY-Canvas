# JY-CANVAS · B1-WINDOWS-AUTH-TECH-DESIGN

> 文档状态：Windows 10/11 专项技术设计；只读研究与架构提案，不是代码实施授权。  
> 核查日期：2026-12-08  
> 仓库：sdssdfegg/JY-Canvas  
> main 基线：b369ae81337034e08a0615dec20d5678f8032489  
> B1 原型参考：c3e9ec1d4695d4857ac30a2822f236318bc7cd4e（PR #2，Open、未合并）  
> OS 总体设计参考：47228a55a7ae685237cd40b8b2ddce06df0c71da（PR #3，Open、未合并）

## 0. 设计裁决

**总体架构方向可确定；Windows 10 全面支持、WebAuthn native RP/origin、Helper 安装/启动及 IPC 句柄继承仍有 BLOCKED 项。当前不批准直接进入代码实施。**

推荐方向：

1. 使用独立、签名的 Windows 原生 Helper，首选 C++20 / Win32。负责 Windows WebAuthn 平台认证、SID/登录会话采集、可信原生确认 UI 和受限 IPC。
2. 首选 Windows WebAuthn Win32 API，要求 user verification = REQUIRED，并将 authenticator attachment 限定为 PLATFORM。默认不允许外部 FIDO2 key 或 plugin passkey manager 静默替代 Windows Hello。
3. Vault 静态秘密保护与本次用户授权分离：DPAPI CurrentUser 只负责静态保护；Credential Manager 读取成功、DPAPI 解密成功、UserConsentVerifier 布尔值均不能作为本次 CRH 解锁证明。
4. Node.js 服务创建 challenge；Helper 通过 Windows Hello/WebAuthn 对 challenge 作出签名断言；CRH 服务端独立验证断言，再原子消费 challenge 并绑定当前 session。
5. Node ↔ Helper 首选继承匿名管道。Node child_process.spawn() 可提供 stdio pipe，但显式 Win32 PROC_THREAD_ATTRIBUTE_HANDLE_LIST 的保证必须核验；生产实现若无法证明只继承指定句柄，须增加原生启动桥接层。
6. 每次授权只对一个 session、一个 resource、一个 purpose 和一组 scopes 有效；短时有效、一次性消费；锁屏、注销、用户切换、服务重启、Helper 退出或身份上下文变化时撤销。

**平台准入建议：**
- Windows 11：在 Microsoft 当前仍提供安全更新的版本上作为首选目标。Windows 11 22H2 是 WebAuthn ECC 能力的重要分界，但 22H2 本身是否仍受支持取决于 edition/service channel。
- Windows 10：WebAuthn API 从 Windows 10 版本 1903 起提供；但普通 Windows 10 22H2 Home/Pro/Enterprise/Education 已于 2025-10-14 结束常规支持。2026-12-08 不应将普通、未参加有效 ESU 的 Windows 10 设备列为受支持安全平台。仅对仍处于 Microsoft 生命周期支持中的特定 LTSC/IoT LTSC 或有效 ESU 设备，经过真机测试后考虑有限支持。
- 不满足系统维护状态、平台认证器、算法、Helper 完整性或交互 UI 条件时，Vault 保持 locked/unavailable；绝不降级成 DPAPI-only、固定 PIN、网页布尔值或普通密码流程。

## 1. 机制职责拆分

| 能力 | 推荐机制 | 能证明什么 | 不能证明什么 |
|---|---|---|---|
| 当前 Windows 用户身份 | Helper 从进程 token 读取 SID、TokenStatistics.AuthenticationId；读取 Terminal Services Session ID | 当前进程所属账户和登录会话 | 用户刚刚主动批准某资源 |
| 本次主动验证 | Windows WebAuthn assertion，要求 UV=required | 注册 credential 对本次随机 challenge 签名，且 authenticator data 表示用户验证 | 不自动提供 Windows SID |
| 凭据静态保护 | DPAPI CurrentUser；可选 Credential Manager | 静态数据受当前用户保护 | 不证明本次操作刚刚通过 Hello |
| Helper 身份 | Authenticode + 固定 Publisher 策略 + 安装目录 ACL + 文件版本/哈希 | Helper 文件来自批准的发布链 | 不能抵御管理员、内核或签名发布链被攻陷 |
| Node ↔ Helper 通道 | 父进程创建的匿名管道/stdio pipe、进程句柄、PID、SID、LUID 核验 | 当前服务与本次启动子进程的私有通信 | 不能隔离同一用户下拥有调试/注入能力的恶意进程 |
| CRH 会话授权 | 服务端 challenge 状态机 + assertion 验签 + 原子消费 | 授权仅对指定 session/resource/purpose/scopes 有效 | 不等同于云端账号认证 |

### 1.1 Windows Hello、WebAuthn、Credential Manager、DPAPI

- Windows Hello 是 Windows 的用户验证与设备绑定凭据能力。PIN 和生物识别是 Windows Hello 保护密钥使用的用户手势；PIN 是系统管理的本地验证方式，不是应用密码。
- Windows WebAuthn API 是 Win32 原生应用访问 Windows Hello 平台认证器和外部 FIDO2 认证器的接口。它不是一个“调用就返回当前 Windows SID”的 API。
- Credential Manager 是当前 token 对应凭据集的读写接口。CredRead 成功不代表系统刚弹出用户验证 UI。
- DPAPI CurrentUser 是静态数据保护机制。不能作为每次解锁的用户在场证明。
- DPAPI LocalMachine 把保护范围绑定机器；Microsoft 文档明确同机其他用户也可能解密，禁止用于本 Vault 的用户隔离。
- UserConsentVerifier 只返回本机用户验证结果状态；单独 Verified 布尔值没有可供 CRH 验证的签名和 challenge 绑定，不得作为唯一授权证据。
- DPAPI PromptStruct 控制的提示式流程存在弃用公告，Microsoft 标注将于 2027-04 移除；本设计不依赖该提示流程。

## 2. 推荐组件架构

~~~mermaid
flowchart LR
  B[Browser UI<br/>untrusted] -->|loopback HTTP| N[Node.js CRH service]
  N -->|challenge / session bind| S[(CRH auth state)]
  N -->|private inherited pipes| H[Signed Windows Helper]
  H -->|native confirmation UI| U[User]
  H -->|WebAuthn Win32 API<br/>UV required| W[Windows Hello platform authenticator]
  W -->|signed assertion| H
  H -->|assertion + identity evidence| N
  N -->|verify signature / SID / LUID / scope| S
  N -->|authorized operation only| V[Vault broker]
  V -->|DPAPI CurrentUser| D[(Per-user protected data)]
  V -. never returns secret .-> B
~~~

**信任边界：**
1. Browser 是不可信调用者。Origin/Host/Fetch Metadata 只能作为 HTTP 边界，不是 OS 身份证明。
2. Node CRH 服务是本机授权状态的唯一服务端裁决者；浏览器不能创建 assertion、修改 SID、消费 challenge 或指定任意 scopes。
3. Helper 是经过签名验证的原生交互组件，必须在 Windows 当前交互用户会话运行；不能由 Session 0 后台服务尝试弹 UI。
4. Windows Hello 平台认证器持有私钥；Helper 只能请求签名，不能导出私钥。
5. Vault broker 只接受已通过 CRH 服务端验证的授权上下文。客户资源凭据不得进入画板收费中转站或浏览器。

## 3. Windows 认证机制选型

### 3.1 Windows WebAuthn API（首选每次解锁证明）

**官方能力：**
- Microsoft WebAuthn Win32 API 是原生 Win32 应用与 Windows Hello 平台认证器、外部 FIDO2 安全密钥通信的接口。
- WebAuthNAuthenticatorMakeCredential 创建 credential；WebAuthNAuthenticatorGetAssertion 对 challenge 生成 assertion。
- Assertion options 包含 authenticator attachment 和 user verification requirement；必须要求 PLATFORM attachment 与 REQUIRED user verification。
- WebAuthNGetApiVersionNumber() 用于运行时查询当前平台 API 版本；不能只依据操作系统名称推断功能存在。

**推荐策略：**
- 只接受 platform authenticator；默认不允许 roaming security key 或 plugin passkey manager 替代 Hello。
- 注册时采用固定 RP ID / 应用身份策略，并在服务端保存 credential ID、公钥、算法和注册状态。
- 每次解锁由 CRH 服务生成至少 32 字节 CSPRNG challenge；Helper 请求 assertion。
- 服务端验证签名、challenge、RP ID hash、origin/client data、UP/UV flags、credential ID、算法、有效期和一次性消费状态。
- 必须检查 authenticator data 中 UV flag；请求参数设置为 REQUIRED 仍不能替代服务端验证 UV flag。
- Hello platform authenticator 不可用、UV 不可用、用户取消、算法不匹配或 API 版本不足，直接拒绝解锁。

**重要限制：**
- WebAuthn API 存在不等于每台设备已设置 Windows Hello，也不等于每台设备有生物识别硬件。
- PIN 是 Windows Hello 正常的系统级 fallback。允许系统 Hello PIN；不允许 JY-Canvas 自己收集 Windows PIN、密码或生物识别数据。
- Microsoft 文档指出 Windows 11 22H2 起 WebAuthn API 支持 ECC algorithms；Windows 10 与较早 Windows 11 的算法能力必须按 API 版本、authenticator 实际返回和真机测试确认。不能假定 ES256 在所有 Windows 10 设备可用。
- WebAuthn native client 的 RP ID / clientDataJSON origin 必须使用固定且可验证的 relying-party 身份。JY-Canvas 当前是动态端口 loopback Web 服务，不得把动态 HTTP Origin 直接当作已验证的 WebAuthn RP origin。固定 RP ID、native client origin 生成与服务端验证规则必须在最小原生 PoC 中验证；该项目前为 **BLOCKED / UNKNOWN**。
- WebAuthn assertion 不自动返回 Windows SID。SID / logon LUID 必须由 Helper 独立从 Windows token API 获取，并由服务端与 challenge 创建时记录的身份上下文比较。

### 3.2 Windows Hello KeyCredentialManager（候选，不作为首版默认）

KeyCredentialManager / KeyCredential.RequestSignAsync 可请求 Windows Hello 对应用提供的数据进行密码学签名。官方 API 文档列出 Windows 10 起的 API contract，并描述 RSA 2048-bit key credentials。它可构造应用自己的 challenge-response，避免 WebAuthn RP ID/origin 的部分复杂度。

但它属于 Windows Runtime / Windows app API 体系；本项目当前是 Vite + React + Express + Node.js + 普通浏览器，不是 UWP 应用。Helper 若要使用它，需要明确包身份、MSIX/WinUI/C++/WinRT 或其他受支持桌面集成形态。不能因为 WinRT 类存在，就推断普通 Node 子进程可无条件调用且具有应用级隔离。

结论：
- 可作为 Windows 10 兼容性补充路线研究。
- 若采用，必须在目标打包形态验证包身份、AppContainer/Full Trust 模式、跨进程 credential scope、PIN/生物识别 UI、签名算法与撤销行为。
- 不允许仅用 UserConsentVerifier.RequestVerificationAsync() 返回的布尔值代替签名断言。
- 在完成实机验证前，不作为本次主设计的已确认能力。

### 3.3 Windows Credential Manager

| 项目 | 设计 |
|---|---|
| API | CredWriteW / CredReadW / CredDeleteW |
| 职责 | 可选存储非导出秘密或辅助配置 |
| 不负责 | 每次解锁时用户主动认证、CRH session 绑定、challenge 防重放 |
| 安全边界 | 与调用线程当前 token/logon session 的 credential set 相关 |
| 失败行为 | 读取失败保持 Vault locked；不得退回明文文件或环境变量 |
| 建议 | 首版不把它作为 WebAuthn key 的存储位置；私钥由 authenticator 管理 |

### 3.4 DPAPI

| 模式 | 安全边界 | 结论 |
|---|---|---|
| 默认 CryptProtectData / CurrentUser | 当前 Windows 用户保护范围 | 可保护 Vault DEK / 本地静态数据 envelope |
| CRYPTPROTECT_LOCAL_MACHINE | 同一机器上的其他用户也可能解密 | 禁止 |
| PromptStruct / prompt flags | 旧式交互提示控制；有 2027-04 弃用/移除公告 | 不使用 |
| CRYPTPROTECT_UI_FORBIDDEN | 禁止 DPAPI 操作尝试显示 UI | 可用于非交互静态解密；不构成用户认证 |

推荐 DPAPI CurrentUser 保护随机 Vault data-encryption key（DEK）或本地 key envelope。每次解锁仍必须先通过 Windows Hello challenge-response。DPAPI 解密只在授权后发生。DEK 不返回浏览器；明文 DEK 只在短时 Vault broker 操作期间存在，并在操作结束后尽可能清零。

### 3.5 Windows Hello PIN / 生物识别

- 允许 Windows Hello 系统管理的 PIN 作为 UV 手段；这是 Windows Hello 预期验证路径，不是应用层密码 fallback。
- 无指纹/人脸硬件时，如果系统 Hello PIN 可用且 assertion UV flag 为真，可以继续。
- 如果产品将来决定只允许生物识别，必须另行验证 authenticator 能否提供可验证的生物识别方式声明；当前不能把 UV=1 等同于“必然使用了指纹/人脸”。
- 不允许应用自行读取 PIN、指纹、人脸模板或绕过 Windows Hello 失败次数/锁定策略。

## 4. Helper 技术与安装设计

### 4.1 技术选择

**建议 C++20 + Win32 SDK 原生 EXE。**

原因：
- WebAuthn API 是面向 Win32 原生应用的接口，SDK 提供 webauthn.h。
- 可直接使用 Win32 token、进程、管道、WinTrust、WTS、电源 API。
- 不要求用户机器另装 Node.js 或独立 .NET Runtime。
- 可控制原生窗口、父窗口句柄、取消操作、进程退出和系统会话通知。
- Helper 体积和运行依赖可控。

C#/.NET 可用于快速原型，但必须把 self-contained 发布、Windows App SDK/WinRT 包身份、运行时升级、签名和包激活行为纳入验证；不作为当前首选。

### 4.2 是否单独安装

生产形态必须安装为受保护的独立组件，不允许直接从用户可写下载目录、临时目录、项目工作区或任意环境变量路径运行。

推荐：
- 安装路径：%ProgramFiles%\JingyinAIBoard\Security\JYCanvasAuthHelper.exe。
- 安装目录 ACL：Administrators / SYSTEM 可写；普通用户只读和执行。
- Helper 版本、产品代码、签名发布者、SHA-256 文件哈希登记在安装 manifest。
- 安装器升级时先让 CRH 撤销所有会话并停止 Helper，再验证新包签名、版本与文件哈希，最后原子替换。
- 不允许运行时自更新 Helper；更新交由受签名验证的安装器完成。
- 开发模式、便携版或安装路径 ACL 无法确认时，认证能力必须 disabled。

### 4.3 代码签名与完整性

- 发布 EXE 必须 Authenticode 签名；生产端使用 WinVerifyTrust 验证文件签名和证书链。
- 除系统信任链外，还要 pin 预期 Publisher / 证书策略（含证书轮换方案），校验产品文件版本、预期安装路径和签名 manifest 哈希；“签名有效”不等于“就是本产品批准版本”。
- 安装目录不能允许普通用户写入、重命名或替换 Helper。
- 启动前检查路径规范化、文件签名、文件版本和哈希；启动后核对进程映像路径。
- 签名证书轮换必须通过受信任更新链发布新 allowlist；不允许自动信任任意有效 Authenticode 发布者。
- 不宣称可抵御管理员、SYSTEM、内核或被攻陷的更新签名密钥。

### 4.4 启动、退出、崩溃与更新

- Node 使用固定绝对路径启动 Helper，禁止 shell、命令行拼接、PATH 搜索和当前目录搜索。
- 不把 challenge、SID、资源密钥、Vault secret 放进命令行或环境变量；仅通过私有 IPC 发送。
- Helper 以当前交互用户的中等完整性级别运行，不提升管理员权限。
- 每个 Node serverBootId 对应一个 helperInstanceId；每个服务实例只允许一个活动 Helper。
- Node 退出/崩溃时，Helper 关闭管道并退出；CRH 新进程生成新 serverBootId，旧 assertion/session 全部失效。
- Helper 崩溃时 Node 立即撤销该 helperInstanceId 颁发的全部 pending challenge 和 grant；不得自动后台重试认证。
- 更新前撤销 grant、关闭 helper、等待进程句柄退出；版本不匹配时拒绝运行。
- Windows 会话变化通知是辅助撤销信号；每次敏感操作还必须重新核验当前 SID、AuthenticationId、SessionId 和进程存活状态。

## 5. IPC 安全协议

### 5.1 首选：父进程创建继承匿名管道

Node 主进程作为 parent，Helper 作为 child。优先使用两条单向匿名管道（Node→Helper stdin、Helper→Node stdout）；stderr 不承载协议数据，建议丢弃或仅输出固定非敏感诊断码。

生产级要求：
- 管道句柄由 parent 创建；仅 child 所需端设置可继承。
- 仅继承明确列出的句柄；Win32 层使用 STARTUPINFOEX + PROC_THREAD_ATTRIBUTE_HANDLE_LIST，不要将整个 parent handle table 设为可继承。
- Node child_process.spawn({stdio:['pipe','pipe','ignore'], shell:false}) 可提供 stdio pipe 传输，但 Node 公共 API 文档没有把应用层显式 Win32 handle-list 策略作为可依赖安全契约。实现阶段必须核查目标 Node 版本源码/运行行为；如无法证明，增加受审查的 C++ Node-API launcher bridge，直接使用 CreatePipe + STARTUPINFOEX handle allowlist。
- 管道句柄不暴露给网页，不使用固定命名管道名，不创建 loopback HTTP helper 端点。
- 不允许使用可预测 pipe name 作为认证凭据。

### 5.2 子进程与用户身份核验

Node 不能信任 Helper 在 JSON 中自报的 PID/SID。由可信 native bridge 在 parent 侧完成：

1. 保存本次 CreateProcess 返回的 process handle 和 PID；PID 必须来自 OS 创建结果。
2. 使用 OpenProcessToken / GetTokenInformation(TokenUser) 读取 child SID。
3. 使用 GetTokenInformation(TokenStatistics) 读取 AuthenticationId LUID。
4. 使用 ProcessIdToSessionId 读取 Terminal Services Session ID。
5. 对照 Node 主进程 token 的 SID、AuthenticationId、SessionId；三者必须一致。
6. 使用 QueryFullProcessImageName 核对映像路径；验证进程映像 Authenticode 签名、Publisher 和版本。
7. 持有 process handle 直到 helper 退出；每个 IPC 请求处理前确认进程仍然存活。
8. 进程启动时和每次用户授权前重新校验身份快照；变化则终止 Helper 并撤销全部授权。

SID 标识账户；AuthenticationId 是一次登录认证会话的 LUID；Terminal Services Session ID 是会话/桌面隔离标识。三者用途不同，不能只检查其中一个。

### 5.3 IPC 握手

- Node 生成 32 字节随机 parentNonce 和 32 字节随机 ipcSessionSecret。
- Helper 启动后，Node 在第一条 IPC 帧发送 protocolVersion、serverBootId、helperInstanceId、parentNonce、ipcSessionSecret。
- Helper 回应 helperNonce、protocolVersion、buildVersion；PID/SID/LUID/SessionId 以 parent native bridge 查询结果为准，不采信 Helper 自报值。
- 后续每帧包含递增 sequence、requestId、messageType、payload、HMAC-SHA-256；HMAC key 由 ipcSessionSecret 经 HKDF-SHA-256 派生。
- HMAC 保护本次管道会话内消息完整性和关联性；真正的用户授权证明仍是 Windows Hello assertion。
- IPC secret 只在进程内存和继承管道中存在；不得写日志、磁盘或命令行。
- Node/Helper 任一方重启即更换所有 nonce、secret 和 instance ID，旧帧无法跨进程重放。

### 5.4 消息 framing 与限流

| 项目 | 规则 |
|---|---|
| Framing | 4-byte unsigned big-endian length + UTF-8 JSON payload |
| 最大帧 | 64 KiB；超长立即关闭通道 |
| 协议版本 | 固定整数版本；未知版本 fail closed |
| 最大未完成请求 | 1 个认证请求；不并发弹多个系统认证框 |
| 频率 | 每个 serverBootId 每分钟最多 5 次用户验证启动；超过后冷却 60 秒，具体阈值真机体验验证 |
| 操作白名单 | HELLO、GET_IDENTITY、MAKE_CREDENTIAL、GET_ASSERTION、CANCEL、SHUTDOWN |
| 禁止操作 | 任意命令执行、任意文件读写、任意 URL 打开、任意凭据导出、任意进程启动 |
| 超时 | 握手 5 秒；用户交互 120 秒；IPC 单帧读写 5 秒 |
| 取消 | CANCEL 只能取消当前 requestId；取消后 challenge 永久作废 |
| 日志 | 固定 eventCode、requestId hash、耗时和错误码；禁止记录 assertion、nonce、签名、密钥或凭据 |

### 5.5 为什么不首选命名管道

命名管道可通过 DACL、PIPE_REJECT_REMOTE_CLIENTS、客户端 PID 查询和 impersonation 做安全约束，但名称随机化本身不是认证。它还需要处理创建竞争、预先占位、ACL 配置和客户端连接身份验证。继承匿名管道天然绑定本次父子进程句柄，更适合单实例 Node → Helper 通道。若未来必须支持独立常驻 Helper，才考虑带严格 DACL 的命名管道。

## 6. CRH challenge / assertion 协议

### 6.1 会话身份快照

~~~json
{
  "serverBootId": "random-uuid-per-node-process",
  "sessionIdHash": "sha256-of-opaque-session-id",
  "sessionGeneration": 7,
  "windowsSid": "S-1-5-21-...-1001",
  "logonAuthenticationId": "0x00000000:0x0004A1B2",
  "terminalSessionId": 2,
  "helperInstanceId": "random-uuid-per-helper-launch",
  "createdAt": "2026-12-08T00:00:00.000Z",
  "expiresAt": "2026-12-08T00:05:00.000Z"
}
~~~

SID、AuthenticationId、SessionId 必须来自 parent-side Windows API 核验结果。浏览器不能提交或覆盖这些字段。sessionIdHash 仅用于服务端索引，原始 cookie 只通过 HttpOnly cookie 保存。

### 6.2 Challenge 数据结构

~~~json
{
  "protocol": "jy-crh-win-auth-v1",
  "serverBootId": "uuid",
  "helperInstanceId": "uuid",
  "windowsSid": "S-1-5-21-...-1001",
  "logonAuthenticationId": "0x00000000:0x0004A1B2",
  "terminalSessionId": 2,
  "crhSessionId": "opaque-session-id",
  "sessionGeneration": 7,
  "challengeId": "uuid",
  "nonce": "base64url-32-random-bytes",
  "credentialRef": "credref:local-install-01",
  "resourceRef": "resource:customer-pool-a",
  "purpose": "vault.unlock",
  "requestedScopes": ["credential.read", "provider.use"],
  "issuedAt": "2026-12-08T00:00:00.000Z",
  "expiresAt": "2026-12-08T00:01:30.000Z",
  "userVerification": {
    "required": true,
    "authenticatorAttachment": "platform"
  }
}
~~~

设计约束：
- challenge TTL 建议 90 秒；以 server monotonic clock 管理过期，UTC 时间仅用于审计。
- nonce 至少 256-bit CSPRNG；challengeId 和 nonce 不可复用。
- credentialRef、resourceRef、purpose、requestedScopes 全部由服务端策略生成/校验，不能由浏览器任意指定。
- scopes 使用 allowlist；首版只允许最小集合。禁止 wildcard、任意 URL、任意 provider method。
- 同一 session 同时最多一个 pending challenge；创建新 challenge 时撤销旧 pending challenge。
- sessionGeneration 每次 session 重新创建、锁定、撤销或重新认证周期改变时递增。
- serverBootId 在 Node 进程启动时随机生成；进程重启后所有旧 challenge、session、grant 无条件失效。

### 6.3 Assertion 数据结构

~~~json
{
  "protocol": "jy-crh-win-auth-v1",
  "serverBootId": "uuid",
  "helperInstanceId": "uuid",
  "challengeId": "uuid",
  "nonce": "base64url-32-random-bytes",
  "crhSessionId": "opaque-session-id",
  "sessionGeneration": 7,
  "windowsSid": "S-1-5-21-...-1001",
  "logonAuthenticationId": "0x00000000:0x0004A1B2",
  "terminalSessionId": 2,
  "credentialRef": "credref:local-install-01",
  "resourceRef": "resource:customer-pool-a",
  "purpose": "vault.unlock",
  "requestedScopes": ["credential.read", "provider.use"],
  "issuedAt": "2026-12-08T00:00:15.000Z",
  "expiresAt": "2026-12-08T00:01:30.000Z",
  "userVerification": {
    "mechanism": "webauthn",
    "userVerified": true,
    "userPresent": true,
    "authenticatorAttachment": "platform",
    "credentialId": "base64url-credential-id",
    "algorithm": "COSE-algorithm-id"
  },
  "webauthn": {
    "clientDataJSON": "base64url",
    "authenticatorData": "base64url",
    "signature": "base64url",
    "userHandle": null
  }
}
~~~

Assertion 中重复的 SID/session 字段只用于关联和诊断；服务端必须与自己存储的 challenge 和 parent-side OS 身份快照比较，不能把 Helper 自报字段作为事实来源。WebAuthn 签名覆盖 authenticatorData 与 clientDataJSON 的 hash；业务上下文通过一次性 challenge 进入 clientDataJSON challenge 字段，并由服务端从 challenge 状态表取回完整上下文。

### 6.4 服务端验证与原子消费

1. 确认 challengeId 存在、状态为 PENDING、未过期、未消费。
2. 确认 serverBootId、helperInstanceId 与当前运行实例一致。
3. 确认 CRH session 存在、未撤销、未过期，sessionGeneration 与创建 challenge 时一致。
4. 重新查询当前 Helper process identity；SID、AuthenticationId、TerminalSessionId 与 session owner 完全一致。
5. 比对 challenge、nonce、credentialRef、resourceRef、purpose、scopes；任何字段不一致均拒绝。
6. 验证 clientDataJSON 的 type、challenge、origin；验证 authenticatorData RP ID hash、UP、UV；验证 credential ID、算法和签名。
7. 验证 assertion 有效期与 challenge TTL；不接受超时、未来时间、跨 serverBootId assertion。
8. 在单一临界区/事务中将 challenge 从 PENDING 原子 CAS 为 CONSUMED，并创建绑定该 sessionGeneration 的短时 grant。并发重复提交只能有一个成功。
9. Vault broker 再次核验 grant、sessionGeneration、helperInstanceId、资源、用途和 scopes 后执行操作。

**原子性要求：** 不得采用“先验签，稍后无锁删除 challenge”。应使用 Map 状态机同步临界区或持久化事务；当前 B1 Map 仅为单进程测试，不构成生产持久化设计。任何验证失败、取消或异常均把 challenge 置为 REVOKED/CONSUMED，不允许重试同一 challenge。

## 7. 完整认证时序

~~~mermaid
sequenceDiagram
  participant UI as Browser UI
  participant N as Node CRH
  participant H as Signed Helper
  participant OS as Windows Hello
  participant V as Vault Broker
  UI->>N: POST unlock intent (same-origin)
  N->>N: Validate session + policy; create one-time challenge
  N->>H: IPC GET_ASSERTION(challenge)
  H->>H: Recheck process identity and active session
  H->>UI: Native confirmation window with resource/purpose/scopes
  UI-->>H: User confirms or cancels
  alt user cancels
    H->>N: CANCELLED
    N->>N: Revoke challenge; keep Vault locked
  else user confirms
    H->>OS: WebAuthn GetAssertion (platform, UV required)
    OS-->>H: Assertion or OS error
    H->>N: Assertion + helperInstanceId
    N->>N: Verify signature, UV, SID, LUID, SessionId, context
    N->>N: Atomic consume challenge; issue short grant
    N->>V: Execute authorized Vault operation
    V->>V: DPAPI CurrentUser unprotect after grant check
    V-->>N: Operation result (never secret to browser)
    N-->>UI: Generic success / availability result
  end
~~~

### 7.1 步骤和失败处理

| 步骤 | 操作 | 失败行为 |
|---|---|---|
| 1 | 用户点击解锁 | 只创建意图；浏览器不能直接取得授权 |
| 2 | Node 校验 session/policy，创建 challenge | session 无效、资源不允许：拒绝，不启动 Helper |
| 3 | Node 通过 IPC 发送 challenge | 管道断开/身份不匹配：撤销 challenge，终止 Helper |
| 4 | Helper 原生窗口展示资源、purpose、scope 和应用发布者 | 无交互桌面、窗口无法显示：拒绝 |
| 5 | 用户确认或取消 | 取消立即作废 challenge，不允许复用 |
| 6 | WebAuthn UV required | Hello 不可用、UV 不满足、超时、失败：拒绝；不使用应用自建 PIN |
| 7 | Helper 返回 assertion | 字段不完整、超长、签名数据异常：拒绝并关闭当前请求 |
| 8 | Node 验证签名与 OS 身份 | 任一绑定字段不符：撤销 challenge/session，记录固定错误码 |
| 9 | 原子消费 challenge | 已消费/并发冲突：拒绝重放，不发 grant |
| 10 | Vault broker 校验 grant 后读取 | DPAPI 或 Vault 错误：保持 locked；不返回明文 |
| 11 | 返回业务结果 | 浏览器只获得可用性/操作结果，绝不返回秘密原文 |
| 12 | 到期/环境变化 | 立即撤销 grant；下次操作必须重新验证 |

## 8. 撤销与异常场景

### 8.1 撤销策略

- Grant 有效期建议 2 分钟；高敏感操作可要求每次操作重新认证。
- Grant 绑定 serverBootId + helperInstanceId + SID + AuthenticationId + TerminalSessionId + sessionIdHash + sessionGeneration + challengeId + resourceRef + purpose + scopes。
- 不允许“用户已经解锁，所以整个 CRH 永久解锁”。
- 锁屏、注销、切换用户、休眠、Helper/Node 退出、更新、身份快照变化时撤销相关 grant。
- Windows 会话通知作为快速撤销信号；每次 Vault 操作前仍需主动检查当前 session 状态。
- 锁屏后即使用户解锁回到同一桌面，也必须创建新 challenge 并重新完成 Windows Hello 验证。

### 8.2 异常场景矩阵

| 场景 | 错误码 | 撤销范围 | 凭据状态 | 是否允许重新认证 |
|---|---|---|---|---|
| 用户取消解锁 | AUTH_USER_CANCELLED | 当前 challenge | 加密/locked | 用户主动发起新 challenge |
| Hello 用户验证失败 | AUTH_UV_FAILED | 当前 challenge；连续失败触发冷却 | locked | 冷却后允许，遵守系统锁定 |
| Hello 不可用/未设置 | AUTH_PLATFORM_UNAVAILABLE | 当前 challenge | 不解密 | 系统设置完成后允许 |
| UV flag 缺失 | AUTH_UV_NOT_VERIFIED | 当前 challenge + 当前 grant | locked | 可重新认证，不得降级 |
| Windows 锁屏 | AUTH_SESSION_LOCKED | 当前 TerminalSessionId 全部 grant/challenge | DEK 重新视为 locked | 解锁桌面后重新认证 |
| 用户注销 | AUTH_LOGOFF | 当前 AuthenticationId 全部状态 | DPAPI 数据不删除；清除内存 DEK | 新登录后全新 session |
| 用户切换 | AUTH_USER_SWITCHED | 原 SessionId/AuthenticationId 全部 grant | locked | 新用户独立 session |
| 登录会话结束 | AUTH_LOGON_SESSION_ENDED | 当前 SID+LUID 全部状态 | locked | 新 LUID 下重新认证 |
| 休眠/唤醒 | AUTH_POWER_STATE_CHANGED | 所有 grant/pending challenge | 清除临时明文并重新锁定 | 唤醒后重新认证 |
| Helper 崩溃/退出 | AUTH_HELPER_DIED | 当前 helperInstanceId 全部状态 | locked | 用户重新触发 |
| Node 服务重启 | AUTH_SERVER_RESTARTED | 全部状态，serverBootId 改变 | locked | 新服务启动后重新认证 |
| Helper 更新/签名变化 | AUTH_HELPER_VERSION_MISMATCH | 全部状态 | locked | 安装器验证更新后允许 |
| IPC 断开/帧错误 | AUTH_IPC_BROKEN | 当前 helperInstanceId 全部状态 | locked | 用户重新发起 |
| assertion 重放 | AUTH_ASSERTION_REPLAYED | 对应 challenge | 不解密 | 新 challenge 可用；风暴触发冷却 |
| 不同 CRH session 使用 assertion | AUTH_SESSION_BINDING_MISMATCH | 被攻击 challenge | 不解密 | 原 session 可重新认证 |
| 不同 SID 进程访问 | AUTH_SID_MISMATCH | 当前 helperInstanceId 和请求 session | locked | 当前 SID 进程创建新 session |
| LUID/Terminal Session 不一致 | AUTH_LOGON_CONTEXT_MISMATCH | 当前登录上下文 grant | locked | 当前交互会话重新建立后允许 |
| 恶意网页触发 | AUTH_ORIGIN_REJECTED / AUTH_USER_INTENT_REQUIRED | 当前请求；异常频率时冷却 | 不解密 | 用户从 JY-Canvas 原页面主动触发 |
| WebAuthn RP/origin 未验证 | AUTH_RP_BINDING_UNVERIFIED | 当前 challenge | locked | RP 配置验证后允许 |
| DPAPI 解密失败 | VAULT_KEY_UNAVAILABLE | 当前 grant | 不重建、不覆盖、不降级；保留加密 blob | 同用户密钥恢复后允许 |
| 无桌面/SSH/Session 0 | AUTH_INTERACTIVE_SESSION_REQUIRED | 当前请求 | locked | 交互桌面登录后允许 |
| 无生物识别硬件 | AUTH_BIOMETRIC_UNAVAILABLE | 当前请求按策略判断 | Hello PIN + UV 可用可继续，否则 locked | 按已批准 Hello UV policy |
| 多用户并发 | AUTH_USER_CONTEXT_CONFLICT | 只影响各自 session | 每 SID 独立 Vault namespace | 各用户独立认证 |

### 8.3 Windows 会话状态监听

Helper 运行于交互用户会话，注册 WTS session notifications，处理 WTS_SESSION_LOCK、WTS_SESSION_UNLOCK、WTS_SESSION_LOGOFF、WTS_SESSION_LOGON、WTS_CONSOLE_DISCONNECT、WTS_REMOTE_DISCONNECT。并监听电源状态广播，休眠时撤销 grant。

通知不是唯一安全控制：每次 Vault 操作前还需核验 token SID、AuthenticationId、TerminalSessionId、Helper PID 和 session state。锁屏后不保留可继续使用的授权。

## 9. 威胁模型

| 威胁 | 防护 | 限制/剩余风险 |
|---|---|---|
| 恶意网页访问 loopback | 精确 Host/Origin、Fetch Metadata、CORS、只绑定 127.0.0.1、拒绝 DNS 名称/别名、请求体限制 | 不能阻止同源 XSS |
| 同源 XSS | 浏览器不能访问 IPC；每次解锁显示可信 Helper 原生确认窗口，显示资源/purpose/scopes；Hello UV；限流 | XSS 可骚扰用户弹窗；不能只依赖 Origin |
| 恶意网页诱导解锁 | Helper 窗口显示明确交易内容；用户必须原生确认；不允许静默认证 | 用户仍可能被社会工程诱导 |
| 同一 Windows 用户恶意进程 | 私有匿名管道、进程句柄、SID/LUID 核验、安装 ACL、Helper 签名 | 同用户恶意进程可能读同用户内存、注入或复制句柄；不承诺完全防御 |
| 恶意替换 Helper | Program Files ACL、Authenticode、Publisher pin、hash/version allowlist、签名安装更新 | 管理员/SYSTEM 或签名链被攻陷可绕过 |
| 伪造 Helper | 只与本次启动 child process/pipe 通信；验证 image path、签名、PID、SID/LUID | Node 或同用户进程被攻陷时信任链失效 |
| IPC 劫持 | 继承匿名管道，不开放端口；限制句柄继承；消息 HMAC/sequence/length | 同用户具备调试/句柄复制能力时仍有风险 |
| 会话跨用户复用 | SID + AuthenticationId + TerminalSessionId + sessionGeneration 全绑定 | 管理员可操纵系统身份上下文 |
| assertion 重放 | 256-bit nonce、challenge TTL、原子消费、serverBootId/helperInstanceId/sessionGeneration | 服务端状态回滚或多进程状态设计错误会破坏保证 |
| 本地日志泄露 | 固定事件码；禁止写 assertion/nonce/秘密/SID；日志最小化 | 系统调试/崩溃 dump 仍可能暴露内存 |
| 凭据内存残留 | 最短明文驻留；独立 Vault broker；操作结束清零 buffer；禁用不必要 dump | JS/V8 GC 无法保证确定性清零 |
| 软件升级链污染 | 签名安装器、签名 manifest、版本 pin、更新前撤销 session | 签名私钥、CI 发布凭据或管理员环境被攻陷时无法保证 |
| 管理员/root/内核级攻击 | 不作防护承诺 | 管理员、SYSTEM、内核级恶意软件可读取/注入进程或篡改系统 API |

**安全目标边界：** 本方案目标是阻止恶意网页、跨 Windows 用户访问、未授权本机 HTTP 请求、伪造 Helper、IPC 重放和授权跨 CRH session 复用。不承诺防御同一用户权限下已取得进程注入/调试权限的恶意软件、管理员/SYSTEM、内核/固件级攻击、Windows Hello/TPM 本身被攻陷、签名发布链被攻陷或用户主动确认了被社会工程伪装的操作。

## 10. Windows 10/11 兼容性矩阵

核查日期：2026-12-08。API 可用性与 OS 安全维护状态是两个独立维度。

| 系统/版本 | WebAuthn API | 重要差异 | 建议 |
|---|---|---|---|
| Windows 10 < 1903 | 不在 WebAuthn Win32 API 官方最低支持范围内 | 不支持主认证路径 | 不支持，fail closed |
| Windows 10 1903–21H2 | API 文档列为 Windows 10 1903+；算法/Hello 平台凭据需实机探测 | ECC 能力不可按 Win11 22H2 假设；多个版本已停止服务 | 不支持产品级部署 |
| Windows 10 22H2 (19045) Home/Pro/Enterprise/Education | WebAuthn API 在技术版本范围内 | 仍需验证 platform authenticator、UV、算法和 RP/origin | 常规支持已于 2025-10-14 结束；无有效 ESU 不支持 |
| Windows 10 22H2 + 有效商业 ESU | API 能力同 22H2 | 仍需真机验证 | 受限兼容目标；按 edition/ESU enrollment 核验 |
| Windows 10 LTSC / IoT LTSC | 取决于具体 LTSC 版本和 SDK/API 组件 | 不可把普通 22H2 生命周期套用到 LTSC | 按对应产品生命周期和实机能力白名单支持 |
| Windows 11 < 22H2 | WebAuthn API 可用 | 不应假设有 22H2 新增 ECC 能力 | 仅当前仍在服务期的具体版本可支持；算法 runtime probe |
| Windows 11 22H2+ | WebAuthn API 可用；Microsoft 标注从 22H2 起支持 ECC algorithms | 可按 ES256 等受支持算法协商；仍需检查 API version | 仅支持 Microsoft 当前仍在服务期的版本/edition |
| Windows 11 24H2+ | 24H2 增加 WebAuthn plugin passkey manager 支持 | 本设计默认不使用 plugin passkey manager | 不改变首版认证器策略 |

### 10.1 最低版本建议

- API 技术最低版本：Windows 10 version 1903（WebAuthn Win32 API 官方 runtime requirement）。
- **产品安全最低版本：Windows 11 的 Microsoft 当前受支持版本。**
- Windows 10 不列为默认受支持平台；仅在仍获安全更新的 LTSC/IoT LTSC 或有效商业 ESU 环境中，且实机验证通过后作为兼容选项。
- 不以“API 可调用”作为“平台安全支持”的依据。
- 每次启动执行 capability probe：系统 build、edition、WebAuthn API version、platform authenticator availability、算法支持、UV 能力、Helper 签名和安装 ACL。任一失败则禁用 Vault。

### 10.2 Hello 不可用、PIN fallback 与无生物识别硬件

| 情况 | 预期行为 |
|---|---|
| 无指纹/人脸硬件，但 Windows Hello PIN 已配置 | 允许系统 PIN 作为 UV；仅当 assertion UV flag 为真 |
| 无生物识别且未配置 Hello PIN | 不可解锁；提示在 Windows 设置配置 Hello |
| Hello 被组策略禁用 | 不可解锁 |
| WebAuthn platform authenticator 不可用 | 不可解锁；不自动切换外部认证器 |
| 只有外部 FIDO2 安全密钥 | 首版默认不支持；需单独产品授权 |
| 用户取消 | challenge 作废，不改变 Vault 持久数据 |
| Hello PIN/生物识别失败 | 交由 Windows Hello 自身限流/锁定；应用不绕过 |
| RDP/VDI/Session 0/无桌面 | 默认不支持；证明 UI 与当前登录 session 绑定后才可放开 |

### 10.3 必需真机环境

1. Windows 11 当前受支持版本，TPM 2.0 + Hello PIN。
2. Windows 11 当前受支持版本，Hello 指纹。
3. Windows 11 当前受支持版本，Hello 人脸（支持的硬件）。
4. Windows 11 当前受支持版本，无生物识别硬件但已配置 Hello PIN。
5. Windows 10 22H2 + 有效 ESU，Hello PIN；明确测试算法和 WebAuthn API version。
6. Windows 10 LTSC/IoT LTSC（仅在产品决定支持的具体版本）。
7. 本地账户、Microsoft Account、Entra ID/域账户分别测试。
8. 标准用户、多个 Windows 用户并发。
9. 快速用户切换、锁屏/解锁、注销/重新登录。
10. RDP/VDI（若决定支持，否则验证并明确拒绝）。
11. Helper 更新、签名无效、文件替换、安装目录 ACL 异常。
12. Node 服务重启、Helper 崩溃、休眠/唤醒。

## 11. 与现有 JY-Canvas 的集成边界（只读核查）

### 11.1 现有代码路径

| 文件 | 当前事实 | 未来集成边界 |
|---|---|---|
| server/features/customer-resource-hub-b1/prototype.js | 独立 B1 HTTP 原型；导出 createB1Prototype、listenWithFallback；使用进程内 bootstrapSecret、Map challenges/sessions；不接入正式 app | 不能直接把 bootstrapSecret 替换成布尔值；未来拆分 auth state、helper client、assertion verifier、vault broker |
| server/features/customer-resource-hub-b1/mock-vault.js | 进程内 Map，仅接受 B1_FAKE_CREDENTIAL:: 虚构 fixture；无系统凭据访问 | 保留为测试 double；未来真实 adapter 与 mock adapter 分离 |
| server/app.js | 创建 Express app、注册正式业务路由；没有导入 B1 prototype | 本阶段不接线；未来仅通过独立 CRH feature module 注册隔离路由 |
| server/index.js | 正式入口：attachFrontend → startup recovery → listenOnPort | 不修改；未来 Helper 生命周期须与 serverBootId 同步，失败不影响其他业务启动 |
| server/core/app-bootstrap.js | createAppBootstrap(app) 创建 listener；绑定 127.0.0.1；端口占用时递增 fallback；可自动打开浏览器 | 不修改现有启动/端口行为；CRH 必须使用实际 listener 端口 |
| server/core/app-paths.js | 根据 release root、macOS app bundle、Windows packaged exe 等选择 rootDir/dataDir/appSettingsFile；开发和打包路径不同 | Helper 安装路径不能依赖用户可写 rootDir；必须来自受保护安装 manifest/固定 Program Files 路径 |

### 11.2 已有能力

- B1 prototype 使用 127.0.0.1 listener 和实际端口构建 Host/Origin 检查。
- Host、Origin、Fetch Metadata、socket loopback 地址检查。
- 一次性 HTTP challenge 与 CSRF nonce 轮换。
- 短时进程内 session 和 HttpOnly / SameSite=Strict cookie。
- Mock Vault 的虚构 fixture 限制。
- 动态端口 fallback helper。
- B1 原型没有被导入 server/app.js 或 server/index.js。

### 11.3 模拟能力与缺失能力

- bootstrapSecret 是测试 harness 内存返回值，不是 OS 身份证明。
- challenge Map / session Map 是单进程测试状态，不是持久化、跨进程事务或多 worker 原子消费机制。
- 没有 Helper 子进程、签名校验、SID/LUID/SessionId 核验或 IPC。
- 没有 WebAuthn credential registration、assertion signature verification、RP/origin policy。
- 没有 DPAPI、Credential Manager、Hello 或 Vault 持久化。
- 没有 WTS lock/logoff、power-state 事件撤销。
- 现有 loopback HTTP 防护不证明请求来自 JY-Canvas 进程，也不防同源 XSS。

### 11.4 未来接入建议（不授权执行）

另行授权后可增加独立模块：
- server/features/customer-resource-hub-b1/windows-auth/：Helper lifecycle、IPC framing、identity snapshot、assertion verification。
- server/features/customer-resource-hub-b1/auth-state/：serverBootId、sessionGeneration、challenge/grant 原子状态机。
- server/features/customer-resource-hub-b1/vault-broker/：DPAPI CurrentUser envelope 与秘密操作边界。
- 原生 Helper 源码/安装工程独立目录，不混入普通前端 bundle。
- CRH 路由与 AI 画板、图片/视频生成、DetailStudio、收费渠道和计费路由隔离。

**禁止集成方向：**
- 不把客户资源凭据交给画板收费中转站或现有渠道计费网关。
- 不创建第二套收费网关。
- 不复活旧 DetailStudio。
- 不改变现有图片生成、编辑、视频生成、Agent、画板启动链路。
- 不在浏览器 localStorage/sessionStorage/cookie 可读区保存秘密。
- 不让浏览器接触 Vault 明文、DPAPI blob 或 WebAuthn 私钥。

## 12. 错误码规范

| 错误码 | HTTP 建议 | 含义 |
|---|---:|---|
| AUTH_PLATFORM_UNAVAILABLE | 503 | WebAuthn/Hello 不可用或系统版本不满足 |
| AUTH_INTERACTIVE_SESSION_REQUIRED | 409 | 没有可用交互桌面会话 |
| AUTH_HELPER_UNTRUSTED | 503 | 签名、Publisher、路径、版本或 ACL 校验失败 |
| AUTH_HELPER_DIED | 503 | Helper 进程意外退出 |
| AUTH_IPC_BROKEN | 503 | IPC 断开、HMAC 错误、帧错误或超时 |
| AUTH_SID_MISMATCH | 403 | Windows SID 与 session owner 不匹配 |
| AUTH_LOGON_CONTEXT_MISMATCH | 403 | AuthenticationId / TerminalSessionId 不匹配 |
| AUTH_USER_CANCELLED | 401 | 用户取消 |
| AUTH_UV_FAILED | 401 | Hello 用户验证失败 |
| AUTH_UV_NOT_VERIFIED | 401 | Assertion 未满足 UV required |
| AUTH_ASSERTION_INVALID | 401 | WebAuthn 签名、RP ID、origin、credential 或 flags 验证失败 |
| AUTH_RP_BINDING_UNVERIFIED | 503 | Native WebAuthn RP/origin 规则未验证 |
| AUTH_CHALLENGE_EXPIRED | 401 | Challenge 过期 |
| AUTH_ASSERTION_REPLAYED | 409 | Challenge 已消费/重复提交 |
| AUTH_SESSION_BINDING_MISMATCH | 403 | assertion 与目标 CRH session/generation 不匹配 |
| AUTH_SCOPE_DENIED | 403 | scope 不在 allowlist |
| AUTH_SESSION_LOCKED | 401 | Windows session 已锁屏 |
| AUTH_LOGOFF | 401 | 用户已注销 |
| AUTH_USER_SWITCHED | 401 | Windows 用户或登录上下文变化 |
| AUTH_POWER_STATE_CHANGED | 401 | 休眠/唤醒导致授权失效 |
| AUTH_RATE_LIMITED | 429 | 用户认证启动频率超限 |
| VAULT_KEY_UNAVAILABLE | 503 | DPAPI CurrentUser 无法解封 Vault key |
| VAULT_LOCKED | 423 | 没有有效授权 grant |
| VAULT_OPERATION_DENIED | 403 | grant 不允许当前资源/用途/操作 |

错误响应不得返回异常堆栈、签名、nonce、SID 原文或任何凭据材料。

## 13. 后续分阶段实施计划（仅规划）

| 阶段 | 目标 | 交付物 | 通过条件 | 当前状态 |
|---|---|---|---|---|
| W0 | Windows Hello/WebAuthn 最小 PoC | 独立验证程序，不接 JY-Canvas | Win11 platform authenticator + UV assertion 成功；RP/origin 明确；签名可独立验证 | 未授权 |
| W1 | Helper 打包与信任链 | 签名 Helper、安装 ACL、版本 manifest、更新策略 | 文件替换、签名无效、路径劫持 fail closed | 未授权 |
| W2 | IPC 与 OS 身份桥接 | 匿名管道、handle allowlist、PID/SID/LUID/SessionId 检查 | 伪造子进程、跨 SID、帧重放、崩溃测试通过 | 未授权 |
| W3 | CRH challenge/assertion | session binding、原子消费、grant 撤销 | 重放、跨 session、跨 boot、scope 越权全部拒绝 | 未授权 |
| W4 | DPAPI CurrentUser Vault adapter | 仅虚构 fixture 加密/解锁实验 | 不读真实凭据；锁屏/注销/切换用户行为验证 | 未授权 |
| W5 | OS 集成与真机矩阵 | Win11 / 合格 Win10 LTSC/ESU 证据 | 所有必测场景记录原始证据；Mock 不替代真机 | 未授权 |
| W6 | 只读安全复核 | 架构与实现证据审计 | 负责人独立审核并另行授权 | 未授权 |

## 14. 自动化与真机验证计划

### 14.1 Mock 单元测试（不证明 OS 安全）

- challenge nonce 格式/随机性、TTL、过期。
- challenge 原子消费与并发双提交。
- serverBootId、helperInstanceId、sessionGeneration 绑定。
- SID、AuthenticationId、TerminalSessionId 不匹配拒绝。
- scope、resourceRef、purpose 越权拒绝。
- assertion 重放、跨 session、跨 boot 拒绝。
- 错误码稳定、日志不包含签名/nonce/凭据。
- IPC 长度、序列号、HMAC、未知 message type、频率限制。
- Helper crash、Node restart 后 grant 全撤销。
- Vault adapter mock 和 fail-closed 行为。

Mock 只能验证应用状态机与协议实现，不能证明 Windows Hello、DPAPI、SID、WTS、Authenticode 或管道 OS 权限真实安全。

### 14.2 Windows OS 集成测试

- 调用 WebAuthn API 检查 API version。
- 注册 platform credential；验证 PLATFORM attachment。
- userVerification REQUIRED 的成功/取消/失败结果。
- 验证 authenticatorData UP/UV flags。
- 对有效 challenge 验签；篡改 challenge、origin、RP ID hash、signature 时拒绝。
- DPAPI CurrentUser 同用户解封成功；不同用户/不同配置文件失败。
- 验证 LocalMachine 模式不被调用。
- Helper 签名、Publisher pin、路径 ACL、文件哈希、版本策略。
- Parent/child PID、SID、AuthenticationId、TerminalSessionId 对照。
- WTS lock/unlock/logoff/user-switch 通知和授权撤销。
- Power suspend/resume 后授权撤销。
- Anonymous pipe handle inheritance allowlist、管道关闭和进程退出行为。

### 14.3 Windows 真机测试

每个支持的 Windows edition/build 都必须真实运行并记录：
- Windows edition、version、build、patch date、servicing/ESU 状态。
- Hello 是否启用、PIN 是否配置、生物识别设备型号和驱动版本（不记录生物特征）。
- TPM 状态、WebAuthn API version、platform authenticator availability、注册算法。
- Helper 版本、签名 Publisher、安装路径 ACL。
- 用户取消、认证失败、锁屏、切换用户、注销、休眠、重启等证据。
- assertion 验证结果、挑战消费状态和撤销事件。
- 不能把一台 Windows 11 机器成功写成 Windows 10/11 全面支持。

## 15. BLOCKED / UNKNOWN 项

1. **WebAuthn native RP/origin：** 为当前动态 loopback 服务设计稳定、合规 RP ID 与 native client origin，且不能让动态端口、恶意网页或本地 DNS 影响验证；需独立 PoC。
2. **Windows 10 算法兼容性：** Microsoft 文档明确 ECC API 支持从 Windows 11 22H2 起；Windows 10 具体 build 与 Hello platform authenticator 可用算法需按实际设备验证，不能未经测试承诺 ES256。
3. **Windows 10 产品支持策略：** 普通 Windows 10 22H2 已结束常规支持；需负责人决定是否支持有效商业 ESU / 特定 LTSC / IoT LTSC，并建立 edition 白名单。
4. **Helper 与 Node IPC 的 handle allowlist：** Node child_process 提供 stdio pipe，但需证明目标 Node 运行时的 Windows 句柄继承范围；否则必须使用原生启动桥接。
5. **Helper 安装形态：** 当前 app-paths 允许源码、便携和打包多种路径；必须决定签名 Helper 的受保护安装路径、安装器和更新链。用户可写目录不能作为生产信任根。
6. **WebAuthn credential 恢复：** 用户重置 Hello PIN、删除/重建 credential、重装应用或更换 Windows 用户后，credential 可能失效；需重新注册流程，不能自动回退静态 DPAPI 解密。
7. **账户类型差异：** 本地账户、MSA、Entra、域账户的 Hello enrollment 和 WebAuthn 平台认证器行为需在真机矩阵核验。
8. **远程桌面/VDI：** 默认不支持；需证明认证 UI 与当前登录 session 绑定后才可放开。
9. **内存清零：** Node/V8 GC 无法保证确定性清零；敏感明文应尽可能留在原生 Vault broker，不能长期放在 JS heap。
10. **签名发布链：** Publisher pin、证书轮换、安装器签名、版本回滚防护和 CI 签名密钥管理尚未定义。

## 16. 官方资料与核查记录

以下优先采用 Microsoft 官方文档。适用版本与结论按 2026-12-08 核查；官方页面未明确某项兼容版本时标记 UNKNOWN，不推断。

| 资料标题 | 原始链接 | 适用版本/范围 | 本设计采用的结论 |
|---|---|---|---|
| WebAuthn API | https://learn.microsoft.com/en-us/windows/win32/webauthn/-webauthn-portal | Windows 10 1903+、Windows 11 | Win32 原生 API；支持 Windows Hello 平台认证器和外部 FIDO2 authenticator |
| WebAuthn APIs for passwordless authentication on Windows | https://learn.microsoft.com/en-us/windows/security/identity-protection/hello-for-business/webauthn-apis | Windows 10、Windows 11；ECC 从 Win11 22H2；plugin passkey manager 从 24H2 | 必须做 API version 与算法能力探测 |
| WebAuthNAuthenticatorGetAssertion | https://learn.microsoft.com/en-us/windows/win32/api/webauthn/nf-webauthn-webauthnauthenticatorgetassertion | Windows WebAuthn API 支持范围 | 原生 API 生成 authenticator assertion |
| WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS | https://learn.microsoft.com/en-us/windows/win32/api/webauthn/ns-webauthn-webauthn_authenticator_get_assertion_options | 依 WebAuthn API 版本 | 可设置 authenticator attachment 与 user verification requirement |
| WebAuthNGetApiVersionNumber | https://learn.microsoft.com/en-us/windows/win32/api/webauthn/nf-webauthn-webauthngetapiversionnumber | Windows WebAuthn API 支持范围 | 运行时检查 API version |
| WebAuthN constants | https://learn.microsoft.com/en-us/windows/win32/webauthn/webauthn-constants | 依 SDK/API 版本 | PLATFORM attachment、REQUIRED user verification 常量 |
| Windows Hello | https://learn.microsoft.com/en-us/windows/apps/develop/security/windows-hello | Windows app development | 设备绑定密钥；应用请求签名而非读取私钥；支持 challenge-response |
| KeyCredentialManager Class | https://learn.microsoft.com/en-us/uwp/api/windows.security.credentials.keycredentialmanager | Windows 10 Universal API Contract 1.0 起 | KeyCredential API；桌面包身份边界需实机验证 |
| KeyCredential.RequestSignAsync | https://learn.microsoft.com/en-us/uwp/api/windows.security.credentials.keycredential.requestsignasync | WinRT API；Windows 10+ build 列表见页面 | 请求用户对数据进行密码学签名 |
| Windows Hello for Business FAQ | https://learn.microsoft.com/en-us/windows/security/identity-protection/hello-for-business/hello-faq | Windows Hello for Business | PIN fallback、硬件/生物识别策略；不可与普通 Windows Hello 混为一谈 |
| CredReadA function | https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credreada | Windows Win32 | 读取当前 token 对应 logon session 的 Credential Set |
| CredWriteW function | https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credwritew | Windows Win32 | 写入当前 token 对应 credential set |
| CryptProtectData function | https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata | Windows Win32 | DPAPI CurrentUser/LocalMachine 边界；prompt flow 弃用说明 |
| CryptUnprotectData function | https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptunprotectdata | Windows Win32 | 静态数据解封，不等于本次用户认证 |
| CRYPTPROTECT_PROMPTSTRUCT | https://learn.microsoft.com/en-us/windows/win32/api/dpapi/ns-dpapi-cryptprotect_promptstruct | Windows Win32 | 不依赖提示式 DPAPI 解锁流程 |
| Create processes | https://learn.microsoft.com/en-us/windows/win32/procthread/creating-processes | Windows Win32 | CreateProcess 继承句柄安全建议；显式 handle list |
| Inheritance (Processes and Threads) | https://learn.microsoft.com/en-us/windows/win32/procthread/inheritance | Windows Win32 | 子进程句柄继承模型与 PROC_THREAD_ATTRIBUTE_HANDLE_LIST |
| Pipe Handle Inheritance | https://learn.microsoft.com/en-us/windows/win32/ipc/pipe-handle-inheritance | Windows Win32 | 匿名管道继承和 stdio 重定向流程 |
| Named Pipe Security and Access Rights | https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights | Windows Win32 | 命名管道 DACL 与默认 ACL 风险 |
| CreateNamedPipeW | https://learn.microsoft.com/en-us/windows/win32/api/namedpipeapi/nf-namedpipeapi-createnamedpipew | Windows Win32 | PIPE_REJECT_REMOTE_CLIENTS |
| GetTokenInformation | https://learn.microsoft.com/en-us/windows/win32/api/securitybaseapi/nf-securitybaseapi-gettokeninformation | Windows Win32 | TokenUser / TokenStatistics 等身份数据 |
| ProcessIdToSessionId | https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-processidtosessionid | Windows Vista+ | 查询进程 Terminal Services session |
| WM_WTSSESSION_CHANGE | https://learn.microsoft.com/en-us/windows/win32/termserv/wm-wtssession-change | Windows Vista+ | WTS lock/unlock/logon/logoff/disconnect 通知 |
| WinVerifyTrust | https://learn.microsoft.com/en-us/windows/win32/api/wintrust/nf-wintrust-winverifytrust | Windows Win32 | Authenticode trust verification；仍需 Publisher pin 与版本策略 |
| Windows 10 reaching end of support | https://learn.microsoft.com/en-us/lifecycle/announcements/windows-10-end-of-support | Windows 10 22H2 普通 editions | 常规支持于 2025-10-14 结束 |
| Extended Security Updates (ESU) program for Windows 10 | https://learn.microsoft.com/en-us/windows/whats-new/extended-security-updates | Windows 10 ESU | 商业/教育组织最多可获得三年安全更新；需核验实际 enrollment |
| Supported versions of Windows client | https://learn.microsoft.com/en-us/windows/release-health/supported-versions-windows-client | Windows 10/11 | 版本服务状态必须按 edition/channel 核验 |
| Node.js child_process | https://nodejs.org/api/child_process.html | Node.js 当前 LTS | child_process / stdio pipe 能力；不替代 Win32 peer identity 验证 |
| Node.js net | https://nodejs.org/api/net.html | Node.js 当前 LTS | Windows named pipe 支持；不替代 ACL/SID 验证 |

### 16.1 官方能力、架构推导与 UNKNOWN 的区分

**已由官方资料确认：**
- Windows WebAuthn Win32 API 从 Windows 10 1903 起可用，可与 Windows Hello 平台认证器及外部 FIDO2 authenticator 交互。
- Windows 11 22H2 起 WebAuthn API 增加 ECC 算法支持；24H2 增加 plugin passkey manager 支持。
- WebAuthn assertion API 支持设置 platform/cross-platform attachment 与 user verification requirement。
- Credential Manager 读取当前 token 对应 logon session 的凭据集。
- DPAPI LocalMachine 不是同机多用户隔离方案；DPAPI prompt flow 有弃用公告。
- Windows 可通过 token API 查询 SID/TokenStatistics，通过 ProcessIdToSessionId 查询 Terminal Services session；WTS 可通知锁屏、注销和会话变化。
- CreateProcess 支持显式继承句柄列表；WinVerifyTrust 可执行 Authenticode trust verification。
- Windows 10 普通版本常规支持已结束。

**由官方能力推导出的架构建议：**
- Hello/WebAuthn 负责每次用户验证；DPAPI CurrentUser 负责静态保护。
- Helper 负责原生 UI、OS token 身份采集和 IPC；Node 服务负责 CRH session 与 challenge/grant 状态。
- 以 SID + AuthenticationId + TerminalSessionId 区分账户和登录会话。
- 每次解锁 assertion 必须绑定资源、用途、scopes 和 sessionGeneration，并由服务端原子消费。
- Windows 10 应作为受限兼容平台，不可因 API 存在就默认支持。

**UNKNOWN / BLOCKED：**
- 本项目动态 loopback 环境下 WebAuthn native RP/origin 的最终配置。
- 所有目标 Windows 10 build 上 Windows Hello platform authenticator 的实际算法支持。
- 当前 JY-Canvas 打包形态下 Helper 的 package identity、安装路径、签名更新和启动句柄白名单。
- 具体账户类型、RDP/VDI、快速用户切换的认证 UI 与撤销行为。
- Helper 的签名发布者、证书轮换和构建发布链。

## 17. 最终结论

**当前设计结论：PARTIAL / BLOCKED FOR IMPLEMENTATION。**

已经可以确定：
- 使用独立、签名、受保护安装的 Windows 原生 Helper。
- 优先采用 Windows WebAuthn Win32 API + Windows Hello platform authenticator + UV required。
- DPAPI CurrentUser 只负责静态 Vault key protection；Credential Manager 不是用户在场证明；DPAPI LocalMachine 禁止。
- Node ↔ Helper 优先使用本次父子进程匿名管道，严格限制句柄继承并验证 PID/SID/LUID/TerminalSessionId。
- CRH 服务端通过一次性 challenge/assertion、sessionGeneration、原子消费和短时 grant 绑定用户、会话、资源、用途和 scopes。
- 锁屏、注销、切换用户、休眠、服务重启、Helper 崩溃和更新均撤销授权。

**当前不足以进入 B1 Windows 认证补充实现的原因：**
1. WebAuthn native RP/origin 与动态 loopback 服务的绑定规则尚未 PoC 验证。
2. Windows 10 算法/Hello 兼容性与当前安全维护状态尚未形成可支持矩阵。
3. Helper 安装、签名、更新和 Node 显式句柄继承方案尚未在项目当前发行形态验证。
4. 多账户、RDP、锁屏/注销撤销等关键行为尚无真机证据。

如需推进，应先单独授权 W0：仅做独立 Windows Hello/WebAuthn 技术 PoC，使用虚构 challenge 和测试凭据，不接入 JY-Canvas 正式启动链路、不接真实 API Key、不读系统真实凭据、不修改 B1 原型。W0 通过后再提交独立 Helper/IPC 实施任务书。

**本报告不构成代码实施授权。PR #2、PR #3 保持 Open；main 不修改；不启动 B1 补充实现、B2 或 B3。**
