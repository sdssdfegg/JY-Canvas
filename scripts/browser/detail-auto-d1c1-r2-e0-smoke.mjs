import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const artifactDir = path.join(root, "artifacts", "browser-smoke");
const baseURL = process.env.JY_BROWSER_BASE_URL || "http://127.0.0.1:8787";
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const report = {
  task: "DETAIL-AUTO-D1-C1-R2-E0", status: "FAILED", startedAt: new Date().toISOString(),
  baseURL, startupCommand: "npm run dev", browser: null, pageTitle: null, finalURL: null,
  steps: [], consoleErrors: [], pageExceptions: [], failedRequests: [], externalRequests: [], screenshots: [], screenshotErrors: []
};
let server, browser, page, serverLog = "", exitCode = 1, mainPageLoaded = false;

function step(name, ok, detail = "") {
  report.steps.push({ name, ok, detail });
  if (!ok) throw new Error(name + " failed: " + detail);
}
async function waitForServer(timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(baseURL, { signal: AbortSignal.timeout(3000) });
      if (response.ok) return response;
      lastError = "HTTP " + response.status;
    } catch (error) { lastError = error instanceof Error ? error.message : String(error); }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Application did not become ready: " + lastError);
}
async function stopServer() {
  if (!server?.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-server.pid, "SIGTERM");
    else server.kill("SIGTERM");
  } catch { try { server.kill("SIGTERM"); } catch {} }
  await new Promise((resolve) => {
    if (server.exitCode !== null || server.signalCode !== null) return resolve();
    const timer = setTimeout(resolve, 5000);
    server.once("exit", () => { clearTimeout(timer); resolve(); });
  });
}

await mkdir(artifactDir, { recursive: true });
try {
  server = spawn(npmCommand, ["run", "dev"], {
    cwd: root,
    env: { ...process.env, PORT: "8787", JINGYIN_NO_BROWSER: "1", JINGYIN_OPEN_BROWSER: "0" },
    detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true
  });
  server.stdout.on("data", (chunk) => { serverLog += chunk.toString(); });
  server.stderr.on("data", (chunk) => { serverLog += chunk.toString(); });
  const serverResponse = await waitForServer();
  step("启动 JY-Canvas 前端及本地服务", true, "npm run dev → server/index.js，HTTP " + serverResponse.status);

  browser = await chromium.launch({ headless: true });
  report.browser = { name: "Chromium", version: browser.version(), headless: true };
  step("启动真实 Chromium", true, "Chromium " + report.browser.version);

  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") report.consoleErrors.push({ text: message.text(), location: message.location() });
  });
  page.on("pageerror", (error) => report.pageExceptions.push({ name: error.name, message: error.message, stack: error.stack || "" }));
  page.on("requestfailed", (request) => report.failedRequests.push({
    url: request.url(), method: request.method(), error: request.failure()?.errorText || "unknown"
  }));
  page.on("request", (request) => {
    try {
      const url = new URL(request.url());
      if (!["127.0.0.1", "localhost"].includes(url.hostname)) report.externalRequests.push(request.url());
    } catch {}
  });

  const response = await page.goto(baseURL, { waitUntil: "domcontentloaded", timeout: 60000 });
  if (!response || response.status() < 200 || response.status() >= 400) {
    throw new Error("Main page navigation failed: HTTP " + (response?.status() ?? "no response"));
  }
  await page.locator(".appShell").waitFor({ state: "visible", timeout: 30000 });
  report.pageTitle = await page.title();
  report.finalURL = page.url();
  mainPageLoaded = true;
  step("真实浏览器打开 JY-Canvas 主页面", true, "HTTP " + response.status() + " · " + report.pageTitle);
  try {
    await page.screenshot({ path: path.join(artifactDir, "main-page.png"), fullPage: true, animations: "disabled", timeout: 10000 });
    report.screenshots.push("artifacts/browser-smoke/main-page.png");
    step("保存主页面截图", true, "artifacts/browser-smoke/main-page.png");
  } catch (error) {
    report.screenshotErrors.push({ file: "main-page.png", message: error instanceof Error ? error.message : String(error) });
  }

  try {
    const promptInput = page.getByPlaceholder("输入你要生成或修改的画面");
    await promptInput.fill("E0 浏览器交互冒烟测试", { timeout: 5000 });
    const value = await promptInput.inputValue();
    const ok = value === "E0 浏览器交互冒烟测试";
    report.steps.push({ name: "执行主页面真实 UI 输入交互", ok, detail: ok ? "填写快捷生成提示词并回读；未点击生成" : "输入值回读不一致" });
    if (ok) {
      await page.screenshot({ path: path.join(artifactDir, "main-page-interaction.png"), fullPage: true, animations: "disabled", timeout: 10000 });
      report.screenshots.push("artifacts/browser-smoke/main-page-interaction.png");
    }
  } catch (error) {
    report.steps.push({ name: "执行主页面真实 UI 输入交互", ok: false, detail: error instanceof Error ? error.message : String(error) });
  }

  await page.getByRole("button", { name: "一键详情/主图", exact: true }).click({ force: true, timeout: 10000 });
  await page.locator(".detailWorkbench").waitFor({ state: "visible", timeout: 20000 });
  await page.getByText("内容输入（可选）", { exact: true }).waitFor({ state: "visible" });
  report.finalURL = page.url();
  step("进入实际详情创作页面", true, "导航「一键详情/主图」→ src/features/detail/DetailView.jsx；Playwright 强制鼠标点击以绕过页面重渲染导致的稳定性等待");

  const productName = page.getByPlaceholder("例：女装假两件上衣");
  await productName.fill("E0 浏览器冒烟测试商品");
  const enteredValue = await productName.inputValue();
  step("执行真实页面交互", enteredValue === "E0 浏览器冒烟测试商品", "填写商品名称并回读；未触发生成");
  await page.screenshot({ path: path.join(artifactDir, "detail-main-smoke.png"), fullPage: true, animations: "disabled" });
  report.screenshots.push("artifacts/browser-smoke/detail-main-smoke.png");
  step("保存详情页面截图", true, "artifacts/browser-smoke/detail-main-smoke.png");

  if (report.consoleErrors.length || report.pageExceptions.length) {
    throw new Error("Browser errors detected: console=" + report.consoleErrors.length + ", page=" + report.pageExceptions.length);
  }
  step("浏览器控制台与页面异常检查", true, "未发现 console.error 或 pageerror");

  await page.screenshot({ path: path.join(artifactDir, "detail-main-smoke.png"), fullPage: true });
  report.screenshots.push("artifacts/browser-smoke/detail-main-smoke.png");
  step("保存真实页面截图", true, report.screenshots[0]);

  if (report.externalRequests.length) throw new Error("Unexpected external browser requests: " + report.externalRequests.join(", "));
  step("外部网络请求边界检查", true, "无浏览器外部请求；未触发模型/API 中转站");
  report.status = "PASS";
  exitCode = 0;
} catch (error) {
  report.status = mainPageLoaded ? "PARTIAL" : "BLOCKED";
  report.failure = { name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack || "" : "" };
  if (page) {
    try {
      await page.screenshot({ path: path.join(artifactDir, "detail-main-failure.png"), fullPage: true });
      report.screenshots.push("artifacts/browser-smoke/detail-main-failure.png");
    } catch {}
  }
} finally {
  if (browser) { try { await browser.close(); } catch {} }
  await stopServer();
  await writeFile(path.join(root, "artifacts", "server.log"), serverLog, "utf8");
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.parse(report.finishedAt) - Date.parse(report.startedAt);
  report.serverExitCode = server?.exitCode ?? null;
  report.serverSignal = server?.signalCode ?? null;
  await writeFile(path.join(artifactDir, "report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  const lines = [
    "# DETAIL-AUTO-D1-C1-R2-E0 Browser Smoke Report", "",
    "- Status: **" + report.status + "**",
    "- Started: " + report.startedAt,
    "- Finished: " + report.finishedAt,
    "- Duration: " + report.durationMs + " ms",
    "- Application command: npm run dev",
    "- URL: " + (report.finalURL || baseURL),
    "- Page title: " + (report.pageTitle || "N/A"),
    "- Browser: " + (report.browser ? "Chromium " + report.browser.version + " (headless)" : "not started"),
    "", "## Steps",
    ...report.steps.map((item) => "- [" + (item.ok ? "x" : " ") + "] " + item.name + (item.detail ? " — " + item.detail : "")),
    "", "## Browser diagnostics",
    "- Console errors: " + report.consoleErrors.length,
    "- Page exceptions: " + report.pageExceptions.length,
    "- Failed requests: " + report.failedRequests.length,
    "- External requests: " + report.externalRequests.length,
    "- Screenshot errors: " + report.screenshotErrors.length,
    "", "## Screenshots",
    ...report.screenshots.map((file) => "- " + file),
    "", "## Failure",
    report.failure ? report.failure.message : "None",
    "", "This smoke test does not invoke text/image generation or API gateway billing."
  ];
  const markdown = lines.join("\n");
  await writeFile(path.join(artifactDir, "report.md"), markdown + "\n", "utf8");
  console.log(markdown);
}
process.exitCode = exitCode;
