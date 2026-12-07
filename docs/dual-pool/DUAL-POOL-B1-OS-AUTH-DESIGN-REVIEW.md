# JY-CANVAS · DUAL-POOL-B1-OS-AUTH-DESIGN-REVIEW

> 状态：架构设计评估（只读现状核查 + 官方资料研究）；不是实现批准。  
> 核查日期：2026-12-07  
> 仓库：`sdssdfegg/JY-Canvas`  
> main 基线：`b369ae81337034e08a0615dec20d5678f8032489`  
> B1 PR #2 核查 HEAD：`c3e9ec1d4695d4857ac30a2822f236318bc7cd4e`（PR 保持 Open、未合并）  
> 本文只新增设计文档，不代表任何 OS API 已在 JY-Canvas 中集成或通过真机验证。

## 0. 执行摘要与架构裁决

**结论：PARTIAL / BLOCKED FOR IMPLEMENTATION。当前设计足以确定后续技术路线，但不足以直接进入跨平台 B1 补充实现。** 原因是 Windows 与 macOS 有可形成强用户在场证明的原生能力；Linux 的桌面、Secret Service、交互认证行为并不统一，必须先定义受支持的桌面环境与认证等级。另需先完成可信辅助进程与 CRH 会话绑定协议的安全设计审查。

推荐采用 **平台专用可信辅助进程 + 平台认证适配层 + CRH 服务端一次性挑战验证** 的组合架构，而不是让浏览器直接调用系统密钥库，也不是仅在 Node.js 进程中返回 `success: true`。

核心原则：

1. **凭据存储不等于用户认证。** Credential Manager、DPAPI、Keychain、Secret Service 解决的是秘密存放、访问控制或解锁；只有在具体配置和调用路径确实触发 OS 用户验证时，才可作为本次用户在场证据。
2. **本机 HTTP 的 loopback、Host、Origin、Fetch Metadata 不是 OS 身份证明。** 它们只能收紧浏览器请求边界，不能证明请求来自可信 JY-Canvas 进程。
3. **OS 认证成功必须转化为服务端可验证、一次性、绑定本次任务的证据。** 不接受浏览器提交布尔值、可重放的固定 token、只绑定用户而不绑定会话的结果。
4. **浏览器永远不接触凭据原文。** Vault secret 只允许由可信本机进程经受保护 IPC 交给 CRH 服务端的受限执行模块；不得返回网页 JavaScript。
5. **平台能力不一致时禁止静默降级。** Windows/macOS 可进入原生认证实现评估；Linux 仅在已验证的桌面/Secret Service/认证策略组合下开放。没有可验证交互授权时，该平台 CRH Vault 解锁保持 disabled / unavailable。
6. **不能抵御同一 OS 用户权限下已被攻陷的任意本机恶意进程、管理员/root 或完整应用进程注入。** 方案目标是阻止恶意网页、跨用户访问、无授权的本机请求和重放，不应宣传成对同用户恶意软件的绝对隔离。

### 0.1 推荐决策

| 平台 | 凭据保护 | 明确用户授权 | 建议状态 |
|---|---|---|---|
| Windows 10/11 | Credential Manager（当前用户凭据集）或 DPAPI CurrentUser；避免 LocalMachine | 首选 Windows Hello WebAuthn challenge-response；受支持的 Win32 helper；备用交互凭据验证需单独设计 | 有可用且验证成功的 WebAuthn/Hello 或批准的强交互认证时启用；否则关闭 |
| macOS | Keychain item + `WhenUnlockedThisDeviceOnly`；更高敏感度使用 Secure Enclave 私钥 | Keychain `SecAccessControl` 的 userPresence / biometryCurrentSet，并由 LAContext/Keychain 触发系统 UI | 可优先实现；要求签名的原生 helper 和实机验证 |
| Linux | Secret Service API；GNOME Keyring / KWallet；每个登录用户独立 | Secret Service Prompt / KWallet open prompt 可用于凭据库解锁，但不保证每次调用都触发用户认证 | 仅支持经过认证的桌面组合；无可信每次授权证明时严格关闭 |
| 无桌面 / SSH / headless | 不把环境变量或明文文件当替代 Vault | 无可靠交互授权通道 | 默认不支持解锁；除非未来设计独立、明确批准的 headless 安全机制 |

## 1. 核查基线与 PR 状态

### 1.1 GitHub 核查

- 远端 main 最新 commit 核查结果：`b369ae81337034e08a0615dec20d5678f8032489`。
- PR #2：`https://github.com/sdssdfegg/JY-Canvas/pull/2`，Open、未合并；PR 描述记录最终 HEAD `c3e9ec1d4695d4857ac30a2822f236318bc7cd4e`。
- PR #2 变更文件白名单为 5 个：
  - `.github/workflows/dual-pool-p05-b1.yml`
  - `docs/dual-pool/DUAL-POOL-P0.5-B1-PROTOTYPE.md`
  - `scripts/verify/dual-pool-p05-b1-check.mjs`
  - `server/features/customer-resource-hub-b1/mock-vault.js`
  - `server/features/customer-resource-hub-b1/prototype.js`
- PR #1 仍为 Open、未合并；本次未修改 PR #1。

### 1.2 应用运行形态

基线文档 `DUAL-POOL-P0.5-A-ARCHITECTURE.md`（原 PR #1 文档提交）明确现有项目是 Vite + React + Express + Node.js，不是 Electron。当前正式启动路径也由代码核实：

- `server/index.js`：导入 `attachFrontend` / `listenOnPort`，挂载前端后执行启动恢复，再调用 `listenOnPort(PORT)`。
- `server/app.js`：创建 Express app、注册正式路由和 Vite/静态前端；当前未导入 B1 原型。
- `server/core/app-bootstrap.js`：`createAppBootstrap(app)` 提供 `listenOnPort`；绑定 `127.0.0.1`，端口占用时递增 fallback，并可自动打开浏览器。
- `server/core/runtime-config.js`：定义 `PORT` 和 `PORT_FALLBACK_LIMIT`。
- 当前仓库证据不支持“现有主程序是 Electron、可直接使用 Electron safeStorage”的假设。

Electron 如未来成为独立发行形态，必须另行评估 Electron main/preload/renderer 安全边界；不得把 Electron 的安全 API 当作当前普通浏览器 + Node 服务已经具备的能力。

## 2. Windows 平台评估

### 2.1 Windows Credential Manager

官方能力：
- `CredWrite` 将凭据写入当前 token 对应的用户凭据集。
- `CredRead` 从当前 token 的凭据集中读取；文档明确凭据集与当前 token 的 logon session 关联。
- 这提供 OS 管理的凭据存储和当前登录上下文边界。

不能推导：
- `CredRead` 成功不等于用户刚刚输入 PIN/密码或完成了本次主动授权。
- 不应假设每次读取都会弹出系统认证 UI。
- Credential Manager 不是 CRH session、不是一次性 challenge，也不会自动把授权结果绑定到某个业务任务。

架构建议：可用于保存 Vault 加密材料或凭据引用，但读取前必须经过独立用户认证步骤；不得仅以 `CredRead` 成功作为“本次已解锁”证据。

### 2.2 DPAPI：CurrentUser 与 LocalMachine

`CryptProtectData` 默认按当前用户保护数据，通常只有相同用户登录凭据可解密；`CRYPTPROTECT_LOCAL_MACHINE` 则把保护范围绑定到机器，Microsoft 文档明确该机器上的任意用户都可以解密。

| 范围 | 实际边界 | CRH 建议 |
|---|---|---|
| 默认 CurrentUser | 同一用户凭据/配置文件边界；不是每次用户在场验证 | 可作为静态保护层，不可单独作为 unlock proof |
| LocalMachine | 同一台机器上的其他用户也可能解密 | 禁止用于客户 Vault 的跨用户隔离 |
| UI prompt flags | 可影响 DPAPI 交互路径，但不能将普通静态解密自动等同为可靠用户授权 | 不作为统一认证协议 |

DPAPI 的职责是静态加密保护，不负责 CRH 会话生命周期，也不证明请求由可信网页或应用发起。

### 2.3 Windows Hello / WebAuthn

Microsoft 官方 Windows Hello 文档描述了设备上的公私钥对，私钥由 TPM 保护（无 TPM 时可能使用软件保护）；使用密钥时通过 PIN 或生物识别手势解锁，应用请求签名而不直接获得私钥。官方 WebAuthn Win32 API 可用于原生应用调用 Windows WebAuthn 平台能力。

推荐用法：
1. 原生 helper 为本机 JY-Canvas 安装实例注册专用 WebAuthn relying-party credential（或使用经审查的等价 Hello key registration）。
2. CRH 服务端生成随机 challenge，绑定 CRH boot ID、session ID、purpose、resourceRef、expiry。
3. helper 调用 WebAuthn API，要求 user verification（不能只要求 user presence）。
4. CRH 服务端验证签名、challenge、RP ID、credential ID、签名计数/状态（按 API 和 authenticator 能力），再将一次性结果消费到目标会话。
5. helper 同时从 Windows process token 读取 SID；CRH session 的 owner SID 必须与 helper 当前 SID 一致。不要仅信任网页提交的 username。

边界与 UNKNOWN：
- WebAuthn 的 cryptographic assertion 证明注册 credential 对 challenge 作出签名并满足所要求的 user-verification policy；它不是自动返回 Windows SID 的 API。SID 需由可信 helper 从当前 Windows token 独立取得并绑定。
- Windows Hello 本地账户、域/Entra、TPM 不可用、外部 FIDO2 key、远程桌面等配置差异必须在目标 Windows 版本实机验证。Microsoft 文档指出本地账户 Hello 的部分场景不具备与 MSA/Entra key-based 认证相同的非对称凭据保证，不能无条件假设所有本地账户环境都支持相同强度。
- 不得把 `UserConsentVerifier` 的布尔结果直接交给网页作为证明；若选用它，必须确认目标桌面应用框架、API 可用性和服务端挑战绑定方式。
- Windows Biometric Framework 的 `WinBioVerify` 可以验证样本是否对应指定身份，但官方文档指出它是生物识别 API，调用有焦点/会话行为要求；不能当作涵盖 PIN、密码、所有 Hello 手势的通用接口。

### 2.4 推荐 Windows 组合

- **凭据保护：** Credential Manager 或 DPAPI CurrentUser；禁止 LocalMachine。
- **每次解锁：** Windows Hello WebAuthn，要求 user verification；本地账户不满足条件时不自动降级。
- **可信入口：** 受签名的原生 Windows helper；由 JY-Canvas Node 服务启动并通过继承的私有 IPC 通道通信。
- **身份：** helper 读取当前 process token 的 SID / authentication LUID（如需要区分登录会话）；每个 SID 独立 Vault namespace 与 CRH session。
- **不支持情形：** Hello/WebAuthn 不可用、远程/无交互会话无法展示 UI、helper 未签名/版本不匹配时返回 `OS_AUTH_UNAVAILABLE`，Vault 保持锁定。

### 2.5 Node.js 桥接

Node.js `node:net` 官方 API 支持 Windows named pipe，但 Node 的通用 IPC 支持不等于已经验证 named pipe ACL、客户端 SID 或调用方进程身份。建议由 native helper 负责：
- 创建仅当前用户 SID 和当前 JY-Canvas 进程可访问的 named pipe，设置最小 DACL；
- 验证连接客户端 PID / token SID，拒绝其他 SID；
- 只接受结构化、限长、带版本号的请求；
- 使用继承的匿名 pipe/stdio IPC 或受 ACL 保护的 named pipe，不开放新的 HTTP 端点；
- 不向浏览器暴露 helper IPC 地址、句柄或认证材料。

Node 子进程 IPC 可用于进程间消息，但不能单独证明子进程的 OS 身份或请求的用户授权状态。

## 3. macOS 平台评估

### 3.1 Keychain Services

Keychain Services 负责秘密保存与访问控制。关键属性需分开理解：
- `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`：项目仅在设备解锁时可访问，并且不迁移到其他设备。
- `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly`：要求设备设置密码，并且只在解锁状态可访问；用户移除密码后相关项目可能失效/删除。
- `kSecAttrAccessControl`：可为 Keychain item 配置额外认证约束。
- `kSecAccessControlUserPresence`：要求用户在场，由系统选择适用认证方式。
- `biometryCurrentSet`：要求当前已登记生物识别集合；生物识别注册发生变化时，受保护项目会失效。
- `LAContext`：提供 Face ID / Touch ID / 设备密码等本机身份验证上下文。

Keychain item 在设备解锁时可访问，不等于每次访问都重新认证。需要明确用户授权时，应对专用密钥/凭据配置 `SecAccessControl`，由 Keychain/LocalAuthentication 在具体操作时触发 UI。

### 3.2 推荐 macOS 组合

1. 使用签名的原生 helper（优先 Swift/Objective-C 小型 helper），不直接让普通 Node.js 进程承担全部 Keychain 信任决策。
2. 为 JY-Canvas 安装实例生成专用非导出私钥；可用 Secure Enclave 时优先评估 Secure Enclave。
3. 私钥 Keychain item 使用 `WhenUnlockedThisDeviceOnly`，并配置 `userPresence`；如产品决定仅允许生物识别，可评估 `biometryCurrentSet`，但必须明确设备没有生物识别或用户更换生物识别集合时的恢复策略。
4. helper 对 CRH challenge 执行受 Keychain access control 保护的签名操作。服务端验证签名，而不是信任 LAContext 的布尔回调。
5. helper 从进程/系统上下文取得 UID 与登录会话信息；按 UID + login-session identity 隔离 Vault。仅 UID 不足以描述同一用户多个登录会话。
6. 用户取消、Keychain locked、身份验证失败、私钥失效、helper 不可信时均 fail closed。

### 3.3 Node.js 桥接与限制

Node.js 没有内置 Keychain Services / LAContext 原生 API。可行路径是签名的 macOS helper 通过 stdin/stdout 私有 IPC 或 Unix domain socket 与 Node 通信；不要直接把第三方 npm 模块 README 当作 Apple 安全保证。

macOS Keychain ACL 可能与应用代码签名身份、访问组和用户授权提示相关。正式方案必须验证：
- helper 的代码签名/Team ID/Designated Requirement；
- 应用更新或签名变化后 Keychain item 是否仍可访问；
- 普通浏览器启动的 Node 进程与打包应用启动的 helper 是否具有一致访问行为；
- 用户取消与系统授权提示失败如何返回；
- 快速用户切换、注销和睡眠/唤醒后的实际撤销时序。

Apple 官方资料确认 Keychain access control 与 LocalAuthentication 的能力，但没有替本项目证明 helper 签名、更新和 CRH 会话绑定已经正确实现；这些属于后续实机验证项。

## 4. Linux 平台评估

### 4.1 Secret Service API

freedesktop.org Secret Service API 定义了 service、collection、item、session、prompt 等对象：
- secret 通常保存在用户登录会话中的服务；
- collection/item 可以 locked 或 unlocked；
- 对 locked item/collection 的访问需要先 Unlock；
- `Prompt` 用于完成某些需要用户输入的操作；
- D-Bus session 连接断开时，与该连接绑定的 Secret Service session 可关闭。

Secret Service 规范当前发布版本标注为 Draft 0.2。它定义了跨桌面环境的接口契约，但不保证每个发行版都安装服务，也不保证所有实现的解锁交互、自动锁定、用户切换和 biometric 行为完全一致。

### 4.2 GNOME Keyring

GNOME Keyring 通过 Secret Service D-Bus API 向应用提供密钥库。官方 GNOME 资料描述 login keyring、session keyring、用户登录时解锁以及 inactivity lock 等机制。

重要限制：
- 登录时自动解锁意味着应用之后读取时可能不再弹出认证 UI。
- 访问一个已解锁 keyring 的应用通常不等于用户刚刚批准当前 CRH 操作。
- GNOME Keyring 的旧安全 FAQ 曾说明用户切换时不一定锁定 keyring；该资料属于历史项目文档，不能直接推断当前每个发行版版本的行为。现代发行版/桌面环境的实际行为标记为 UNKNOWN，必须实机验证。

### 4.3 KWallet

KDE 官方 API 文档提供 `KWallet::Wallet`，包括 `openWallet`、`readPassword`、`walletClosed` 等能力。官方 API 说明打开 wallet 时可能提示用户允许应用访问，也可能提示输入密码；用户可以拒绝或停用钱包系统。

限制：
- KWallet 的开关、钱包配置、自动解锁、桌面 session 和 KDE Frameworks 版本会影响行为。
- KWallet C++ API 不等于 Node.js 内置 API；需要原生桥接或经审查的 D-Bus 接口。
- wallet 已打开时再次访问是否显示授权提示，不能假设每次都会提示。

### 4.4 D-Bus 身份与 IPC

D-Bus 官方规范的 EXTERNAL 认证可在 Unix transport 上传递 Unix 用户身份（通常为数字 UID）；D-Bus session bus 应按 user/machine 隔离，不应通过非 loopback TCP 共享。Secret Service session 与发起方 D-Bus 连接绑定。

但 UID 只能证明连接所属 OS 用户身份，不证明当前操作由人主动批准。相同 UID 下的其他进程可能共享该用户的权限；D-Bus session bus 和已解锁 keyring 不构成同 UID 进程间的秘密隔离。

Node.js `node:net` 支持 Unix domain socket；但要可靠取得并验证对端 UID/PID、D-Bus peer credentials、活动桌面 session 和 seat/lock 状态，需使用原生层或经验证的 D-Bus/系统服务接口。不能只凭 socket 路径或环境变量中的 `DBUS_SESSION_BUS_ADDRESS` 认定调用者可信。

### 4.5 推荐 Linux 策略

- 第一阶段仅考虑 GNOME Keyring 与 KDE KWallet 的受支持组合，并明确列出经过实机验证的发行版/桌面环境版本。
- Vault 存储可使用 Secret Service API，但只有在确认专用 collection 的 locked/unlocked 语义、prompt、用户切换、注销和会话断开行为后才可启用。
- 如果 keyring 已在登录时自动解锁，不能把读取成功当作用户本次授权；需要额外、可信、可验证的交互认证。当前没有可跨 Linux 桌面统一保证的生物识别/用户在场 API，具体 polkit/桌面认证方案仍为 UNKNOWN。
- 不存在 Secret Service、无活动图形会话、远程 SSH/headless、D-Bus 身份/锁屏状态无法验证、服务只提供静默读取时，统一返回 `OS_AUTH_UNAVAILABLE` 并保持 Vault locked。
- 不得自动回退到明文 JSON、环境变量、普通文件、localStorage 或无认证 HTTP 接口。

## 5. 三种总体架构比较

| 方案 | 信任边界 | 优点 | 主要问题 | 结论 |
|---|---|---|---|---|
| 方案一：本机可信辅助进程 | 原生 helper、OS API、私有 IPC、CRH server | 可隔离 OS API；能持有平台私钥；可独立展示可信 UI；便于按平台实现 | 需签名/打包/更新；IPC 需严格 ACL；同用户恶意进程仍在威胁边界内 | **推荐作为主体架构** |
| 方案二：OS 原生用户授权 API 直接接入主程序 | 主 Node/Electron app 调用系统 API | 组件较少；Windows Hello、LAContext 可形成认证动作 | 普通 Node 无内置统一 API；主程序/浏览器边界复杂；布尔结果易被错误信任 | 作为 helper 内部平台适配能力，不建议直接暴露给网页 |
| 方案三：平台专用认证适配层 | 统一 CRH contract，平台 adapter 实现不同 OS 能力 | 可统一业务接口；支持分阶段平台能力矩阵 | Linux 能力不对等；统一接口容易掩盖弱认证 | **作为方案一内部的软件结构**，不可作为独立信任根 |

### 5.1 推荐组件边界

```text
Browser UI (untrusted request origin)
    │ HTTPS/HTTP loopback + strict Origin/CSRF + explicit user action
    ▼
CRH Node service (policy enforcement; never trusts UI boolean)
    │ creates one-time challenge; binds session/task/resource/purpose
    │ private inherited IPC / ACL-protected IPC
    ▼
Signed native OS helper (trusted local boundary)
    ├─ Windows adapter: WebAuthn / Hello + SID + Credential Manager/DPAPI
    ├─ macOS adapter: Keychain SecAccessControl + LAContext + UID/session
    └─ Linux adapter: Secret Service/KWallet + D-Bus peer/session checks
    │
    └─ returns signed assertion / protected result over private IPC
    ▼
CRH service verifies signature, OS identity binding, nonce, expiry, session
    │ atomically consumes authorization
    ▼
Vault broker reads credential by opaque credentialRef
    │ secret stays server-side; never returned to browser
    ▼
Customer resource operation (future phase only; not part of this task)
```

### 5.2 IPC 与进程真实性

推荐 helper 由当前 JY-Canvas 用户进程启动，不安装为跨用户 SYSTEM/root 服务。优先使用父进程创建的继承匿名 pipe/stdio IPC，避免向整台机器开放可猜测的 TCP 端口。若采用 named pipe / Unix domain socket：
- Windows：ACL 限定当前 SID；验证客户端 PID 与 token SID；拒绝远程 named pipe client；不能只验证 pipe 名称。
- macOS：socket 文件置于当前用户私有目录并限制权限；原生层验证 peer UID / audit token（具体 API 与打包模式待实机验证）。
- Linux：私有 runtime directory、严格 socket mode/ownership；通过 D-Bus EXTERNAL / SO_PEERCRED 等原生接口验证 UID/PID，并校验 session bus 所属登录会话。
- Node.js 通用 `net` / child_process API 只提供 IPC 传输能力，不自动完成 OS peer 身份验证。

进程创建时建立可信握手：父进程生成随机启动 secret，通过不可被其他进程继承的专用 IPC 传递；helper 回传协议版本、PID、OS identity 和临时公钥；父进程确认子进程 PID/启动实例后才登记公钥。启动 secret 仅用于进程握手，不作为后续 unlock proof。进程重启必须重新建立公钥信任，不沿用旧授权。

### 5.3 CRH 授权与会话绑定协议（推荐）

1. **创建待授权事务：** CRH server 生成 256-bit CSPRNG nonce，记录 `challengeId`、`serverBootId`、`sessionId`、`sessionGeneration`、`purpose`、`credentialRef`、`resourceRef`、`requestedScopes`、`createdAt`、`expiresAt`、`used=false`。
2. **发起可信 UI：** Node server 通过私有 IPC 请求 helper 显示系统认证；helper UI 明示“JY-Canvas 请求解锁客户资源凭据”、资源/账号标识、用途和本次有效期。UI 文本由 helper 固定模板生成，不能完全信任网页任意传入字符串。
3. **OS 认证：** adapter 执行平台验证。Windows WebAuthn userVerification；macOS 受 Keychain access control 保护的签名/解锁操作；Linux 仅在已批准且经实机验证的桌面认证配置下执行。
4. **生成 assertion：** helper 对规范化 payload 签名，至少包含 `protocolVersion`、`serverBootId`、`challengeId`、`nonce`、`sessionId`、`sessionGeneration`、`purpose`、`credentialRef`、`resourceRef`、`OS SID/UID`、`helperInstanceId`、`issuedAt`、`expiresAt`、`userVerification=true`。不得把原始凭据或生物特征数据放入 assertion。
5. **服务端验证：** CRH server 验证 helper 临时公钥/平台签名、nonce、challenge 未过期、boot ID 一致、session 仍活跃、OS identity 与会话 owner 一致、purpose/resource/scope 完全匹配、issuedAt 时钟偏差、helper 版本和认证等级允许。
6. **原子消费：** 在一个事务/临界区中把 challenge 标记 used 并创建授权 grant；并发提交第二次必须失败。授权 grant 与目标 session generation 绑定，不能移交给另一个 session。
7. **短期授权：** 建议初始策略为单次解锁事务最多 2–5 分钟，且仅对当前 CRH session 和指定 credential/resource scope 有效；高风险读取可要求每次重新认证。最终时长需由安全评审批准。
8. **秘密读取：** Vault broker 按 opaque `credentialRef` 读取；secret 不进入浏览器、URL、日志、错误响应或分析事件。内存缓冲区在操作后尽快清理（best effort，不能声称 JS string 可可靠擦除）。
9. **撤销：** lock、logout、session switch、server restart、helper crash、grant expiry、credential revoke、user cancel、OS auth failure 均撤销相关 grant 并清除会话状态。

### 5.4 防重放与跨会话

- challenge 每次随机生成，单次消费，短时失效。
- assertion 绑定服务端启动 ID、会话 ID、会话 generation、操作目的和 credential/resource。
- 同一 OS 用户的另一个 CRH session 也不得复用 assertion。
- server restart 后 boot ID 变化，所有未消费 challenge/grant 全部作废。
- helper restart 后 helper instance ID/临时密钥变化，旧签名不可通过。
- 不接受前端自报的 SID/UID、helper PID、认证时间、`success` 布尔值。
- 使用原子 compare-and-consume，防止并发重放。
- 不允许把用户身份认证结果长期缓存为全局“已解锁”状态。

## 6. 威胁模型与恶意网页防护

### 6.1 恶意本机网页

现有 B1 的精确 Host、Origin、Fetch Metadata、loopback socket 校验是必要防护，但不是充分身份认证：
- 外部网页可能尝试 CSRF、导航、DNS rebinding、诱导用户访问 loopback。
- Origin 校验可阻止常见跨源写请求，但不能证明请求来自可信应用，也不能阻止同源 XSS。
- 任何浏览器端的按钮、弹窗或 `success=true` 都不能成为 OS 身份证明。
- 原生 helper 不得提供“收到 HTTP 请求就静默解锁”的接口。

必须同时做到：
1. 所有解锁都由用户可见的原生 UI 触发；helper 显示固定应用身份和本次操作详情。
2. challenge 由 CRH server 生成且仅一次使用。
3. helper IPC 不暴露给浏览器；浏览器不能直接连接 helper。
4. CRH server 对每个敏感动作做 Origin/CSRF/Fetch Metadata/Host 校验，并对用户授权 grant 做 session/purpose/resource 绑定。
5. 对高风险操作，在 helper UI 中显示足以识别的资源/操作信息；不能让恶意页面通过任意文案欺骗用户。
6. 即使用户点击了网页上的“解锁”，仍需原生 OS 授权交互；不允许网页脚本绕过 OS UI。
7. 对同源 XSS：原生确认 UI 必须独立显示请求用途和资源标识；用户确认后只授予最小 scope、最短期限。完全攻陷同源前端仍可能诱导用户批准，因此不能宣称消除全部风险。

### 6.2 明确不在保护范围

- 拥有相同用户权限的恶意本机进程、管理员/root、内核级恶意软件。
- 已被注入/调试/替换的 JY-Canvas 主进程或可信 helper。
- 用户主动批准了被恶意网页伪装的系统授权请求。
- OS 或密钥库实现自身漏洞。
- 用户凭据已被窃取且攻击者已能控制该用户登录会话。

这些风险需要应用签名、更新链、最小权限、进程完整性、日志审计和安全响应策略；本次设计不能解决所有本机恶意软件问题。

## 7. 异常场景的强制行为

| 场景 | CRH 预期行为 | 凭据与授权状态 |
|---|---|---|
| 1. 用户取消解锁 | 返回 `USER_CANCELLED`，不创建 grant | challenge 作废；Vault 保持 locked；不缓存取消前授权 |
| 2. OS 用户认证失败 | 返回 `OS_AUTH_FAILED` | challenge 作废；不创建 session grant；按平台策略记录失败计数 |
| 3. 连续错误输入 | 交由 OS authenticator 限速/锁定；应用不自行绕过 OS 限制 | 失败达到系统限制时标记 unavailable/temporarily locked；不得降级到无认证 |
| 4. 系统锁屏 | 撤销活动 grant；暂停敏感操作；解锁后重新认证 | Vault 保持 locked；旧 session 可保留非敏感状态，但不能保留有效 unlock grant |
| 5. 用户注销 | 终止该登录用户 helper；清空内存会话与 grant | 不持久化可复用授权；下次登录重新认证 |
| 6. Windows 用户切换 | 当前 SID/logon session 与活动桌面身份不匹配时撤销；不让另一个 SID 使用原会话 | 按 SID/logon session 隔离；旧 SID grant 失效 |
| 7. macOS 用户切换 | 重新核验 UID、audit/login session；失去活动用户会话则撤销 | Keychain 锁定状态由 OS 决定；CRH 不得假设切换时一定锁定 |
| 8. Linux 桌面会话切换 | 若无法可靠检测活动 session/seat，则撤销并关闭解锁能力 | Secret Service session 断开时关闭；不把 UID 相同当作同一交互 session |
| 9. CRH 服务重启 | 新 serverBootId；所有会话、challenge、grant 作废 | 内存 session 清空；Vault 重新锁定 |
| 10. helper 崩溃 | IPC disconnect 即刻撤销 helper 相关 grant；敏感操作中止 | 不使用缓存成功结果；重新启动 helper 后重新握手与认证 |
| 11. assertion 重放 | 返回 `AUTH_REPLAYED` | nonce 原子标记 used；不延长 TTL、不创建 grant |
| 12. assertion 用于另一 CRH session | 返回 `SESSION_BINDING_MISMATCH` | 原 grant 仅属于原 session generation；拒绝跨 session |
| 13. 恶意网页触发解锁 | 不静默解锁；必须出现可信 helper/OS UI，且固定显示操作内容 | 没有真实用户确认就不签 assertion；Origin/CSRF 失败直接拒绝 |
| 14. 多 OS 用户同时使用 | 每用户独立 server/helper/IPC/Vault namespace；跨 SID/UID 请求拒绝 | 不共享 LocalMachine Vault；不得共享会话 Cookie 或授权缓存 |
| 15. 无桌面/远程终端 | 默认 `OS_AUTH_UNAVAILABLE` | Vault 保持 locked；禁止无提示读取或环境变量回退 |
| 16. OS 凭据库不可用 | 返回 `VAULT_UNAVAILABLE` | 不读明文文件、不创建临时弱 Vault；原有非 CRH 业务不受影响 |
| 17. 生物识别硬件不存在 | 若平台有受支持的强 passcode/PIN fallback，可按批准策略使用；否则 unavailable | 不把硬件不存在转化为跳过认证；不自动降低认证等级 |

## 8. 现有 B1 原型差距分析（基于实际代码）

### 8.1 已有能力

| 文件 | 模块/函数 | 已有能力 |
|---|---|---|
| `server/features/customer-resource-hub-b1/prototype.js` | `createB1Prototype()` | 创建独立 HTTP server、随机 bootstrap secret、内存 challenge/session Map |
| 同上 | `validateBoundary()` | 精确 Host/Origin、loopback socket local/remote address、Fetch Metadata 检查 |
| 同上 | `/__b1__/challenge` | 生成短时随机 challenge |
| 同上 | `/__b1__/unlock` | 校验一次性 challenge、CSRF header 与 bootstrap proof |
| 同上 | Vault 路由 | 检查会话 Cookie、短时过期、CSRF nonce 消费轮换 |
| 同上 | `listenWithFallback()` | 仅绑定 IPv4 loopback，端口占用递增 fallback |
| `server/features/customer-resource-hub-b1/mock-vault.js` | `createMockVault()` | 进程内 Map、只接受虚构 fixture、初始化/读写/删除故障模拟 |
| `docs/dual-pool/DUAL-POOL-P0.5-B1-PROTOTYPE.md` | 原型说明 | 明确无 OS Vault、无真实用户解锁 UI、未接正式服务 |

### 8.2 只是测试模拟的能力

- `bootstrapSecret`：由创建原型的 Node 进程生成并直接返回给测试 harness；不是 OS 认证结果。
- 独立本机用户会话：实际为 prototype 内 `sessions = new Map()` 的隔离模型；没有读取 Windows SID、macOS UID/session、Linux UID/D-Bus identity。
- 解锁：证明是随机 secret 比对，不是 Windows Hello、Keychain/LAContext 或 Secret Service prompt。
- session TTL：仅按 `now()` 判断过期；没有系统锁屏、用户切换、注销、睡眠/唤醒事件订阅。
- 动态端口：`listenWithFallback()` 是 B1 原型 helper；正式启动端口 fallback 位于 `server/core/app-bootstrap.js` 的 `createAppBootstrap().listenOnPort()`，二者不是同一个运行路径。

### 8.3 尚不存在的能力

- 原生 OS helper 及其签名/打包/更新信任。
- OS 用户 SID/UID、logon session / audit session 的可靠获取和绑定。
- OS 原生认证 UI、明确用户授权、失败/取消语义。
- OS Vault 实现及 credentialRef 生命周期。
- helper 私有 IPC、peer identity、进程完整性验证。
- serverBootId、helperInstanceId、签名 assertion、跨会话重放保护。
- 锁屏、注销、切换用户、睡眠/唤醒撤销机制。
- Linux 支持矩阵与无桌面 fail-closed 策略。
- 真实 OS 集成和真机证据。

### 8.4 未来可能复用与必须重做

**可在隔离原型中复用的设计概念（需后续审查，不代表直接复用即安全）：**
- challenge 的随机生成、TTL 和一次性消费思路；
- session Map 与短时过期的测试模型；
- Host/Origin/Fetch Metadata/loopback 边界检查；
- 通用错误码、日志不含秘密、Vault fail closed；
- `MockVault` 作为未来 adapter contract 的测试 double。

**必须重新设计/替换：**
- `bootstrapSecret` 证明机制；
- 仅凭 Cookie + CSRF nonce 表达 unlock 的状态模型；
- 没有 OS identity 的“独立用户”语义；
- 无撤销事件的 session TTL 模型；
- 没有 IPC/进程真实性验证的信任边界；
- 生产 Vault interface 与 secret material 生命周期。

### 8.5 正式启动边界

- `server/app.js` 没有导入 B1 prototype，也没有注册 B1 route。
- `server/index.js` 只启动正式 Express app 的前端挂载与监听流程。
- `server/core/app-bootstrap.js` 的正式 listener 绑定 `127.0.0.1` 并处理端口 fallback。
- B1 当前独立原型不进入正式启动流程；本报告不建议改变此状态。

## 9. 推荐的统一 CRH 授权接口

统一接口只统一协议语义，不掩盖平台能力差异。建议 contract：

```text
PlatformAuthAdapter
  capabilities() -> {
    platform,
    credentialStoreAvailable,
    userVerificationAvailable,
    userPresenceLevel,
    interactiveSessionAvailable,
    lockStateObservable,
    logoutRevocationAvailable,
    assuranceLevel,
    supported
  }

  enrollInstallIdentity() -> {
    helperKeyId,
    publicKey,
    osUserId,
    osSessionId,
    assuranceLevel
  }

  authorize(request) -> {
    assertion,
    assuranceLevel,
    osUserId,
    osSessionId,
    issuedAt,
    expiresAt
  }

  readCredential(credentialRef, grant) -> secretHandle / protectedBuffer
  revoke(sessionId, reason) -> revoked
  lock(reason) -> locked
  shutdown() -> closed
```

接口要求：
- `authorize()` 只返回服务端可验证 assertion，不返回裸 `success`。
- `assuranceLevel` 至少区分 `strong_user_verification`、`interactive_keyring_unlock_only`、`storage_only`、`unsupported`；只有项目安全策略批准的等级可用于 CRH 解锁。
- `credentialStoreAvailable` 与 `userVerificationAvailable` 必须分开。
- `lockStateObservable` 与 `logoutRevocationAvailable` 必须显式报告；未知时不得默认为 true。
- 不支持平台返回明确的 `OS_AUTH_UNAVAILABLE`，不进行静默降级。
- Vault secret 只能通过服务端 broker 的受保护调用链使用，不能出现在 API response。

## 10. 后续 B1 补充实现的范围建议

### 10.1 B1 补充实现最小范围（必须另行授权）

1. 固定威胁模型、支持平台版本和认证等级。
2. 定义并审查统一授权协议、challenge/assertion schema、签名验证和会话绑定。
3. Windows 原生 helper：当前用户 SID 绑定、WebAuthn/Hello user verification、私有 IPC、Credential Manager/DPAPI CurrentUser adapter。
4. macOS 原生 helper：Keychain access control + LAContext/受保护签名、代码签名、UID/session 绑定、私有 IPC。
5. Linux 先只实现能力探测与 fail-closed；若要开放 GNOME/KDE，必须先指定发行版和桌面版本并通过真实交互测试。
6. 将 OS auth adapter 与现有 B1 Mock Vault contract 隔离；不接真实供应商，不创建正式管理 API。
7. 完成 Mock、OS integration、真机测试；报告每个平台 PASS/PARTIAL/BLOCKED。
8. 维持 B1 独立隔离，不接入 `server/app.js` / `server/index.js` 正式启动链路，除非后续负责人单独批准。

### 10.2 后续增强项（不属于最小 B1）

- TPM/Secure Enclave attestation 与设备合规策略；
- 多个 OS 登录 session 的并行账户管理；
- helper 更新签名轮换与密钥迁移；
- Linux polkit / 桌面环境特定认证 adapter；
- 更精细的 secret memory handling、进程 sandbox 与防调试；
- 多设备同步、备份恢复、账户恢复机制。

### 10.3 当前阶段明确不做

- 真实供应商、真实 API Key、OAuth、Cookie。
- B3 CRH 管理 API。
- 正式 UI 或客户资源管理界面。
- 现有画板收费、模型调用、图片、视频、详情页、换装、Agent 链路接入。
- 修改用户设置存储或现有用户数据。
- 任何跨 owner 的资源、凭据、额度、任务复用。

## 11. 自动化验证矩阵

图例：M=Mock 单元测试；I=OS 集成测试；H=必须真实 OS/设备/桌面实机验证。M 不能证明 OS 身份认证安全。

| # | 测试项 | 测试前提与操作 | 预期结果 | 自动化等级 |
|---:|---|---|---|---|
| 1 | 合法 OS 用户授权 | 已注册当前 OS 用户 key；创建新 challenge；完成系统认证 | assertion 签名有效、SID/UID 匹配、grant 仅绑定指定 session/resource | M + I + H |
| 2 | 非当前 OS 用户访问 | 另一 SID/UID 连接 helper IPC 或请求 Vault | peer identity mismatch，拒绝；不创建 grant | M + I + H |
| 3 | 用户取消 | 在 OS 原生 UI 点击取消 | USER_CANCELLED；challenge 作废；Vault locked | M + I + H |
| 4 | 授权失败 | 错误 PIN/生物识别不匹配/Keychain 拒绝 | OS_AUTH_FAILED；无 grant；无弱降级 | M + I + H |
| 5 | 授权过期 | 生成 assertion 后等待超过 TTL 再提交 | AUTH_EXPIRED；challenge 作废 | M + I |
| 6 | CRH 会话重放 | 同一 assertion 重复提交 | 第一次成功；第二次 AUTH_REPLAYED | M + I |
| 7 | 跨会话使用授权结果 | session A 授权后把 assertion 用于 session B | SESSION_BINDING_MISMATCH | M + I |
| 8 | 锁屏后访问 | 授权后锁定 OS，再请求 Vault | grant 撤销/拒绝；解锁后要求重新授权 | M + H |
| 9 | 注销后访问 | 授权后注销 OS 用户并重连 | helper/session 不可用；旧 grant 失效 | M + H |
| 10 | 多用户并发 | 用户 A/B 同机并行启动 CRH | 两套 Vault namespace/session/IPC 隔离，互不可访问 | M + I + H |
| 11 | helper 崩溃 | 授权后 kill helper / 断开 IPC | 所有关联 grant 立即撤销；不复用旧签名 | M + I |
| 12 | Vault 不可用 | OS keyring/credential store 返回 locked/unavailable | VAULT_UNAVAILABLE；无明文回退 | M + I + H |
| 13 | OS 原生认证能力不可用 | 禁用 Hello/无生物识别/Keychain 不可访问/无 Secret Service | OS_AUTH_UNAVAILABLE；保持 locked | M + I + H |
| 14 | 恶意网页触发授权 | 跨源页面发起 form/fetch/navigation；尝试 DNS rebinding | HTTP 边界拒绝；即使触发 helper，也必须由可信 UI 明确显示操作并由用户授权 | M + I + H |
| 15 | 无桌面环境 | SSH/headless/no session bus 启动 | 不弹不存在的 UI、不静默读取，返回 unsupported | M + I + H |
| 16 | assertion 字段篡改 | 修改 sessionId/resourceRef/purpose/expiry 后提交 | 签名验证失败或字段绑定失败 | M + I |
| 17 | helper 冒充/错误版本 | 未签名 helper、旧版本 helper、错误公钥握手 | HELPER_UNTRUSTED；不创建授权 | M + I + H |
| 18 | 服务重启 | 创建 challenge/grant 后重启 CRH | boot ID 变化；旧 challenge/grant 全失效 | M + I |
| 19 | Windows 用户切换 | A 授权后切换到 B，再访问原 session | SID/logon session 不匹配，拒绝 | M + H |
| 20 | macOS 快速用户切换 | A 授权后切换到 B，检查 helper 与 Keychain 访问 | A 的授权不可被 B 使用；切换/恢复后重新验证 | M + H |
| 21 | Linux 桌面会话切换 | GNOME/KDE 不同用户或同用户不同 session 切换 | 以 session identity 而非 UID 单独判定；无法确认即拒绝 | M + H |
| 22 | 生物识别硬件不存在 | 无传感器或未注册 biometrics | 只允许批准的 passcode fallback，否则 unavailable | M + H |
| 23 | 连续错误与限速 | 重复失败达到 OS 限制 | 服从 OS lockout；应用不绕过、不重试风暴 | M + H |
| 24 | KWallet/Secret Service 已自动解锁 | 用户登录后 keyring 已 unlocked，直接读取 | 不能误判为本次用户授权；需要额外强认证，否则不发 grant | M + I + H |

### 11.1 测试分层要求

**Mock 单元测试**
- 测试 schema、签名验签、nonce 一次性消费、TTL、会话绑定、跨用户拒绝、异常状态机、错误码、无明文回退。
- 使用虚构 SID/UID、虚构 assertion key、Mock OS adapter。
- 只能证明业务协议实现，不证明 OS API 行为、真实系统 UI 或 peer credentials。

**OS 集成测试**
- Windows：原生 helper + WebAuthn/Hello API、Credential Manager/DPAPI CurrentUser、named pipe ACL / SID 校验。
- macOS：签名 helper + Keychain access control / LAContext / Secure Enclave（若选用）+ UID/session。
- Linux：D-Bus session bus、Secret Service、GNOME Keyring、KWallet、peer UID/PID 和 prompt 状态。
- 在 CI 运行时必须确认真实 runner 是否具备可交互桌面、硬件认证器和用户会话；普通 headless runner 不能假装完成 UI 认证。

**真实 OS 真机测试**
- 每个平台至少一台实际设备；覆盖锁屏/解锁、注销、切换用户、取消认证、认证失败、无生物识别、服务崩溃、应用重启。
- Windows 至少覆盖支持 Windows Hello 的账户类型与无 TPM/无生物识别降级策略。
- macOS 至少覆盖 Touch ID 设备与无 Touch ID/密码 fallback；验证 helper 签名更新。
- Linux 至少覆盖明确列入支持矩阵的 GNOME 与 KDE 环境；未验证发行版标记 unsupported。
- 真机证据应记录 OS build、桌面环境版本、helper 签名版本、认证器类型、步骤、结果和脱敏日志。

## 12. 官方资料与证据分类

以下均优先采用 OS / 平台官方资料；链接访问核验日期为 2026-12-07。

### Windows / Microsoft

1. [CryptProtectData (DPAPI)](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) — CurrentUser 默认边界与 `CRYPTPROTECT_LOCAL_MACHINE` 的机器级差异。
2. [CredReadW](https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credreadw) — 凭据读取关联当前 token 的 credential set。
3. [CredWriteW](https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credwritew) — 凭据写入关联当前 token 的 credential set。
4. [Windows Hello for Windows apps](https://learn.microsoft.com/en-us/windows/apps/develop/security/windows-hello) — Hello key pair、TPM/software protection、user gesture 和 challenge-response。
5. [Windows WebAuthn API](https://learn.microsoft.com/en-us/windows/win32/webauthn/-webauthn-portal) — Win32 WebAuthn API 与平台 authenticator。
6. [WebAuthn APIs for passwordless authentication on Windows](https://learn.microsoft.com/en-us/windows/security/identity-protection/hello-for-business/webauthn-apis) — Windows 10/11 WebAuthn 支持。
7. [WinBioVerify](https://learn.microsoft.com/en-us/windows/win32/api/winbio/nf-winbio-winbioverify) — 生物识别样本匹配指定身份的 API 及焦点要求。

**已验证官方能力：** DPAPI 的用户/机器保护范围；Credential Manager 的当前 token 凭据集；Windows Hello/WebAuthn challenge-response 与私钥不出 API 的基本模式。  
**架构推导：** Hello/WebAuthn 用于用户验证，Credential Manager/DPAPI 只负责静态秘密保护；helper 另行读取 SID 并把签名断言绑定 CRH session。  
**UNKNOWN：** 本项目所需 Windows 版本、账户类型、远程桌面与本地账户组合下的统一可用性；helper 签名、WebAuthn 注册与恢复策略，必须真机验证。

### macOS / Apple

1. [Keychain Services](https://developer.apple.com/documentation/security/keychain_services) — Keychain API 总览。
2. [Restricting Keychain item accessibility](https://developer.apple.com/documentation/security/restricting-keychain-item-accessibility) — 设备解锁状态与 user presence 访问控制。
3. [SecAccessControlCreateFlags](https://developer.apple.com/documentation/security/secaccesscontrolcreateflags) — userPresence、biometryAny、biometryCurrentSet 等访问控制标志。
4. [LAContext](https://developer.apple.com/documentation/localauthentication/lacontext) — 本机身份验证上下文与系统 UI。
5. [Accessing Keychain items with Face ID or Touch ID](https://developer.apple.com/documentation/localauthentication/accessing-keychain-items-with-face-id-or-touch-id) — Keychain 与 LocalAuthentication 的组合。
6. [kSecUseAuthenticationContext](https://developer.apple.com/documentation/security/ksecuseauthenticationcontext) — Keychain 查询使用 LAContext 的规则。
7. [Protecting keys with the Secure Enclave](https://developer.apple.com/documentation/security/protecting-keys-with-the-secure-enclave) — Secure Enclave 私钥访问控制与签名。

**已验证官方能力：** Keychain 可按锁屏状态和 user presence 控制访问；LAContext 支持生物识别或设备密码策略；Secure Enclave 可保护私钥操作。  
**架构推导：** 让 helper 在 Keychain access control 保护下对服务端 challenge 签名，服务端验证签名而不是接收布尔值。  
**UNKNOWN：** 项目 helper 签名身份、Keychain ACL 与打包更新、快速用户切换/注销的具体行为需在目标 macOS 版本实机验证。

### Linux / freedesktop.org、GNOME、KDE

1. [Secret Service API specification](https://specifications.freedesktop.org/secret-service/latest/) — Secret Service 对象模型；当前规范标注 Draft 0.2。
2. [Secret Service sessions](https://specifications.freedesktop.org/secret-service/latest/sessions.html) — session 与 D-Bus connection 生命周期绑定。
3. [Secret Service locking and unlocking / prompts](https://specifications.freedesktop.org/secret-service/latest/) — locked collection/item 与 Prompt。
4. [D-Bus Specification: Authentication Protocol](https://dbus.freedesktop.org/doc/dbus-specification.html) — Unix EXTERNAL 身份认证与 UID。
5. [GNOME Keyring introduction](https://wiki.gnome.org/Projects/GnomeKeyring) — GNOME Keyring 与用户登录集成。
6. [GNOME Keyring security FAQ](https://wiki.gnome.org/Projects/GnomeKeyring/SecurityFAQ) — 历史文档中的用户切换/同用户应用访问限制，需谨慎对待版本时效。
7. [KWallet::Wallet API](https://api.kde.org/kwallet-wallet.html) — KDE wallet open/read/write/close API 与打开时的用户提示行为。

**已验证官方能力：** Secret Service 的对象、锁定、prompt 和 D-Bus session 模型；D-Bus EXTERNAL 可以传递 Unix UID；KWallet 提供钱包打开和读写接口。  
**架构推导：** Linux adapter 必须检查具体 Secret Service 实现、D-Bus session 与桌面环境；UID 不能代替本次用户在场验证。  
**UNKNOWN：** 不同发行版的默认安装、自动解锁、锁屏/切换用户、polkit 与生物识别整合行为；未完成目标发行版实机矩阵前，不得声称 Linux 全面支持。

### Node.js

1. [Node.js net API](https://nodejs.org/api/net.html) — Unix domain socket 与 Windows named pipe 传输支持。
2. [Node.js child_process API](https://nodejs.org/api/child_process.html) — 子进程 stdio / IPC 通道。

**已验证官方能力：** Node.js 提供跨平台 IPC 传输基础。  
**架构推导：** 使用 private IPC 与 helper 通信。  
**UNKNOWN：** Node.js 通用 IPC 不提供统一的 peer SID/UID/audit-token 验证；必须由 native helper 或经过验证的原生模块补足，不能把 Node IPC 本身描述为安全认证机制。

## 13. 最终结论与阶段准入

### 13.1 当前方案是否足以进入 B1 补充实现？

**结论：暂不建议直接进入跨平台 B1 补充实现，状态 PARTIAL / BLOCKED。**

已经足以确定：
- 采用 helper + platform adapter + CRH server challenge/assertion 验证的总体方向；
- Windows 优先评估 WebAuthn/Hello + SID + Credential Manager/DPAPI CurrentUser；
- macOS 优先评估 Keychain access control + LAContext + 受保护签名；
- Linux 必须以具体桌面环境为单位，先验证用户授权语义，无法证明时关闭。

进入 B1 补充实现前必须先满足：
1. 负责人批准威胁模型和“同 OS 用户恶意进程不在保护范围”的边界。
2. 选定 B1 首批支持平台与最低 OS 版本；建议 Windows/macOS 先行，Linux 保持 disabled，直到桌面矩阵通过。
3. 安全评审确认 challenge/assertion 字段、签名算法/密钥生命周期、session generation、一次性消费和撤销协议。
4. 确定 helper 签名、打包、更新、进程启动和 IPC peer identity 验证设计。
5. 明确各平台的认证等级和无硬件/无桌面时的 fail-closed 策略。
6. 先以虚构 fixture 和隔离测试验证协议，不接真实凭据或供应商。
7. 完成 OS 集成测试与真机测试；不能以 Mock 测试替代。
8. 负责人另行授权代码实施；本报告本身不包含实施授权。

### 13.2 当前保持不变的状态

- PR #2 保持 Open、未合并。
- main 不修改。
- B1 现有原型不修改、不接入正式启动流程。
- 不接真实供应商、真实 API Key、OAuth、Cookie。
- 不实现 B3 CRH 管理 API。
- 不启动 B2/B3。
- 不修改正式业务链路、设置存储或用户数据。

**最终状态：PARTIAL。报告完成后停止，等待项目负责人审核。**
