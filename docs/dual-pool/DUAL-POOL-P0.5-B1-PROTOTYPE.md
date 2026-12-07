# DUAL-POOL-P0.5-B1 · 本机 Mock Vault 安全原型

> 状态：B1 原型候选实现；必须以 GitHub Actions 实际结果为准。此原型不属于正式服务启动流程，不提供正式 CRH 管理 API。

## 隔离方式

- 模块位于 `server/features/customer-resource-hub-b1/`，没有从 `server/app.js`、`server/index.js` 或正式路由导入。
- 不注册 Express 路由，不改动正式监听器，不读取/写入应用设置、用户数据或系统凭据。
- 只有测试脚本显式创建原型 HTTP server；没有启动入口和自动启动钩子。
- Mock Vault 仅使用进程内 Map，不访问文件系统、系统密钥库、环境变量、浏览器或供应商。
- Vault 只接受 `B1_FAKE_CREDENTIAL::` 前缀的虚构凭据；读取接口只返回存在性，不返回秘密原文。

## 安全策略

- Host 精确匹配 `127.0.0.1:<实际端口>`；拒绝 localhost、DNS 名称、其他 IP、错误端口。
- Origin 精确匹配 `http://127.0.0.1:<实际端口>`；缺失、null、跨源或错误端口拒绝。
- 通过 Host IP literal + socket localAddress/remoteAddress loopback 绑定，恶意 DNS 名称即使解析至 loopback 也不能通过 Host allowlist。
- 有状态请求要求 `Sec-Fetch-Site: same-origin`；拒绝缺失或跨站值。
- challenge nonce 一次性、短时有效；每次 Vault 操作都会消费并轮换会话绑定 CSRF token，旧 nonce 重放会被拒绝。
- 会话 Cookie 为 HttpOnly、SameSite=Strict、短时有效；服务端内存保存会话状态。
- Vault 初始化或操作失败均返回通用错误，不进行明文降级。
- 日志仅记录固定事件名、错误码与时间，不记录请求体、Cookie、Token 或异常对象。

## 重要限制

此 B1 原型的 bootstrap proof 由创建原型的进程内调用方持有，仅为可重复测试独立会话隔离而设置，不通过 HTTP 暴露。它没有实现 Windows Credential Manager、macOS Keychain、Linux Secret Service，也没有实现真实 OS 用户认证/解锁 UI。**因此它只能验证会话协议与隔离行为，不能证明真实本机用户身份认证已经成立。** 在 B1 中该部分应视为限制/未完成安全证据，必须由负责人决定是否继续补充原型方案；不能把本原型用于正式用户或真实凭据。

## 自动化测试

命令：

```sh
node scripts/verify/dual-pool-p05-b1-check.mjs
```

测试使用 Node 内置模块，不新增依赖。脚本输出 JSON 测试摘要。GitHub Actions 专用工作流会运行该脚本并上传结果。

## 非目标

- 不实现 B3 CRH 管理 API。
- 不接入真实供应商、OAuth、真实 API Key 或 Token。
- 不接入正式 Express app，不修改现有画板业务链路。
- 不启动 B2 或 B3。
