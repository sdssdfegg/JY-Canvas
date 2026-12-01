# DETAIL-AUTO-D1-C1-R2-E0 · Chromium 浏览器冒烟验收

## 范围
本任务只建立真实浏览器冒烟环境，不修改产品业务代码，不执行 D1-C1-R2 的 A/B/C 修复。

## 仓库基线
- Repository: sdssdfegg/JY-Canvas
- Required base: 307036dd1dcf209afcd8d2e139e3eed3239b59f9
- Branch: fix/detail-auto-d1c1-r2-batch-race-ui

## 实际启动依据
基线 package.json 的 dev 脚本是 node server/index.js。server/index.js 调用 attachFrontend()；开发模式下 server/app.js 通过 Vite middleware 提供 SPA。默认端口来自 server/core/runtime-config.js：8787；Vite host 为 127.0.0.1。GitHub Actions 使用 Node.js 24，与现有 D1-C1 workflow 一致。

## 页面路径
真实导航项定义于 src/features/storage/storage-store.js：ID 为 detail-main，Label 为「一键详情/主图」。该项由 src/main.jsx 渲染 src/features/detail/DetailView.jsx。本测试验证的是此 D1-C1 页面，不是独立的 detail-studio 工作区。

## Playwright 选择
基线不存在 Playwright / Puppeteer / Selenium 依赖。选择 Playwright Library + Chromium：
- GitHub-hosted Ubuntu runner 可安装并运行真实 Chromium；
- 可驱动页面、收集 console/pageerror/requestfailed、保存截图；
- 不要求 Windows 本地浏览器；
- 专用 workflow 在 npm ci 后先执行 npm run build && npm run build:assets，生成 server 启动必须引用的 server/static-assets.generated.js；随后安装精确版本 playwright@1.65.1，使用 --no-save --package-lock=false。这将测试运行时限定在 CI，不改 package.json / package-lock.json，也不进入产品运行时依赖。

## 测试内容
脚本：scripts/browser/detail-auto-d1c1-r2-e0-smoke.mjs
1. 通过仓库现有 npm run dev 启动服务。
2. 等待 http://127.0.0.1:8787/ 返回 HTTP 200。
3. 启动 Playwright 管理的真实 Chromium。
4. 打开主页面并确认应用壳可见，先保存主页面截图。
5. 在主页面提示词框执行一次非生成型输入交互并回读；随后点击「一键详情/主图」，确认 .detailWorkbench 与内容输入区出现。
6. 在商品名称输入框输入测试文本并回读。
7. 检查 console.error / pageerror，记录失败请求与外部请求。
8. 保存主页面/详情页面截图、JSON 报告、Markdown 报告与服务端日志。

不触发「生成分段提示词」、批量生成、单屏生成、文本模型探针或图片模型请求。冒烟不需要 API Key / 登录态；必要条件缺失时必须报告失败。

## 产物
- artifacts/browser-smoke/main-page.png
- artifacts/browser-smoke/main-page-interaction.png
- artifacts/browser-smoke/detail-main-smoke.png
- artifacts/browser-smoke/report.json
- artifacts/browser-smoke/report.md
- artifacts/server.log
- artifacts/browser-smoke-console.log

GitHub Actions 将上传 detail-auto-d1c1-r2-e0-chromium-evidence Artifact，保留 30 天。

## 运行方式
专用 workflow：.github/workflows/detail-auto-d1c1-r2-e0-chromium.yml
push 到本分支自动运行；支持 workflow_dispatch；Node 24、npm ci、安装 Playwright 1.65.1 与 Chromium；运行真实页面冒烟并上传证据。

## 验收边界
PASS 只代表 GitHub Actions 中应用成功启动、Chromium 实际运行、进入详情页面、完成真实 UI 输入交互、截图及报告可复核。它不代表 D1-C1 业务功能验收，也不代表 R2 A/B/C 修复已开始或完成。
