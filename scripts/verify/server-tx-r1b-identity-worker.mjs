// R1B 专项：真实并发初始化 Worker。每个 Worker 在自己线程内打开独立模块实例，
// 调用 initializeInstallationIdentity 并把结果回传。由 server-tx-r1b-identity-check.mjs spawn。
// 本脚本只作为 Worker Thread 辅助模块，不是独立测试（已在 run-all TOOLS 中排除）。

import { parentPort, workerData } from "node:worker_threads";

const { dataDir, timeoutMs } = workerData || {};

try {
  const { initializeInstallationIdentity } = await import("../../server/core/identity/installation-identity.js");
  const identity = await initializeInstallationIdentity({ dataDir, timeoutMs });
  parentPort.postMessage({ ok: true, identity });
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error?.stack || error) });
}
