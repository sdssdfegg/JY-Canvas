// R1B R2 / INDEPENDENT-REVIEW-FIX 确定性屏障测试 Worker。
// 设置测试钩子环境变量后加载真实 installation-identity 模块，
// 安装「观察/暂停/受控决策」型 hooks（不含任何锁文件控制能力），
// 通过 parentPort 与主线程协调，在真实初始化流程关键点形成确定性交错。
// 本脚本只作为 Worker Thread 辅助模块，已在 run-all TOOLS 中排除。

process.env.JINGYIN_R1B_TEST_HOOKS = "1"; // 必须在 import 生产模块前设置

import { parentPort, workerData } from "node:worker_threads";
import path from "node:path";

const workerId = workerData?.workerId;
const dataDir = workerData?.dataDir;

const {
  initializeInstallationIdentity, _installTestHooks, _r1bTestReleaseEpoch, _r1bTestClassifyFsError
} = await import("../../server/core/identity/installation-identity.js");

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
    if (pausedOnce.has(point)) return;
    pausedOnce.add(point);
    parentPort.postMessage({ type: "barrier", point, ctx, workerId });
    await waitResume(point);
  },
  onReleaseError(error, ctx) {
    parentPort.postMessage({ type: "releaseError", error: String(error?.message || error), ctx, workerId });
  },
  // 受控失败决策（同步，避免 IPC 死锁）：由 workerData.skipPublish 决定本 worker
  // 是否在写身份前失败，用于构造「持锁但未发布身份」的真实释放窗口。
  shouldSkipIdentityPublish() {
    return workerData?.skipPublish === true;
  },
  // fsErrorOverride（同步）：由 workerData.fsOverride 提供确定性的错误码/目标状态，
  // 用于驱动真实 classifyFsError 的每一种分类分支。
  fsErrorOverride(operation) {
    const ov = workerData?.fsOverride;
    if (!ov) return null;
    if (ov.operation && ov.operation !== operation) return null;
    const result = { ...ov };
    if (result.statError) {
      const e = new Error(result.statError.message || "injected stat error");
      e.code = result.statError.code;
      result.statError = e;
    }
    return result;
  }
});

parentPort.postMessage({ type: "ready", workerId });

// 测试专用命令（门控，仅测试可用）。
parentPort.on("message", async (msg) => {
  if (msg?.type === "testRelease") {
    try {
      const held = {
        epoch: msg.epoch, token: msg.token,
        lockPath: path.join(dataDir, `.installation.json.lock.${msg.epoch}`),
        candidatePath: path.join(dataDir, `.installation.json.cand.${msg.epoch}.${msg.token}`),
        root: dataDir
      };
      await _r1bTestReleaseEpoch(held);
      parentPort.postMessage({ type: "testReleaseResult", ok: true, workerId });
    } catch (error) {
      parentPort.postMessage({ type: "testReleaseResult", ok: false, error: String(error?.message || error), workerId });
    }
  }
  if (msg?.type === "testClassify") {
    // 直接驱动真实 classifyFsError；fsOverride 由 workerData 提供（钩子已安装）。
    try {
      const err = new Error(msg.errorMessage || "injected fs error");
      err.code = msg.errorCode;
      const result = await _r1bTestClassifyFsError(err, path.join(dataDir, msg.targetName || "target"), msg.operation || "test(op)");
      parentPort.postMessage({ type: "testClassifyResult", ok: true, result, workerId });
    } catch (error) {
      parentPort.postMessage({
        type: "testClassifyResult", ok: false,
        error: String(error?.message || error), errorCode: error?.code,
        cause: error?.cause ? String(error.cause.message || error.cause) : null,
        workerId
      });
    }
  }
});

// 正常初始化流程（mode=classifyOnly 时不启动，只响应 testClassify 命令）。
if (workerData?.mode !== "classifyOnly") {
  try {
    const identity = await initializeInstallationIdentity({ dataDir, timeoutMs: workerData?.timeoutMs || 15000 });
    parentPort.postMessage({ type: "result", ok: true, identity, workerId });
  } catch (error) {
    parentPort.postMessage({ type: "result", ok: false, error: String(error?.message || error), workerId });
  }
}
