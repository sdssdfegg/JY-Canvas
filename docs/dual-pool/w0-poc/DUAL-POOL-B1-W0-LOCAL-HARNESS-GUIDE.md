# JY-CANVAS · B1-W0 LOCAL HARNESS 真机测试指南

> 适用范围：Windows 11 实体设备；仅用于独立 W0 PoC。  
> 不属于正式 JY-CANVAS 安装包，不接入正式启动器、Vault、真实凭据或供应商。

## 1. 下载 Windows 构建产物

1. 打开本次 PR： https://github.com/sdssdfegg/JY-Canvas/pull/5
2. 在 PR 页面进入 **Checks**，找到 `dual-pool-w0-windows-build`。
3. 打开最新成功的 Windows Runner 执行记录。
4. 在页面底部 **Artifacts** 下载 `dual-pool-w0-windows-tools`。
5. 解压到一个独立目录，例如 `C:\JY-W0-Test\`。

如果没有 Artifacts、构建失败或 workflow 仍在运行，不要使用旧版本或自行拼凑文件；把失败页面/日志交回负责人。

## 2. 运行前准备

- 使用仍受 Microsoft 支持的 Windows 11 实体电脑。
- 使用普通 Windows 用户权限；不要“以管理员身份运行”。
- 确认 Windows Hello PIN 已配置。若设备支持指纹/人脸，也可分别记录。
- 记录 Windows 版本、Edition、OS Build、最近补丁日期、设备是否有 TPM，以及 Hello PIN/指纹/人脸可用情况。
- 暂时不要清除 Windows Hello PIN、重置 TPM 或移除其他 Passkey。
- 关闭不必要的远程控制/屏幕共享，测试时不要向他人展示敏感系统信息。

## 3. 首次启动与环境记录

打开普通 PowerShell，进入解压目录：

```powershell
cd C:\JY-W0-Test
.\w0_native_probe.exe --info
```

该命令只输出 Windows 版本、Build、系统架构和 WebAuthn API 版本，不会弹出 Hello UI。

保存终端记录：

```powershell
Start-Transcript -Path .\w0-run-transcript.txt
.\w0_native_probe.exe --info
Stop-Transcript
```

请另外手工记录 Windows Edition、补丁日期、Hello 配置、TPM 状态和设备是否有指纹/人脸硬件。工具不会读取或导出 TPM 密钥、PIN 或生物识别模板。

## 4. 基准 Windows Hello 注册与认证

首次基准测试使用独立测试 RP ID `localhost`：

```powershell
.\w0_native_probe.exe --rp localhost --origin http://localhost --out evidence\localhost
```

操作步骤：

1. 工具会先调用 Windows WebAuthn MakeCredential，要求 PLATFORM + UV REQUIRED。
2. 按 Windows Hello 系统界面提示完成 PIN、指纹或人脸验证。
3. 注册成功后，工具会继续调用 GetAssertion，再次要求 PLATFORM + UV REQUIRED，并通过 allow-credential list 限定为本轮刚注册的 credential，避免误选同一 RP 下的旧测试凭据。
4. 再次按系统界面完成用户验证。
5. 用户取消任何一个系统对话框，或 API 返回失败，均视为该轮失败；工具不会降级到跨平台认证器。
6. 控制台输出 Assertion challenge。请完整复制该字符串。
7. 工具会把公开测试数据写入 `evidence\localhost`。

运行独立验签器（将下方占位符替换为刚才控制台打印的 challenge）：

```powershell
.\w0_verify.exe evidence\localhost PASTE_CHALLENGE_FROM_CONSOLE http://localhost localhost
```

预期：
- Base assertion：PASS。
- UP=true、UV=true。
- 七项篡改测试全部显示 PASS（这里的 PASS 表示“篡改输入被拒绝”）。
- 最终进程退出码为 0。

若 API 调用成功但 UV=false、UP=false、credential 不匹配或签名验证失败，必须记录失败，不得手工修改数据使其通过。

## 5. Windows Hello 测试场景

每个场景使用独立输出目录。每次运行都会尝试创建一个新的 PoC credential。

| 场景 | 操作 | 预期记录 |
|---|---|---|
| PIN | 在有 PIN 的设备运行基准流程 | 系统 UI 完成验证；assertion UV=1 |
| 指纹 | 在支持且已启用指纹的设备运行基准流程 | 记录系统实际提示/使用的验证方式；UV=1；不能仅凭 UV 推断指纹 |
| 人脸 | 在支持且已启用人脸的设备运行基准流程 | 同上 |
| 仅 PIN、无生物识别硬件 | 使用无指纹/人脸硬件但已配置 PIN 的设备 | 若成功，记录 UV=1；不称为生物识别 |
| 用户取消 | 启动流程后在任一 Windows Hello 对话框点取消 | 非零退出码/错误类型；不得产生成功验签结论 |
| Hello 不可用 | 仅在独立测试设备/测试账户上进行，不要破坏主账户配置 | API 失败或明确不可用；不得降级 |
| Hello 验证失败 | 在系统 UI 中故意不完成验证 | API 失败；不得输出成功 assertion |

不要为了制造失败而删除主账户 PIN、重置 TPM 或影响日常登录。若没有合适的隔离测试设备，取消/不可用场景标记 UNKNOWN。

## 6. RP ID / Origin 与端口矩阵

这些命令每次都可能弹出注册和认证界面。先完成基准测试，再按需执行。每个 case 都使用新目录，不能覆盖上一轮证据。

### 6.1 同一 localhost，不同端口

```powershell
.\w0_native_probe.exe --rp localhost --origin http://localhost:43121 --out evidence\port43121
.\w0_native_probe.exe --rp localhost --origin http://localhost:43122 --out evidence\port43122
```

每轮独立验签时，使用控制台对应 challenge，并将期望 Origin 分别传入 `http://localhost:43121`、`http://localhost:43122`，RP ID 传入 `localhost`。

这验证的是 Win32 native API 对调用者提供的 Origin 字符串与端口的实际接受行为，不是启动真实 HTTP listener 的端口绑定测试。

### 6.2 localhost 与 127.0.0.1

```powershell
.\w0_native_probe.exe --rp localhost --origin http://127.0.0.1 --out evidence\ip-origin
.\w0_native_probe.exe --rp 127.0.0.1 --origin http://127.0.0.1 --out evidence\ip-rp
```

记录每轮 MakeCredential / GetAssertion 的 HRESULT、是否出现 Hello UI、是否返回 assertion。不要把标准浏览器的 localhost 特例直接写成 Win32 native API 结果。

### 6.3 Origin Host / RP ID 不匹配

```powershell
.\w0_native_probe.exe --rp localhost --origin http://127.0.0.1 --out evidence\host-rp-mismatch
```

此 PoC 不启动 HTTP listener，因此没有真实 HTTP Host header；本项验证的是 native API 的 Origin host 与 RP ID 字符串是否匹配。独立验签时，按服务端预期 Origin 传入固定的 `http://localhost`，RP ID 传入 `localhost`。如果 API 返回的签名 clientData Origin 是 `http://127.0.0.1`，验证器应拒绝 Origin 不匹配。真实 socket Host / Host header 校验仍需在后续独立 loopback server 实验中完成。

### 6.4 伪造 Origin

```powershell
.\w0_native_probe.exe --rp localhost --origin https://example.invalid --out evidence\forged-origin
```

即使 API 接受并产生 assertion，也必须用服务端预期的 `http://localhost` 运行验证器，而不是使用 `https://example.invalid`。预期独立验证失败。该 case 用来观察：原生调用者能否让认证器签署调用者自行提供的 Origin 声明。

## 7. 独立验签与七项篡改测试

独立验签器与原生程序分开编译、分开运行。它从注册 attestation object 解析公开 COSE EC2 P-256 公钥，不读取任何私钥，也不相信原生程序的成功标志。

每次基准验签会自动执行：

1. Challenge 篡改拒绝。
2. 预期 Origin 篡改拒绝。
3. 预期 RP ID 篡改拒绝。
4. authenticatorData 篡改拒绝。
5. assertion signature 篡改拒绝。
6. 清除 UV flag 后拒绝。
7. 替换 credential ID 后拒绝。

请保留完整控制台输出。只有七项全部显示 PASS（代表负向样本均被拒绝），且 Base assertion PASS，才算该轮独立验签测试通过。

## 8. 导出脱敏日志

每轮使用不同输出目录。建议在 PowerShell 中记录：

```powershell
Start-Transcript -Path .\run-localhost-transcript.txt
.\w0_native_probe.exe --rp localhost --origin http://localhost --out evidence\localhost
Stop-Transcript
```

再单独运行验签器并记录输出。提交前检查日志中没有个人账户名称、设备序列号或其他不必要的个人信息。

证据目录包含：
- `attestationObject.bin`：注册返回的公开 attestation 数据（conveyance NONE）。
- `registration-clientData.json`：注册 clientData。
- `authenticatorData.bin`：认证数据。
- `assertion-clientData.json`：断言 clientData。
- `signature.bin`：签名。
- `credentialId.bin`：assertion 返回的 credential ID。\n- `registeredCredentialId.bin`：本轮注册得到的 credential ID，GetAssertion allowlist 只允许此 ID。
- `requested-origin.txt` / `requested-rp-id.txt`：本次 probe 的输入记录。
- `challenge-for-operator.txt`：便于核对的 challenge 副本。

这些是 PoC 公开测试材料，不是私钥；仍建议仅通过项目负责人指定的私有渠道回传，不要公开发布完整认证材料。

## 9. 测试 credential 清理

本工具不会读取或清除系统凭据。注册 credential 仅用于 RP ID `localhost` 或本次实验指定的 RP ID。

测试结束后：
1. 打开 Windows **设置 → 账户 → 通行密钥（Passkeys）**，查看是否能识别本次 `localhost` 测试项。
2. 如果系统界面明确列出该测试项，可只删除该测试项。
3. 如果无法确认哪一个是本次 PoC credential，不要删除其他通行密钥，不要重置 PIN/TPM；将其标记为“待清理”，交由负责人评估。
4. 不要使用 Credential Manager 清理工具批量删除系统凭据。

本 PoC 当前没有实现自动删除 credential 的按钮，避免误删其他凭据。

## 10. 将结果交回项目负责人

请回传：
- Windows Edition / Version / OS Build / 补丁日期。
- WebAuthn API version。
- 设备架构、TPM 是否存在（若可确认）。
- Hello PIN / 指纹 / 人脸配置情况（不要提供 PIN 或生物识别数据）。
- 每个测试场景的命令、HRESULT、是否弹出 UI、是否成功。
- 每轮 verifier 完整输出。
- 对应 evidence 文件夹与脱敏 PowerShell transcript。
- 测试 credential 是否清理；若未清理，说明原因。

不要通过公开 issue 粘贴完整 assertion 原始材料；按负责人指定的私有方式回传。

## 11. 必须由真实 Windows 11 设备验证的项目

以下项目不能由 GitHub Runner 构建成功代替：

- Hello PIN / 指纹 / 人脸交互与 UV REQUIRED 实际行为。
- PLATFORM 请求实际选择的认证器及其行为。
- UP / UV flags 真实返回值。
- 用户取消、Hello 不可用和验证失败的真实 HRESULT。
- 真实 assertion 的独立验签。
- 七项篡改测试在真实 assertion 上的结果。
- localhost / 127.0.0.1 / RP ID 不匹配 / Origin 伪造的 Win32 native API 行为。
- 不同端口 Origin 的真实接受/拒绝行为。
- TPM 与设备能力记录。

GitHub Windows Runner 只负责编译和非交互 API smoke test，不代表其具有可交互的 Windows Hello 设备。

## 12. 安全边界

- 不需要管理员权限，不安装系统服务。
- 不接正式 JY-CANVAS Vault、业务路由、启动器或 B1 原型。
- 不读取 Cookie、Credential Manager 内容、API Key 或供应商凭据。
- 不导出 Windows Hello 私钥。
- 不连接真实供应商。
- 用户取消、API 错误、UV 缺失或验签失败一律 fail closed。
