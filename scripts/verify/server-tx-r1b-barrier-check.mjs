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
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const { parseIdentityDocument } = await import("../../server/core/identity/installation-identity.js");

// 事件总线协调器：每个 Worker 收到 barrier 时发事件并等待主线程 resume。
function makeCoordinator() {
  const workers = new Map();
  const events = [];
  let waiters = [];
  const notify = () => { const ws = waiters; waiters = []; ws.forEach((w) => w()); };

  const push = (event) => { events.push({ ...event, seq: events.length, at: Date.now() }); notify(); };

  function spawn(workerId, dataDir, timeoutMs = 15000, extra = {}) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(barrierWorker, { workerData: { workerId, dataDir, timeoutMs, ...extra } });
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

  // ===== 测试一：释放与重新获取竞争（确定性交错，无身份释放窗口）=====
  await check("R2-1 [屏障] 释放与重新获取竞争：B 真实重新获取 epoch", async () => {
    const dir = path.join(tempRoot, "r2-release-vs-acquire");
    const c = makeCoordinator();
    try {
      // A 以 skipPublish=true 启动：真实持有 epoch1，但在写身份前受控失败，
      // 从而构造「持锁但未发布 installation.json」的释放窗口（不手工删锁）。
      await c.spawn("A", dir, 20000, { skipPublish: true });
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "A" && e.point === "beforeTryOccupy");
      c.resume("A", "beforeTryOccupy");
      const aHold = await c.waitFor((e) => e.type === "barrier" && e.workerId === "A" && e.point === "afterTryOccupy");
      assert.equal(aHold.ctx.epoch, 1, "A 真实持有 epoch1");
      const oldToken = aHold.ctx.token;

      // 此刻确认：lock.1 存在且 token=A，且 installation.json 不存在（释放窗口无身份）。
      assert.equal((await readToken(dir, 1)), oldToken, "lock.1 应为 A 持有");
      assert.equal(existsSync(path.join(dir, "installation.json")), false, "释放前不得已有身份");

      // A 继续 → 受控失败 → 进入真实 releaseEpoch，在 beforeRelease 暂停（仍未发布身份）。
      c.resume("A", "afterTryOccupy");
      const aRelease = await c.waitFor((e) => e.type === "barrier" && e.workerId === "A" && e.point === "beforeRelease");
      assert.equal(aRelease.ctx.epoch, 1, "A 在真实 releaseEpoch 中释放自己的 epoch1");
      assert.equal(aRelease.ctx.token, oldToken);
      assert.equal(existsSync(path.join(dir, "installation.json")), false, "release 前仍无身份（关键：构造无身份竞争窗口）");

      // B 同时启动真实 initialize：读到 A 的活跃锁，停在 activeLockWait —— 真实进入获取流程。
      await c.spawn("B", dir, 20000);
      const bWait = await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "activeLockWait");
      assert.equal(bWait.ctx.maxEpoch, 1, "B 应观察到 A 的 epoch1 活跃锁");

      // 事件顺序证据：A 持锁 → A 在 release 前暂停 → B 进入等待（按屏障指定交错）。
      const seqs = c.events.filter((e) => e.type === "barrier").map((e) => `${e.workerId}:${e.point}`);
      assert.ok(seqs.indexOf("A:beforeRelease") < seqs.indexOf("B:activeLockWait"), "交错顺序: " + c.snapshot());

      // 主线程控制 A 执行真实 releaseEpoch（rename lock.1 → done.1）。
      c.resume("A", "beforeRelease");
      // 等待 A 受控失败结束（预期 ok=false，错误为受控失败标记）。
      const rA = await c.waitFor((e) => e.type === "result" && e.workerId === "A", 18000);
      assert.equal(rA.ok, false, "A 应因受控失败结束");
      assert.match(rA.error, /TEST_SKIP_PUBLISH/, "A 必须走受控失败路径: " + rA.error);
      // 锁文件证据：lock.1 已释放为 done.1，且仍无身份（A 未发布）。
      assert.equal(existsSync(lockName(dir, 1)), false, "lock.1 应已被真实 releaseEpoch 释放");
      assert.equal(existsSync(path.join(dir, DONE_PREFIX + "1")), true, "应留下 done.1 墓碑");
      assert.equal(existsSync(path.join(dir, "installation.json")), false, "A 释放后仍无身份——B 必须真正重新获取");

      // 主线程恢复 B：B 继续真实 initialize，因无身份 + epoch1 已墓碑（lock.1 不存在），
      // 先识别陈旧 epoch（staleEpochDetected），再重新推进。
      c.resume("B", "activeLockWait");
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "staleEpochDetected", 18000);
      c.resume("B", "staleEpochDetected");
      // B 必须真实到达 beforeTryOccupy 与 afterTryOccupy（证明真正重新获取锁，而非读已有身份）。
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "beforeTryOccupy", 18000);
      c.resume("B", "beforeTryOccupy");
      const bHold = await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "afterTryOccupy", 18000);
      assert.equal(bHold.ctx.epoch, 2, "B 应真实获取后续 epoch2: " + JSON.stringify(bHold.ctx));
      const newToken = bHold.ctx.token;
      assert.notEqual(newToken, oldToken, "B 的 token 必须不同于 A 的旧 token");

      // B 写身份后到 beforeRelease，恢复之。
      c.resume("B", "afterTryOccupy");
      await c.waitFor((e) => e.type === "barrier" && e.workerId === "B" && e.point === "beforeRelease", 18000);
      c.resume("B", "beforeRelease");
      const rB = await c.waitFor((e) => e.type === "result" && e.workerId === "B", 18000);
      assert.equal(rB.ok, true, "B 应成功: " + JSON.stringify(rB));

      // 最终证据：installation.json 唯一且有效，B 的 epoch2 锁已释放为墓碑，无活跃锁残留。
      const entries = await readdir(dir);
      assert.equal(entries.filter((n) => n === "installation.json").length, 1, "身份文件只能一份");
      const doc = parseIdentityDocument(await readFile(path.join(dir, "installation.json"), "utf8"));
      assert.match(doc.installationId, UUID_V4);
      assert.equal(entries.some((n) => n.startsWith(LOCK_PREFIX)), false, "不应残留活跃锁: " + entries.join(","));
      assert.equal(existsSync(path.join(dir, DONE_PREFIX + "2")), true, "B 的 epoch2 应释放为墓碑");
      console.log("    事件顺序: " + c.snapshot().join(" | "));
      console.log("    锁证据: lock.1→done.1(A释放) + B 获取 epoch2(token=" + newToken.slice(0, 8) + ") → done.2");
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

  // ===== B/C 部分：系统错误分类的确定性验证（驱动真实 classifyFsError）=====
  // 辅助：启动 classifyOnly worker（安装 fsOverride 注入钩子），发 testClassify 命令，
  // 等待真实 classifyFsError 的结果。所有分类分支都走生产代码，注入仅提供错误码/目标状态。
  async function runClassify(label, fsOverride, errorCode, operation = "link(lock epoch)") {
    const dir = path.join(tempRoot, "classify-" + label);
    await mkdir(dir, { recursive: true });
    const c = makeCoordinator();
    try {
      const api = await c.spawn("C", dir, 5000, { mode: "classifyOnly", fsOverride });
      const seqBefore = c.events.length;
      api.send({ type: "testClassify", errorCode, operation, targetName: "target-" + label });
      await c.waitFor((e) => e.type === "testClassifyResult" && e.workerId === "C" && e.seq >= seqBefore, 12000);
      return c.events.filter((e) => e.type === "testClassifyResult" && e.workerId === "C").slice(-1)[0];
    } finally { await c.closeAll(); }
  }

  await check("R2-5a EPERM + 目标不存在 ⇒ 明确抛出 INSTALLATION_IDENTITY_SYSTEM_ERROR", async () => {
    const r = await runClassify("eperm-absent", { code: "EPERM", targetExists: false }, "EPERM");
    assert.equal(r.ok, false, "应抛错");
    assert.match(r.error, /INSTALLATION_IDENTITY_SYSTEM_ERROR/, "必须是系统错误分类: " + r.error);
    assert.match(r.error, /EPERM/, "错误应含 EPERM: " + r.error);
    assert.match(r.error, /target absent/, "应说明目标不存在: " + r.error);
  });

  await check("R2-5b EACCES + 目标不存在 ⇒ 明确抛出 INSTALLATION_IDENTITY_SYSTEM_ERROR", async () => {
    const r = await runClassify("eacces-absent", { code: "EACCES", targetExists: false }, "EACCES");
    assert.equal(r.ok, false);
    assert.match(r.error, /INSTALLATION_IDENTITY_SYSTEM_ERROR/, r.error);
    assert.match(r.error, /EACCES/, r.error);
  });

  await check("R2-5c EPERM + 目标存在 ⇒ 按竞争处理（返回 true）", async () => {
    const r = await runClassify("eperm-present", { code: "EPERM", targetExists: true }, "EPERM");
    assert.equal(r.ok, true, "classifyFsError 应返回 true（竞争）: " + JSON.stringify(r));
    assert.equal(r.result, true);
  });

  await check("R2-5d EACCES + 目标存在 ⇒ 按竞争处理（返回 true）", async () => {
    const r = await runClassify("eacces-present", { code: "EACCES", targetExists: true }, "EACCES");
    assert.equal(r.ok, true);
    assert.equal(r.result, true);
  });

  await check("R2-5e 状态检查非 ENOENT 错误 ⇒ 抛出 INSTALLATION_IDENTITY_STATE_CHECK_FAILED 且保留 cause", async () => {
    const r = await runClassify(
      "stat-error",
      { code: "EPERM", targetExists: false, statError: { code: "EACCES", message: "stat denied" } },
      "EPERM"
    );
    assert.equal(r.ok, false);
    assert.match(r.error, /INSTALLATION_IDENTITY_STATE_CHECK_FAILED/, r.error);
    assert.match(r.error, /stat=EACCES/, r.error);
    assert.match(r.cause || "", /EPERM|injected fs error/, "应保留原始操作错误作为 cause: " + r.cause);
  });

  await check("R2-5f 非提示集合错误码 ⇒ 抛原始错误（不分类为竞争）", async () => {
    const r = await runClassify("unknown-code", { targetExists: true }, "ENOSPC");
    assert.equal(r.ok, false);
    assert.match(r.error, /injected fs error|ENOSPC/, r.error);
    assert.ok(!/SYSTEM_ERROR|STATE_CHECK_FAILED/.test(r.error), "不应被包装为分类错误: " + r.error);
  });

  await check("R2-4a EEXIST 即使事后目标已消失(stat=ENOENT)仍按竞争处理", async () => {
    // 注入 code=EEXIST + statError=ENOENT（模拟胜出者在 stat 前已释放锁）。
    // 期望：EEXIST 直接返回 true，不被误判为系统错误。
    const r = await runClassify(
      "eexist-vanished",
      { code: "EEXIST", statError: { code: "ENOENT", message: "no such file" } },
      "EEXIST"
    );
    assert.equal(r.ok, true, "EEXIST 必须按竞争处理，目标消失不得误判: " + JSON.stringify(r));
    assert.equal(r.result, true);
  });

  await check("R2-4b 保留真实 Worker 并发收敛（EEXIST 自然路径）", async () => {
    // 保留原有并发收敛测试：两个真实 Worker 同时初始化，最终一个身份。
    const { Worker } = await import("node:worker_threads");
    const workerScript = path.join(verifyDir, "server-tx-r1b-identity-worker.mjs");
    const dir = path.join(tempRoot, "r2-eexist-converge");
    const run = () => new Promise((resolve, reject) => {
      const w = new Worker(workerScript, { workerData: { dataDir: dir, timeoutMs: 15000 } });
      w.once("message", (m) => resolve(m));
      w.once("error", reject);
    });
    const [a, b] = await Promise.all([run(), run()]);
    assert.ok(a.ok && b.ok, "并发收敛应成功: " + JSON.stringify([a, b]));
    assert.equal(a.identity.installationId, b.identity.installationId);
  });

} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n[r1b-barrier] 通过 ${passed} / 失败 ${failed.length}`);
if (failed.length) {
  console.error("[r1b-barrier] 失败项: " + failed.join(", "));
  process.exitCode = 1;
}
