# JY-CANVAS · B1-W0-WINDOWS-HELLO-WEBAUTHN-POC

> **结论：PARTIAL / BLOCKED（仅完成云端静态技术核查；没有 Windows 11 真机 PoC 证据）**  
> 核查日期：2026-12-08  
> 仓库：sdssdfegg/JY-Canvas  
> main 基线：`b369ae81337034e08a0615dec20d5678f8032489`  
> 目标分支：`spike/dual-pool-b1-w0-webauthn-poc`  
> 本文是独立 PoC 的阶段性报告，不代表正式产品设计冻结或实施准入。

## 0. 执行摘要与证据等级

本次执行环境能够访问 GitHub 远端仓库及公开技术文档，但没有可交互的 Windows 11 桌面、Windows Hello 用户会话或本机 WebAuthn API。因此：

- 已核对指定 main 基线，并创建独立分支。
- 已对 Microsoft WebAuthn Win32 API、W3C WebAuthn RP ID / Origin 规则及关键数据结构进行静态核查。
- 已识别 native API 与浏览器 WebAuthn 客户端在 Origin 信任模型上的关键差异。
- **没有编译或运行 Windows 原生测试程序；没有注册测试 credential；没有触发 Hello PIN / 指纹 / 人脸；没有取得 assertion；没有独立验签。**
- 本次不以模拟数据、手工构造 JSON 或文档推演冒充操作系统实测。
- 因无法产生真实测试数据，本分支只交付本报告，不提交未经 Windows SDK 编译和真机验证的原生可执行代码。

证据标签：

| 标签 | 含义 |
|---|---|
| DOCUMENTED | 官方规范/API 文档明确记载 |
| STATIC-REVIEW | 对接口、结构、协议和信任边界的静态分析 |
| UNKNOWN | 必须在真实 Windows 环境执行，当前无证据 |
| BLOCKED | 当前环境/证据不足，不能作出安全准入判断 |
| NOT-RUN | 本次没有执行该测试 |

## 1. Git 与范围核验

- main 与指定基线比较：`identical`，ahead 0 / behind 0。
- 独立分支：`spike/dual-pool-b1-w0-webauthn-poc`，从指定 main Commit 创建。
- 不修改 main，不修改 PR #2 / #3 / #4 分支。
- 本报告仅位于 `docs/dual-pool/w0-poc/`。
- 未修改任何正式业务源码、B1 原型、依赖、package.json、构建脚本或启动流程。
- 未连接真实供应商、Vault、客户凭据或现有凭据库。

## 2. 环境与版本

| 项目 | 本次结果 |
|---|---|
| 执行环境 | GitHub 远端仓库/API 操作环境 |
| Windows edition / version / build | UNKNOWN：没有 Windows 主机 |
| Windows 补丁日期 | UNKNOWN |
| WebAuthn API version | UNKNOWN：未在 Windows 调用 WebAuthNGetApiVersionNumber |
| Windows Hello PIN / 生物识别配置 | UNKNOWN：没有交互用户会话 |
| TPM 状态 | UNKNOWN：未查询 |
| Platform authenticator 可用性 | UNKNOWN：未调用 Windows API |
| SDK / 编译器 / 测试程序版本 | NOT-RUN：没有 Windows 编译 |
| 真实设备测试 | NOT-RUN |
| 云端静态验证 | 已进行，范围仅限文档与接口语义核查 |

**禁止推断**：不能因为仓库文档列出 Windows 10/11 支持范围，就把当前执行环境标记为 Windows 11；也不能从 WebAuthn API 文档推断目标设备已启用 Hello 或存在 TPM。

## 3. 官方 API 与规范依据

1. Microsoft WebAuthn API Portal  
   https://learn.microsoft.com/en-us/windows/win32/webauthn/-webauthn-portal  
   文档列出 Windows 10 version 1903 及以后、Windows 11 的运行要求，并说明 Win32 API 可与 Windows Hello platform authenticator 和外部 FIDO2 authenticator 交互。
2. Microsoft WebAuthNAuthenticatorGetAssertion  
   https://learn.microsoft.com/en-us/windows/win32/api/webauthn/nf-webauthn-webauthnauthenticatorgetassertion  
   API 参数包含调用窗口、RP ID、调用者提供的 client data、assertion options 和输出 assertion。
3. Microsoft assertion options  
   https://learn.microsoft.com/en-us/windows/win32/api/webauthn/ns-webauthn-webauthn_authenticator_get_assertion_options  
   结构包含 `dwAuthenticatorAttachment`、`dwUserVerificationRequirement` 等字段。
4. Microsoft WebAuthn constants  
   https://learn.microsoft.com/en-us/windows/win32/webauthn/webauthn-constants
5. Microsoft WebAuthNGetApiVersionNumber  
   https://learn.microsoft.com/en-us/windows/win32/api/webauthn/nf-webauthn-webauthngetapiversionnumber
6. W3C Web Authentication Level 3  
   https://www.w3.org/TR/webauthn-3/  
   RP ID 是基于 host 的标识，不含 scheme 和 port；Origin 包含 scheme、host、port。标准 Web 客户端允许 HTTP 的特殊情况是 host 为 localhost；Origin 的端口不受 RP ID 匹配规则限制。

## 4. API 语义与 PLATFORM / UV 边界

### 4.1 PLATFORM 请求

Windows Win32 assertion 调用使用 `WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS.dwAuthenticatorAttachment` 请求 PLATFORM，并使用 `dwUserVerificationRequirement` 请求 REQUIRED。

这两个字段表达的是**调用者请求约束**。它们不是服务端收到的、由认证器签名的独立设备型号证明。

需要在真机验证：
- 当前 Windows WebAuthn API 版本是否接受该结构版本和选项组合。
- 设置 PLATFORM 后实际可选认证器及返回行为。
- Windows Hello 不可用、用户取消、UV 失败时的 HRESULT / DOM error。
- Windows Hello PIN 与生物识别在各设备上的实际 UI 与结果。

以上均为 UNKNOWN。

### 4.2 UV / UP flags

Assertion 返回的 authenticatorData 包含 flags byte。标准定义中：
- UP：User Present，表示用户在场。
- UV：User Verified，表示认证器完成了用户验证。

服务端必须独立解析 authenticatorData，并要求 UP=1、UV=1；不能因为请求设置了 REQUIRED 就跳过结果检查。

静态验证边界：
- authenticatorData 的 flags 位于其规范定义的固定位置；解析器必须做长度和结构边界检查。
- RP ID hash 应与服务端预期 RP ID 的 SHA-256 比较。
- flags 必须纳入签名覆盖的 authenticatorData 原始字节，不能由 Helper 在另一个 JSON 字段中自报。
- 本次没有 assertion 原始字节，故没有实际 flags 可报告。

### 4.3 PLATFORM 是否有服务端可独立验真的证明

**结论：单靠普通 assertion，不能把“请求了 PLATFORM”提升为服务端独立证明“这一定是 Windows Hello platform authenticator”。**

可由服务端密码学验证的事实（在可信注册公钥和正确 WebAuthn 验证流程前提下）：
- 注册 credential 对应的公钥能验证本次 assertion signature。
- 签名覆盖的 authenticatorData / clientDataHash 与服务端挑战相符。
- RP ID hash、UP/UV flags 和挑战内容与预期一致。
- credential ID 对应服务端已登记的公钥记录。

不能仅由普通 assertion 独立证明：
- 设备一定是 Windows Hello，而不是其他符合请求约束的 authenticator。
- 设备硬件型号、TPM 型号、Windows SID、登录 LUID。
- 用户使用的是 PIN、指纹还是人脸。
- Helper 是官方签名版本或运行在未被注入的进程中。
- 本次请求确实来自预期 JY-Canvas 安装实例。

注册时的 attestation、可信设备登记、认证器元数据与额外设备策略可能提供额外信号，但必须评估 attestation 格式、隐私、可验证性、平台供应链和 Windows Hello 实际返回行为；不能假定 Windows Hello 一定提供可用于本产品策略的唯一、稳定硬件证明。

**保守服务端措辞建议**：在没有有效 attestation 或额外可信设备证明时，只记录“已登记 WebAuthn credential 的 assertion 验证成功，UP/UV flags 满足策略”；不要记录“已证明 Windows Hello 设备”或“已证明 TPM 设备”。

Helper 报告的 `attachment=platform`、`authenticator=Windows Hello`、`hello=true` 等 JSON 字段均不是密码学证明。

## 5. clientDataJSON / Origin 信任模型

这是本次静态审查发现的核心风险。

Microsoft Win32 API 的 `WebAuthNAuthenticatorGetAssertion` 接收调用者传入的 `WEBAUTHN_CLIENT_DATA`。因此原生调用程序参与构造 client data；不能未经验证就把该 Origin 当成浏览器根据真实文档上下文自动生成并受浏览器安全模型约束的 Origin。

服务端对签名后的 clientDataJSON 做哈希和签名验证，可以证明认证器签署了这些 client data 字节；但**不能单凭签名证明其中的 Origin 是 Windows、浏览器或可信 Helper 自动认证出来的**。如果恶意或被替换的原生调用者可以自行构造 client data，它也可能构造一个字符串正确但来源不可信的 Origin。

所以必须区分：
1. `clientDataJSON.origin` 的值是否等于服务端期望字符串。
2. 产生该 clientDataJSON 的客户端是否可信。
3. Helper 二进制、安装路径、签名、父子进程关系及 IPC 是否受到可信执行边界保护。

本次只完成静态识别，未证明第三项，也未验证 Windows API 是否对指定 native origin 施加额外约束。不得把浏览器 WebAuthn 的 Origin 验证规则自动套用到原生 Win32 API。

## 6. RP ID / Origin 与动态 loopback 实验矩阵

### 6.1 标准规则（DOCUMENTED）

- RP ID 是 host/domain 标识，不含 scheme、port。
- Origin 包含 scheme、host、port。
- 标准 WebAuthn Web 客户端的 RP ID 必须等于 Origin 的有效域，或符合规范的可注册域后缀规则。
- 标准 Web 客户端允许 HTTP 的特例是 `http://localhost`；不能把 `http://127.0.0.1` 当作同一例外。
- 不同端口会形成不同 Origin；但端口不进入 RP ID hash 的 RP ID 字符串。
- 不同 Origin 即使共享同一 RP ID，也不能仅因 RP ID 相同就视为同源。

### 6.2 指定实验结果

| 场景 | 标准/静态判断 | Windows Win32 真机结果 |
|---|---|---|
| A. 固定 loopback Host、固定 RP ID | 可设计固定策略；native client 的 Origin 来源仍须建立可信规则 | UNKNOWN / NOT-RUN |
| B. 同一 Host、不同动态端口 | Origin 不同，RP ID 字符串可保持不变；端口不进入 rpIdHash | UNKNOWN / NOT-RUN |
| C1. `localhost` | 标准 WebAuthn Web 客户端 HTTP 特例适用 | Win32 native API 行为 UNKNOWN |
| C2. `127.0.0.1` | 不是 localhost；不可套用 localhost HTTP 特例 | Win32 native API 行为 UNKNOWN |
| D. Host 与 RP ID 不匹配 | 标准 WebAuthn Web 客户端规则应拒绝不匹配；native caller 规则不能直接推断 | UNKNOWN / NOT-RUN |
| E. Origin 与服务端预期值不匹配 | 正确服务端验证器必须拒绝 | 未运行独立验证器 |
| F. 伪造 Origin | 若调用者可任意构造 clientData，签名本身不能证明 Origin 来源可信 | UNKNOWN / BLOCKED |
| G. 不同本地端口跨 Origin | Origin 不同；同 RP ID 不代表同 Origin | UNKNOWN / NOT-RUN |

### 6.3 动态端口结论

目前只能得出有限结论：
- 动态端口变化本身不改变 RP ID 字符串，也不进入 rpIdHash。
- 对标准 Web 客户端而言，端口属于 Origin，因此端口变化会产生不同 Origin。
- 这不等于“动态端口一定安全”：Host/Origin 来源、恶意本地网页、DNS/Host 处理、浏览器与 native caller 的身份边界仍需分别解决。
- 原生 Win32 API 的 RP ID 与 clientData 由调用者提供；必须先验证 Windows API 的实际规则及可信 Helper 如何限制 clientData 来源。
- 当前没有证据证明可在不改变 JY-Canvas 动态端口启动方式的情况下，形成服务端可独立信任的 RP ID / Origin 绑定。

**W0 决策：动态端口兼容性 BLOCKED。** 在完成真实 API 实验和可信 Origin 设计前，不批准沿用现有动态 HTTP Origin 作为 WebAuthn 安全信任根。

## 7. 独立验签设计要求（尚未执行）

独立验证器必须与 assertion 生成路径分离，不能由 Helper 输出“verified=true”自证。验证器建议作为独立进程/工具，输入仅包括：
- 原始 clientDataJSON 字节。
- 原始 authenticatorData 字节。
- signature。
- credential ID。
- 注册阶段保存的 COSE public key、算法及 credential 元数据。
- 服务端预期 challenge、RP ID、Origin、允许的算法及 credential 状态。

验证步骤：
1. 严格解析 clientDataJSON，拒绝重复/歧义字段和非法编码。
2. 检查 type 为 `webauthn.get`。
3. 对 challenge 做规范解码并与服务端一次性 challenge 常量时间比较。
4. 对 Origin 做精确 allowlist 比较；并明确它只是已签名数据中的声明，仍需可信客户端来源机制。
5. 计算 SHA-256(RP ID)，与 authenticatorData 前 32 字节比较。
6. 解析 authenticatorData flags，要求 UP=1、UV=1。
7. 核对 credential ID 与已注册 credential 记录。
8. 严格解析 COSE key 与算法 allowlist；拒绝算法混淆和不支持算法。
9. 验证签名：对 authenticatorData || SHA-256(clientDataJSON) 按 credential 算法验签。
10. 原子消费 challenge，并校验过期、session、resource、purpose 和 scope 绑定。

必要负向测试：篡改 challenge、Origin、RP ID、authenticatorData、signature、credential ID、公钥、UV/UP flags；跨 credential 验证；重复消费和过期挑战。

**本次结果：全部 NOT-RUN。** 没有 assertion、公钥、独立验证器运行结果或负向测试日志，因此不能报告任何一项验签 PASS。

## 8. Hello PIN / 生物识别行为矩阵

| 场景 | 预期安全策略 | 本次真实结果 |
|---|---|---|
| A. PIN 已配置 | 允许系统 Windows Hello UV；不得由应用收集 PIN；要求 UV flag | UNKNOWN |
| B. 指纹可用 | 由 Windows Hello UI 决定验证路径；要求 UV flag | UNKNOWN |
| C. 人脸可用 | 由 Windows Hello UI 决定验证路径；要求 UV flag | UNKNOWN |
| D. 无生物识别硬件、有 PIN | 若系统平台认证器实际可完成 REQUIRED UV 且 UV=1，可接受；不能声称生物识别 | UNKNOWN |
| E. 用户主动取消 | fail closed；记录取消错误，不签发 grant | UNKNOWN |
| F. Hello 不可用 / UV 失败 | fail closed；不得切换 CROSS_PLATFORM 或应用自建 PIN | UNKNOWN |

UV=1 表示用户验证已发生，不等同于“使用了生物识别”。若业务要求必须使用指纹/人脸，需要另行评估可验证的 authenticator/attestation 信号，不能根据 UI 猜测。

## 9. Windows 10 / 11 兼容性

- Microsoft WebAuthn API Portal 列明 Windows 10 version 1903+ 与 Windows 11 的运行要求。
- WebAuthn API 版本、选项结构版本、认证器算法能力必须在目标设备运行时探测。
- Windows 11 22H2 起的 ECC 能力差异应纳入兼容性测试；不能据此推断所有 Windows 10 build / Hello credential 的算法能力。
- Windows 10 普通版本支持生命周期和 WebAuthn API 可用性是两个独立问题；API 存在不等于 OS 仍处于安全维护状态。
- 本次没有 Windows 10/11 设备实测，所有实际兼容性结论 UNKNOWN。

## 10. 测试程序结构与复现计划

本次未提交未经编译验证的 C++ 测试程序。下一次真机 PoC 应拆成三个彼此独立的组件：

1. **Native API probe（C++ / Win32）**
   - 启动时记录 OS edition/version/build、补丁日期、进程架构、SDK 编译版本。
   - 调用 `WebAuthNGetApiVersionNumber`。
   - 注册仅用于 PoC 的虚构 RP / 测试 credential。
   - 调用 assertion 时明确设置 PLATFORM 与 REQUIRED。
   - 记录 HRESULT、错误名、取消结果、结构版本、原始数据长度与经脱敏的 flags。
   - 不导出私钥，不记录完整敏感认证材料。
2. **Independent verifier（独立实现）**
   - 与 API probe 分开构建/运行。
   - 只读取公开 credential 公钥与测试 assertion。
   - 完成 WebAuthn 标准校验及全部篡改负向测试。
   - 验证器不得调用 API probe 内部的“成功”判断作为输入。
3. **Loopback matrix runner**
   - 为每个 case 明确记录 Host、RP ID、clientData Origin、端口、预期结果、HRESULT、验签结果。
   - 分开测试标准浏览器 WebAuthn 与 Win32 native API，不能把两者合并为一个结论。
   - 不将测试监听器接入 JY-Canvas 正式服务。

复现时应在一台仍受支持的 Windows 11 实体设备上，以普通用户权限运行；先记录环境，再注册独立测试 credential，依次执行 PIN、生物识别（如硬件支持）、取消、Hello 不可用、各 RP/Origin 变体与篡改测试。每个 case 使用新随机 challenge，保存脱敏日志和独立验签结果。测试 credential 仅用于本 PoC，不作为正式客户凭据。

## 11. 安全威胁与剩余风险

1. **不可信 Origin 声明**：native caller 自行构造 clientData 的情况下，签名只能证明数据被签署，不能证明 Origin 来源。
2. **PLATFORM 误判**：请求 attachment 不等于服务端独立认证器证明。
3. **UV 误判**：请求 REQUIRED 不等于结果 UV=1；必须验证 authenticatorData。
4. **Helper 被替换/注入**：若 Helper 本身不可信，SID、Origin 和 JSON 字段都可能被伪造。
5. **挑战重放/跨会话**：必须由服务端生成随机 challenge、短时有效并原子消费。
6. **同用户恶意进程**：仅靠同一用户 SID 不足以隔离同一用户上下文中的恶意进程。
7. **loopback 混淆**：localhost、127.0.0.1、不同端口、Host header 与 Origin 不是同一个概念。
8. **注册信任根**：credential 注册流程本身必须安全；不能允许任意本地进程将自己的公钥注册为用户凭据。
9. **恢复与撤销**：Hello 重置、credential 丢失、用户切换、系统更新及账户策略变化需要独立策略。
10. **日志泄漏**：不记录私钥、秘密、完整敏感认证材料；调试日志应限制访问并脱敏。

## 12. 验收矩阵

| 验收项 | 状态 | 证据 |
|---|---|---|
| Windows 11 WebAuthn API 可用 | UNKNOWN | 没有 Win11 主机调用 |
| PLATFORM 请求可正常执行 | UNKNOWN | 未调用 Win32 API |
| UV REQUIRED 实测成功 | UNKNOWN | 无 Hello 交互 |
| UP/UV flags 正确验证 | UNKNOWN | 无真实 authenticatorData |
| Assertion 独立验签成功 | UNKNOWN | 无 assertion / verifier run |
| Challenge 篡改测试失败 | UNKNOWN | 未执行 |
| Origin 篡改测试失败 | UNKNOWN | 未执行 |
| RP ID 篡改测试失败 | UNKNOWN | 未执行 |
| 签名篡改测试失败 | UNKNOWN | 未执行 |
| 不同 credential 验证失败 | UNKNOWN | 未执行 |
| 动态端口实验完成 | UNKNOWN | 未执行 |
| localhost / 127.0.0.1 行为明确 | PARTIAL | 标准 Web 客户端规则已核对；Win32 native 行为未测 |
| RP ID / Origin 可靠绑定 | BLOCKED | native client data 来源信任未证明 |
| PLATFORM 可信证明边界明确 | PARTIAL | 静态信任边界已分析；未实测 attestation |
| 用户取消时 fail closed | UNKNOWN | 未执行取消测试 |
| Hello 不可用时 fail closed | UNKNOWN | 未执行 |
| 无真实客户凭据接入 | PASS | 本次仅 GitHub 文档操作 |
| 无正式业务源码修改 | PASS | 本次仅新增独立报告文档 |

## 13. W1 技术准入判断

**不建议进入 W1。**

原因不是 WebAuthn API 不存在，而是 W0 的核心证据仍缺失：
- 没有 Windows 11 真机 API version、PLATFORM、UV REQUIRED 和 Hello 用户交互证据。
- 没有 assertion 原始数据和独立验签成功/失败证据。
- 没有完成任何 challenge / origin / RP ID / signature 篡改负向测试。
- 动态端口场景尚未在 Windows Win32 native API 上执行。
- native client 自行提供 clientData 的 Origin 来源可信性尚未解决。
- 没有证明 PLATFORM 请求能为服务端提供独立可验真的 Windows Hello 设备证明。

进入 W1 前至少需要：
1. 一台当前受支持的 Windows 11 实体设备及普通用户交互会话。
2. 记录 OS build、补丁日期、WebAuthn API version、Hello 配置、TPM 状态。
3. 独立 C++ Win32 probe 成功编译并运行，取得真实注册与 assertion 证据。
4. 独立验签器通过正向和全部指定负向测试。
5. 完成 localhost / 127.0.0.1 / 动态端口 / 不匹配 / 伪造 Origin 矩阵。
6. 明确 native Origin 的可信来源机制；不能仅靠 Helper JSON 自报。
7. 对 PLATFORM、attestation 和可作出的服务端声明形成经证据支持的结论。

## 14. 本次授权边界确认

- 未接入真实客户凭据。
- 未读取浏览器 Cookie、系统 Credential Manager 或现有凭据库。
- 未读取真实 API Key。
- 未连接豆包、WorkBuddy 或其他真实供应商。
- 未连接正式 Vault。
- 未安装系统服务或要求管理员权限。
- 未注册正式 JY-Canvas Helper。
- 未修改正式业务链路。
- 未修改 B1 原型。
- 未修改 package.json、依赖或正式构建配置。
- 未启动 W1 / W2 / B1 补充实施 / B2 / B3。
- 未合并 PR。
- 未伪造 Windows 真机结果、截图、API 返回或验签结果。

**最终状态：PARTIAL / BLOCKED。** 本报告是云端静态核查交付，不是完成的 Windows Hello WebAuthn PoC。等待负责人独立审核；在补齐真实 Windows 11 证据并另行审核前，停止推进后续阶段。


---

## 15. LOCAL-HARNESS 交付补充（2026-12-08）

本节更新本报告首次静态核查之后的实际交付状态。前文第 0 节“本分支只交付本报告”的描述属于首次提交时状态，现由本补充节覆盖。

### 15.1 独立工具与文件

- `experiments/dual-pool-w0-webauthn/native_probe.cpp`：C++ / Win32 WebAuthn 原生探测程序。查询 Windows 版本、Build、架构和 WebAuthn API 版本；以 PLATFORM + UV REQUIRED 请求注册及 assertion；输出公开 attestation / assertion 数据；失败时返回非零并记录 HRESULT / WebAuthN 错误名。
- `experiments/dual-pool-w0-webauthn/verify/Program.cs`：独立 .NET 验签程序。解析注册 attestation 中的公开 COSE EC2 P-256 key，独立检查 assertion 的 type、challenge、Origin、RP ID hash、UP/UV flags、credential ID 和 ES256 signature。
- `experiments/dual-pool-w0-webauthn/CMakeLists.txt`、`verify/w0_verify.csproj`：独立构建配置。
- `.github/workflows/dual-pool-w0-windows-build.yml`：Windows Server 2022 Runner 构建工作流。
- `docs/dual-pool/w0-poc/DUAL-POOL-B1-W0-LOCAL-HARNESS-GUIDE.md`：负责人 Windows 11 真机运行指南。

### 15.2 Windows Runner 构建证据

- Workflow Run：48071022960
- Job：147493575795
- Runner：Windows Server 2022，OS build 10.0.20348
- Runner 原生探测输出：Windows 10.0 build 20348；架构代码 9（AMD64）；WebAuthn API version 2
- Windows SDK：10.0.26100.0
- MSVC：19.44.35230.0
- CMake configure：SUCCESS
- C++ native probe build：SUCCESS
- .NET 8 independent verifier publish：SUCCESS
- Native API `--info` smoke test：SUCCESS（非交互，仅查询 runner OS / API 版本）
- Artifact assembly：SUCCESS
- Artifact upload：SUCCESS
- Artifact：`dual-pool-w0-windows-tools`
- Artifact ID：16171183300
- Artifact SHA-256：`417bca309016fafebbb70331040e692f8ff0ff6adc4aee9094223e4ca2464cc0`
- Artifact retention until：2027-01-07

下载入口：https://github.com/sdssdfegg/JY-Canvas/actions/runs/48071022960

### 15.3 已知构建修正记录

首轮 Windows Runner 编译发现 `WEBAUTHN_CLIENT_DATA` 没有 `dwHashAlgId` 字段。依据 Windows SDK 头文件，正确字段为 `pwszHashAlgId`。修正后第二轮 Windows Runner 的 native build、独立 verifier publish、API smoke test 和 artifact upload 全部成功。首轮失败日志没有被隐藏或改写。

### 15.4 当前仍未验证

Windows Runner 的 `--info` 只证明构建产物可在 Runner 上启动并调用 API 版本查询接口，不是 Windows Hello 用户交互测试。

以下仍须由负责人在真实 Windows 11 设备执行：
- Hello PIN / 指纹 / 人脸及 UV REQUIRED。
- PLATFORM 认证器实际行为。
- 真实 assertion 的 UP/UV flags 与独立验签。
- 七项负向篡改测试。
- localhost / 127.0.0.1 / 动态端口 / Host-RP mismatch / forged Origin 实验。
- 用户取消、Hello 不可用、验证失败。
- TPM 和设备环境记录。

当前 W0 仍为 **PARTIAL / BLOCKED FOR FINAL VERIFICATION**，不得进入 W1。


## 16. Git 边界纠正记录

执行过程中曾有一次 GitHub 文件更新请求遗漏目标分支参数，导致一个临时 `native_probe.cpp` 提交短暂出现在 `main`。发现后立即删除该文件，并通过带 expected-head 校验的 ref 回退，将 `main` 恢复到本任务指定基线 `70d4bf2e9f4eb0db6236a19396ca05a402fda2d5`。

最终复核结果：`main` 与该基线完全 identical（ahead 0 / behind 0），正式工作仅保留在本 PoC 分支。该过程属于一次已纠正的操作边界偏差，必须如实记录；不能描述为执行期间 main 从未发生过短暂 ref 变化。


### 15.5 最终工具包构建（包含修订后的负向测试与指南）

为确保最终工具包包含修订后的真实 clientData 篡改测试和修正后的 PowerShell 指南，已再次在 Windows Runner 构建：

- Workflow Run：48071741600
- Job：147496084069
- Head SHA：`023406953d03ad74d0e30a651d73420b23b32504`
- Runner 原生探测：Windows 10.0 build 20348；架构代码 9（AMD64）；WebAuthn API version 2
- C++ native probe build：SUCCESS
- .NET independent verifier publish：SUCCESS
- native `--info` smoke test：SUCCESS
- Artifact assembly / upload：SUCCESS
- Artifact ID：16173865475
- Artifact：`dual-pool-w0-windows-tools`
- SHA-256：`210f635cfcc63f8d7ffd4974ef5c1a4c2a970201e9447a8f0c412a1d38c9d524`
- Run URL：https://github.com/sdssdfegg/JY-Canvas/actions/runs/48071741600
- Artifact 保留至：2027-01-07

独立验签器的 challenge / Origin 负向测试现为实际修改签名覆盖的 clientDataJSON 字节后再验证，不再仅通过修改 verifier 的期望值模拟篡改。RP ID 负向测试通过改变 verifier 的独立预期 RP ID 检查 rpIdHash 不匹配。

注意：上述 Windows Runner 测试仍未触发 Hello 用户交互。真实 credential、assertion、UP/UV、签名和 RP/Origin 矩阵仍须在负责人 Windows 11 设备完成。


### 15.6 最终原生程序凭据绑定修订

原生程序现在从 `WEBAUTHN_CREDENTIAL_ATTESTATION.pbCredentialId` 取得本轮刚注册的 credential ID，并通过 `WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS.CredentialList` 将 GetAssertion 限定到该 credential。这样可避免同一 RP ID 下存在旧测试 credential 时误选其他凭据。该 ID 也作为 `registeredCredentialId.bin` 导出；独立验证器仍从 attestation object 自行解析注册 credential ID，并将 assertion 返回 ID 与之比较。

此修订已由 Windows Runner 编译成功：

- Workflow Run：48072359303
- Job：147498264648
- Head SHA：`6b7463cc21da0fe433a6d818217ca2595e4bbd55`
- C++ native probe build：SUCCESS
- .NET verifier publish：SUCCESS
- native `--info` smoke：SUCCESS
- Artifact：`dual-pool-w0-windows-tools`
- Artifact ID：16172976425
- SHA-256：`184506743aab3e6a4731760bae3e9e34147f240399581e46645dc8e6aae7290b`
- Run URL：https://github.com/sdssdfegg/JY-Canvas/actions/runs/48072359303

该构建包含已编译的 native credential allowlist 与此前已通过 Windows Runner 编译的独立验签器版本。后续仅文档/报告及 README 的对齐修订，不改变该构建中的程序源代码。
