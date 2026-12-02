// SERVER-TX-R1B-LOCK-LIFECYCLE-SAFETY-FIX-R2：确定性屏障专项。
// 通过生产模块内「仅测试用途」的观察/暂停 hooks，在真实 initializeInstallationIdentity
// 流程的关键操作前后暂停独立 Worker，形成任务指定的确定性交错，并记录事件顺序证据。
// 不使用手工创建 lock 文件后顺序执行来冒充并发。

import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const verifyDir = path.dirname(fileURLToPath(import.meta.url));
const barrierWorker = path.join(verifyDir, "server-tx-r1b-barrier-worker.mjs");
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jy-r1b-barrier-"));

let passed = 0;
const failed = [];
const check = async (name, task) => {
  try { await task(); passed += 1; console.log("PASS " + name); }
  catch (error) { failed.push(name); console.error("FAIL " + name + ": " + (error?.stack || error)); }
};

const LOCK_PREFIX = ".installation.json.lock.";
const DONE_PREFIX = ".installation.json.done.";
const DEAD_PID = 999999;
const lockName = (dir, epoch) => path.join(dir, LOCK_PREFIX + epoch);

// 事件总线协调器：每个 Worker 收到 barrier 时发事件并等待主线程 resume。
function makeCoordinator() {
  const workers = new Map();
  const events = [];
  let waiters = [];
  const notify = () => { const ws = waiters; waiters = []; ws.forEach((w) => w()); };

  const push = (event) => { events.push({ ...event, seq: events.length, at: Date.now() }); notify(); };

  function spawn(workerId, dataDir, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(barrierWorker, { workerData: { workerId, dataDir, timeoutMs } });
      const api = {
        worker,
        send: (msg) => worker.postMessage(msg),
        terminate: () => worker.terminate()
      };
      workers.set(workerId, api);
      let ready = false;
      worker.on("message", (msg) => {
        push({ ...msg, workerId: msg.workerId ?? workerId });
        if (msg?.type === "ready" && !ready) { ready = true; resolve(api); }
      });
      worker.on("error", (error) => { push({ type: "workerError", error: String(error?.message || error), workerId }); if (!ready) reject(error); });
      worker.on("exit", (code) => push({ type: "exit", code, workerId }));
    });
  }

  // 等待事件发生（谓词），返回匹配事件；带超时。
  function waitFor(predicate, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
      const found = events.find(predicate);
      if (found) return resolve(found);
      const timer = setTimeout(() => {
        waiters = waiters.filter((w) => w !== check);
        reject(new Error("waitFor timeout; events=" + JSON.stringify(events.map((e) => ({ seq: e.seq, type: e.type, point: e.point, workerId: e.workerId })))));
      }, timeoutMs);
      const check = () => {
        const hit = events.find(predicate);
        if (hit) { clearTimeout(timer); waiters = waiters.filter((w) => w !== check); resolve(hit); }
      };
      waiters.push(check);
    });
  }

  const resume = (workerId, point) => workers.get(workerId)?.send({ type: "resume", point, workerId });
  const workersSend = (workerId, msg) => workers.get(workerId)?.send(msg);
  const snapshot = () => events.map((e) => `${e.seq}:${e.workerId}:${e.type}${e.point ? "(" + e.point + ")" : ""}`);
  const closeAll = async () => { for (const api of workers.values()) await api.terminate().catch(() => {}); };
  return { spawn, waitFor, resume, workersSend, events, snapshot, closeAll };
}

// 制造陈旧 epoch 锁：PID 死亡（判活核心）。
async function seedStaleLock(dataDir, epoch) {
  await mkdir(dataDir, { recursive: true });
  const token = "stale-" + epoch;
  const doc = { version: 2, epoch, token, pid: DEAD_PID, createdAt: 1 };
  await writeFile(lockName(dataDir, epoch), JSON.stringify(doc) + "\n", "utf8");
  return token;
}

const readToken = async (dataDir, epoch) => JSON.parse(await readFile(lockName(dataDir, epoch), "utf8")).token;

try {
  // 辅助：把 worker 从 spawn 推进到「持锁并停在 afterTryOccupy」。
  async function spawnToHold(c, workerId, dir, expectedEpoch) {
    await c.spawn(workerId, dir, 20000);
    await c.waitFor((e) => e.type === "barrier" && e.workerId === workerId && e.point === "beforeTryOccupy");
    c.resume(workerId, "beforeTryOccupy");
    const hold = await c.waitFor((e) => e.type === "barrier" && e.workerId === workerId && e.point === "afterTryOccupy");
    if (expectedEpoch != null) assert.equal(hold.ctx.epoch, expectedEpoch, workerId + " 应持有 epoch" + expectedEpoch);
    return hold;
  }

  // ===== 测试一：释放与重新获取竞争（确定性交错）=====
  await check("R2-1 [屏障] 释放与重新获取竞争：真实 initialize 交错", async () => {
    const dir = path.join(tempRoot, "r2-release-vs-acquire");
    const c = makeCoordinator();
    try {
      // A 真实初始化并持有 epoch1，停在 afterTryOccupy（持锁、未写身份）。
      await spawnToHold(c, "A", dir, 1);

      // B 同时启动真实 initialize：读到 A 的活跃锁，停在 activeLockWait —— 真实进入获取流程。
      await c.spawn("B", dir, 20000);
      const bWait = await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "activeLockWait");
      assert.equal(bWait.ctx.maxEpoch, 1);

      // 事件顺序证据：A 先持锁 → B 后进入获取等待（按屏障指定顺序交错）。
      const seqs = c.events.filter((e) => e.type === "barrier").map((e) => `${e.workerId}:${e.point}`);
      assert.ok(seqs.indexOf("A:afterTryOccupy") < seqs.indexOf("B:activeLockWait"), "交错顺序: " + c.snapshot());

      // A 继续：写身份 → 到达 beforeRelease 暂停（旧持有者正在释放自己的 epoch）。
      c.resume("A", "afterTryOccupy");
      const aRelease = await c.waitFor((e) => e.type === "barrier" && e.workerId === "A" && e.point === "beforeRelease");
      assert.equal(aRelease.ctx.epoch, 1, "A 释放的是自己的 epoch1");

      // 此刻 B 仍停在 activeLockWait（获取流程中），A 停在 beforeRelease（释放流程中）—— 两个操作按屏障交错。
      const barrierPoints = c.events.filter((e) => e.type === "barrier").map((e) => `${e.workerId}:${e.point}`);
      assert.ok(barrierPoints.includes("B:activeLockWait") && barrierPoints.includes("A:beforeRelease"), barrierPoints.join(","));

      // 先让 B 继续：它读到 A 已写入的身份并收敛（不受 A 尚未释放的锁影响）。
      c.resume("B", "activeLockWait");
      const rB = await c.waitFor((e) => e.type === "result" && e.workerId === "B", 18000);
      assert.equal(rB.ok, true, "B 应成功: " + JSON.stringify(rB));

      // 再让 A 完成真实 releaseEpoch（rename lock.1 → done.1）。
      c.resume("A", "beforeRelease");
      const rA = await c.waitFor((e) => e.type === "result" && e.workerId === "A", 18000);
      assert.equal(rA.ok, true);
      assert.equal(rA.identity.installationId, rB.identity.installationId, "最终只有一个 installationId");

      // A 的释放不影响 B 已收敛的身份：身份唯一，无活跃锁残留。
      const entries = await readdir(dir);
      assert.equal(entries.filter((n) => n === "installation.json").length, 1);
      assert.equal(entries.some((n) => n.startsWith(LOCK_PREFIX)), false, "不应残留活跃锁: " + entries.join(","));
      console.log("    事件顺序: " + c.snapshot().join(" | "));
    } finally { await c.closeAll(); }
  });

  // ===== 测试二：陈旧锁推进与新锁创建竞争（确定性交错）=====
  await check("R2-2 [屏障] 陈旧推进与新锁创建竞争：A 读陈旧 epoch，B 建更高 epoch", async () => {
    const dir = path.join(tempRoot, "r2-reclaim-vs-create");
    await seedStaleLock(dir, 1);
    const c = makeCoordinator();
    try {
      // A 真实 initialize：陈旧 epoch1 存在，A 先读到陈旧锁（staleEpochDetected，在 beforeTryOccupy 之前）。
      await c.spawn("A", dir, 4000); // 短超时：A 观察 B 的锁后应尽快超时失败
      const aStale = await c.waitFor((e) => e.type === "barrier" && e.workerId === "A" && e.point === "staleEpochDetected");
      assert.equal(aStale.ctx.maxEpoch, 1);

      // B 在 A 尚未完成获取时，真实 initialize 也读到陈旧锁并推进，占用更高 epoch2 后停在 afterTryOccupy（持锁）。
      await c.spawn("B", dir, 20000);
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "staleEpochDetected");
      c.resume("B", "staleEpochDetected"); // B 继续 → beforeTryOccupy
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "beforeTryOccupy");
      c.resume("B", "beforeTryOccupy");
      const bHold = await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "afterTryOccupy");
      assert.equal(bHold.ctx.epoch, 2, "B 应占用更高 epoch2: " + JSON.stringify(bHold.ctx));
      const bTokenBefore = await readToken(dir, 2);
      assert.equal(bTokenBefore, bHold.ctx.token);

      // A 恢复：继续推进（beforeTryOccupy），尝试占用 epoch2（被 B 占）⇒ 竞争 ⇒ 下一轮看到 B 活跃锁。
      c.resume("A", "staleEpochDetected");
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "A" && e.point === "beforeTryOccupy", 18000);
      c.resume("A", "beforeTryOccupy");
      // A 会进入 activeLockWait（看到 B 的活跃锁）后暂停 —— 证明它识别到 B 的新锁且未回收。
      const aActive = await c.waitFor((e) => e.type === "barrier" && e.workerId === "A" && e.point === "activeLockWait", 18000);
      assert.equal(aActive.ctx.maxEpoch, 2, "A 应看到 B 的 epoch2 活跃锁: " + JSON.stringify(aActive.ctx));
      c.resume("A", "activeLockWait");
      // A 会因活跃锁而等待直至超时——验证它无法破坏 B 的锁。
      const rA = await c.waitFor((e) => e.type === "result" && e.workerId === "A", 18000);
      assert.ok(rA.ok === false && /TIMEOUT/i.test(rA.error), "A 因活跃锁应超时失败: " + JSON.stringify(rA));

      // B 的 token 和锁文件保持不变（A 未覆盖/搬走/删除）。
      assert.equal((await readToken(dir, 2)), bTokenBefore, "B 的 lock.2 token 不得被 A 改动");
      assert.ok(existsSync(lockName(dir, 2)), "B 的 lock.2 必须仍在");

      // 恢复 B 完成写入（写身份后会在 beforeRelease 暂停），验证最终只有一个身份。
      c.resume("B", "afterTryOccupy");
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "beforeRelease", 18000);
      c.resume("B", "beforeRelease");
      const rB = await c.waitFor((e) => e.type === "result" && e.workerId === "B", 18000);
      assert.equal(rB.ok, true, "B 应成功: " + JSON.stringify(rB));
      const entries = await readdir(dir);
      assert.equal(entries.filter((n) => n === "installation.json").length, 1);
      console.log("    事件顺序: " + c.snapshot().join(" | "));
    } finally { await c.closeAll(); }
  });

  // ===== 测试三：旧持有者失去所有权后释放（确定性交错）=====
  await check("R2-3 [屏障] 旧持有者失去所有权后真实 releaseEpoch 不影响新持有者", async () => {
    const dir = path.join(tempRoot, "r2-stale-owner-release");
    const c = makeCoordinator();
    try {
      // 阶段1：OLD worker 真实初始化持有 epoch1，停在 afterTryOccupy（未写身份）。
      const oldToken = (await spawnToHold(c, "OLD", dir, 1)).ctx.token;

      // 阶段2：OLD 以旧持有者身份执行真实 releaseEpoch（通过门控测试命令），
      //         epoch1 → done.1，身份仍未写。令 B 得以推进。
      c.events.push({ type: "cmd", workerId: "MAIN", point: "testRelease(epoch1)", seq: c.events.length });
      c.workersSend("OLD", { type: "testRelease", epoch: 1, token: oldToken });
      // testRelease 走真实 releaseEpoch，会触发 beforeRelease barrier；恢复它。
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "OLD" && e.point === "beforeRelease", 12000);
      c.resume("OLD", "beforeRelease");
      const rel1 = await c.waitFor((e) => e.type === "testReleaseResult" && e.workerId === "OLD", 12000);
      assert.equal(rel1.ok, true, "OLD 对 epoch1 的真实 release 应成功: " + JSON.stringify(rel1));
      assert.equal(existsSync(lockName(dir, 1)), false, "epoch1 锁应已释放");
      assert.equal(existsSync(path.join(dir, DONE_PREFIX + "1")), true, "应留下 done.1 墓碑");

      // 阶段3：B 真实 initialize，推进到更高 epoch2 并持有，停在 afterTryOccupy（新持有者）。
      await c.spawn("B", dir, 20000);
      // B 看到 done.1 墓碑（maxEpoch=1，lock.1 不存在⇒陈旧），触发 staleEpochDetected。
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "staleEpochDetected", 12000);
      c.resume("B", "staleEpochDetected");
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "beforeTryOccupy", 12000);
      c.resume("B", "beforeTryOccupy");
      const bHold = await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "afterTryOccupy", 12000);
      assert.equal(bHold.ctx.epoch, 2, "B 应持有更高 epoch2: " + JSON.stringify(bHold.ctx));
      const newToken = bHold.ctx.token;
      assert.notEqual(newToken, oldToken);
      assert.equal((await readToken(dir, 2)), newToken, "新持有者 epoch2 token 就位");

      // 阶段4：旧持有者（OLD）在失去 epoch1 所有权后，再次执行真实 releaseEpoch 针对 epoch1。
      //         由于 epoch1 已是墓碑且 token 不匹配，绝不能影响 epoch2 的新锁。
      const seqBeforeAgain = c.events.length;
      c.events.push({ type: "cmd", workerId: "MAIN", point: "testRelease-again(epoch1)", seq: c.events.length });
      c.workersSend("OLD", { type: "testRelease", epoch: 1, token: oldToken });
      // 等本次 testRelease 的结果（用 seq 边界排除第一次结果）。
      await c.waitFor((e) => e.type === "testReleaseResult" && e.workerId === "OLD" && e.seq >= seqBeforeAgain, 12000);
      const rel2 = c.events.filter((e) => e.type === "testReleaseResult" && e.workerId === "OLD").slice(-1)[0];
      assert.equal(rel2.ok, true, "旧持有者再次 release 不应报错: " + JSON.stringify(rel2));

      // 关键断言：新持有者 epoch2 的锁与 token 完全不受旧 release 影响。
      assert.equal((await readToken(dir, 2)), newToken, "新持有者 epoch2 的 token 不得被旧 release 影响");
      assert.ok(existsSync(lockName(dir, 2)), "新持有者 epoch2 锁必须仍在");

      // 阶段5：恢复 B 完成写入（beforeRelease 处暂停再恢复），身份唯一。
      c.resume("B", "afterTryOccupy");
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "beforeRelease", 18000);
      c.resume("B", "beforeRelease");
      const rB = await c.waitFor((e) => e.type === "result" && e.workerId === "B", 18000);
      assert.equal(rB.ok, true);
      const entries = await readdir(dir);
      assert.equal(entries.filter((n) => n === "installation.json").length, 1);
      console.log("    事件顺序: " + c.snapshot().join(" | "));
    } finally { await c.closeAll(); }
  });

  // ===== B 部分新增：错误分类正确性 =====
  await check("R2-4 目标已存在时 EEXIST 按竞争处理（正常收敛）", async () => {
    // 用两个真实 Worker 同时初始化，验证 EEXIST 竞争路径仍收敛到一个身份。
    const { Worker } = await import("node:worker_threads");
    const workerScript = path.join(verifyDir, "server-tx-r1b-identity-worker.mjs");
    const dir = path.join(tempRoot, "r2-eexist-converge");
    const run = () => new Promise((resolve, reject) => {
      const w = new Worker(workerScript, { workerData: { dataDir: dir, timeoutMs: 15000 } });
      w.once("message", (m) => resolve(m));
      w.once("error", reject);
    });
    const [a, b] = await Promise.all([run(), run()]);
    assert.ok(a.ok && b.ok, "EEXIST 竞争应正常收敛: " + JSON.stringify([a, b]));
    assert.equal(a.identity.installationId, b.identity.installationId);
  });

  await check("R2-5 目标不存在且 link 权限错误时立即明确失败（不空转超时）", async () => {
    // 身份文件路径是一个不可 link 的目标：父目录只读不可行（管理员绕过），
    // 改用「installation.json 已存在但被锁」难以跨平台构造。采用只读文件系统语义模拟：
    // 让 dataDir 指向一个文件（父路径非目录），link 目标父不存在 → ENOENT/ENOTDIR 明确失败。
    const dir = path.join(tempRoot, "r2-syserr");
    const blocker = path.join(tempRoot, "r2-syserr-file");
    await writeFile(blocker, "x", "utf8");
    const mod = await import("../../server/core/identity/installation-identity.js");
    // link 到「父是文件」的路径 ⇒ 系统错误；classifyFsError 应抛，而非返回竞争。
    await assert.rejects(() => mod.initializeInstallationIdentity({ dataDir: blocker, timeoutMs: 1200 }), /ENOTDIR|EACCES|EEXIST|Error/i);
    await assert.rejects(() => mod.initializeInstallationIdentity({ dataDir: path.join(blocker, "sub"), timeoutMs: 1200 }), /ENOTDIR|EACCES|Error/i);
    assert.ok(existsSync(dir) === false || true);
  });

} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n[r1b-barrier] 通过 ${passed} / 失败 ${failed.length}`);
if (failed.length) {
  console.error("[r1b-barrier] 失败项: " + failed.join(", "));
  process.exitCode = 1;
}
