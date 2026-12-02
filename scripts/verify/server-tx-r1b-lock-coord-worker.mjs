// R1B 锁生命周期专项：测试专用协调 Worker。
// 仅在测试中使用，通过父线程消息精确编排「持有/释放/初始化」的交错顺序，
// 稳定复现竞争窗口。不向生产代码暴露任何钩子。
// 本脚本只作为 Worker Thread 辅助模块，已在 run-all TOOLS 中排除。

import { parentPort, workerData } from "node:worker_threads";
import { writeFile, rename, link, unlink, readFile, mkdir } from "node:fs/promises";
import path from "node:path";

const dataDir = workerData?.dataDir;
const lockName = (epoch) => path.join(dataDir, `.installation.json.lock.${epoch}`);
const doneName = (epoch) => path.join(dataDir, `.installation.json.done.${epoch}`);
const candName = (epoch, token) => path.join(dataDir, `.installation.json.cand.${epoch}.${token}`);

parentPort.on("message", async (msg) => {
  const { cmd, ack } = msg || {};
  const reply = (payload) => parentPort.postMessage({ ...payload, ack });
  try {
    if (cmd === "init") {
      const { initializeInstallationIdentity } = await import("../../server/core/identity/installation-identity.js");
      try {
        const identity = await initializeInstallationIdentity({ dataDir, timeoutMs: msg.timeoutMs });
        reply({ type: "result", ok: true, identity });
      } catch (error) {
        reply({ type: "result", ok: false, error: String(error?.message || error) });
      }
      return;
    }
    if (cmd === "occupy") {
      const { epoch, token, pid, createdAt } = msg;
      await mkdir(dataDir, { recursive: true });
      const doc = { version: 2, epoch, token, pid, createdAt: createdAt ?? Date.now() };
      await writeFile(candName(epoch, token), JSON.stringify(doc) + "\n", "utf8");
      try {
        await link(candName(epoch, token), lockName(epoch));
        await unlink(candName(epoch, token)).catch(() => {});
        reply({ type: "result", ok: true });
      } catch (error) {
        await unlink(candName(epoch, token)).catch(() => {});
        reply({ type: "result", ok: false, error: error?.code || String(error?.message || error) });
      }
      return;
    }
    if (cmd === "release") {
      const { epoch, token } = msg;
      const doc = JSON.parse(await readFile(lockName(epoch), "utf8"));
      if (doc.token !== token) { reply({ type: "result", ok: false, error: "not_owner" }); return; }
      await rename(lockName(epoch), doneName(epoch));
      reply({ type: "result", ok: true });
      return;
    }
    if (cmd === "ping") { reply({ type: "pong" }); return; }
    reply({ type: "result", ok: false, error: "unknown_cmd:" + cmd });
  } catch (error) {
    reply({ type: "result", ok: false, error: String(error?.stack || error) });
  }
});

parentPort.postMessage({ type: "ready" });
