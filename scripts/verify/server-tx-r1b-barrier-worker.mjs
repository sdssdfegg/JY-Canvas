// R1B R2 确定性屏障测试 Worker。
// 设置测试钩子环境变量后加载真实 installation-identity 模块，
// 安装「观察/暂停」型 hooks（不含任何锁控制能力），在真实初始化流程的关键点
// 通过 parentPort 与主线程协调，形成确定性交错。
// 本脚本只作为 Worker Thread 辅助模块，已在 run-all TOOLS 中排除。

process.env.JINGYIN_R1B_TEST_HOOKS = "1"; // 必须在 import 生产模块前设置

import { parentPort, workerData } from "node:worker_threads";
import path from "node:path";

const workerId = workerData?.workerId;
const dataDir = workerData?.dataDir;

const { initializeInstallationIdentity, _installTestHooks, _r1bTestReleaseEpoch } = await import("../../server/core/identity/installation-identity.js");

// 等待主线程对某个 barrier 的 resume 信号。
function waitResume(point) {
  return new Promise((resolve) => {
    const onMessage = (msg) => {
      if (msg?.type === "resume" && msg.point === point && (msg.workerId == null || msg.workerId === workerId)) {
        parentPort.off("message", onMessage);
        resolve();
      }
    };
    parentPort.on("message", onMessage);
  });
}

// 每个 barrier 点只暂停一次（等待循环会反复触发同一 point，避免多次阻塞）。
const pausedOnce = new Set();

_installTestHooks({
  async barrier(point, ctx) {
    if (pausedOnce.has(point)) return; // 后续同 point 直接放行
    pausedOnce.add(point);
    parentPort.postMessage({ type: "barrier", point, ctx, workerId });
    await waitResume(point); // 主线程精确控制恢复点
  },
  onReleaseError(error, ctx) {
    parentPort.postMessage({ type: "releaseError", error: String(error?.message || error), ctx, workerId });
  }
});

parentPort.postMessage({ type: "ready", workerId });

// 测试专用命令：以旧持有者身份执行真实 releaseEpoch（门控，仅测试可用）。
parentPort.on("message", async (msg) => {
  if (msg?.type === "testRelease") {
    try {
      const held = { epoch: msg.epoch, token: msg.token, lockPath: path.join(dataDir, `.installation.json.lock.${msg.epoch}`), candidatePath: path.join(dataDir, `.installation.json.cand.${msg.epoch}.${msg.token}`), root: dataDir };
      await _r1bTestReleaseEpoch(held);
      parentPort.postMessage({ type: "testReleaseResult", ok: true, workerId });
    } catch (error) {
      parentPort.postMessage({ type: "testReleaseResult", ok: false, error: String(error?.message || error), workerId });
    }
  }
});

try {
  const identity = await initializeInstallationIdentity({ dataDir, timeoutMs: workerData?.timeoutMs || 15000 });
  parentPort.postMessage({ type: "result", ok: true, identity, workerId });
} catch (error) {
  parentPort.postMessage({ type: "result", ok: false, error: String(error?.message || error), workerId });
}
