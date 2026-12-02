// SERVER-TX-R1B-LOCAL-IDENTITY 专项测试（含 LOCK-LIFECYCLE-SAFETY-FIX）。
// 全部使用独立临时目录，绝不触碰真实 dataDir 或真实素材。

import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, mkdir, readdir, utimes, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const verifyDir = path.dirname(fileURLToPath(import.meta.url));
const workerScript = path.join(verifyDir, "server-tx-r1b-identity-worker.mjs");
const coordScript = path.join(verifyDir, "server-tx-r1b-lock-coord-worker.mjs");
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jy-r1b-identity-"));

let passed = 0;
const failed = [];
const check = async (name, task) => {
  try {
    await task();
    passed += 1;
    console.log("PASS " + name);
  } catch (error) {
    failed.push(name);
    console.error("FAIL " + name + ": " + (error?.stack || error));
  }
};

const idMod = await import("../../server/core/identity/installation-identity.js");
const {
  initializeInstallationIdentity, parseIdentityDocument, getInstallationId,
  getCurrentOwnerId, getIdentitySnapshot, _resetIdentityCacheForTests, STALE_LOCK_MS
} = idMod;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOCK_PREFIX = ".installation.json.lock.";
const DONE_PREFIX = ".installation.json.done.";
const DEAD_PID = 999999;

const lockName = (dir, epoch) => path.join(dir, LOCK_PREFIX + epoch);
const doneName = (dir, epoch) => path.join(dir, DONE_PREFIX + epoch);

// 制造一个陈旧 epoch 锁：pid 死亡（判活核心），并把 mtime 调到阈值之前。
async function seedStaleLock(dataDir, epoch = 1) {
  await mkdir(dataDir, { recursive: true });
  const lock = lockName(dataDir, epoch);
  const token = "stale-" + "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const doc = { version: 2, epoch, token, pid: DEAD_PID, createdAt: 1 };
  await writeFile(lock, JSON.stringify(doc) + "\n", "utf8");
  const old = new Date(Date.now() - STALE_LOCK_MS - 5000);
  await utimes(lock, old, old);
  return lock;
}

function runWorker(dataDir, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerScript, { workerData: { dataDir, timeoutMs } });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error("identity worker timeout " + timeoutMs + "ms"));
      worker.terminate().catch(() => {});
    }, timeoutMs + 4000);
    worker.once("message", (msg) => finish(resolve, msg));
    worker.once("error", (err) => finish(reject, err));
    worker.once("exit", (code) => {
      if (!settled) finish(reject, new Error("identity worker exited " + code + " before result"));
    });
  });
}

// 协调 Worker：返回 {send(cmd), close(), ready}
function coordWorker(dataDir) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(coordScript, { workerData: { dataDir } });
    let settled = false;
    worker.once("message", (msg) => {
      if (msg?.type === "ready" && !settled) {
        settled = true;
        const pending = new Map();
        let seq = 0;
        worker.on("message", (m) => {
          if (m?.ack != null && pending.has(m.ack)) { pending.get(m.ack)(m); pending.delete(m.ack); }
        });
        resolve({
          send(cmd) {
            const ack = ++seq;
            return new Promise((res, rej) => {
              const t = setTimeout(() => { pending.delete(ack); rej(new Error("coord timeout " + cmd)); }, 12000);
              pending.set(ack, (m) => { clearTimeout(t); res(m); });
              worker.postMessage({ ...cmd, ack });
            });
          },
          close: () => worker.terminate()
        });
      }
    });
    worker.once("error", (e) => { if (!settled) { settled = true; reject(e); } });
  });
}

try {
  const dataDirA = path.join(tempRoot, "data-a");
  const dataDirB = path.join(tempRoot, "data-b");

  // ===== 原有 1-16 项 =====
  await check("1 首次启动成功创建 installationId", async () => {
    const id = await initializeInstallationIdentity({ dataDir: dataDirA });
    assert.match(id.installationId, UUID_V4);
    assert.ok(existsSync(path.join(dataDirA, "installation.json")));
  });
  await check("2 第二次启动复用原 installationId", async () => {
    const first = await initializeInstallationIdentity({ dataDir: dataDirA });
    const second = await initializeInstallationIdentity({ dataDir: dataDirA });
    assert.equal(second.installationId, first.installationId);
    assert.equal(second.ownerId, first.ownerId);
  });
  await check("3 installationId 格式正确且 ownerId 命名空间稳定", async () => {
    const id = await initializeInstallationIdentity({ dataDir: dataDirA });
    assert.match(id.installationId, UUID_V4);
    assert.equal(id.ownerId, "local:" + id.installationId.toLowerCase());
    assert.equal(id.version, 1);
    assert.ok(Number.isFinite(id.createdAt) && id.createdAt > 0);
  });
  await check("4 身份文件不存在时正常初始化", async () => {
    const dir = path.join(tempRoot, "fresh-dir");
    assert.equal(existsSync(path.join(dir, "installation.json")), false);
    const id = await initializeInstallationIdentity({ dataDir: dir });
    assert.match(id.installationId, UUID_V4);
  });
  await check("5 身份文件内容损坏时安全失败（不覆盖）", async () => {
    const dir = path.join(tempRoot, "corrupt");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "installation.json");
    await writeFile(file, "{not json!!!", "utf8");
    const before = await readFile(file, "utf8");
    await assert.rejects(() => initializeInstallationIdentity({ dataDir: dir }), /CORRUPT|invalid JSON/i);
    assert.equal(await readFile(file, "utf8"), before);
  });
  await check("6 身份文件为空时安全失败", async () => {
    const dir = path.join(tempRoot, "empty-file");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "installation.json"), "", "utf8");
    await assert.rejects(() => initializeInstallationIdentity({ dataDir: dir }), /CORRUPT|invalid JSON/i);
  });
  await check("7 身份文件缺少必要字段时安全失败", async () => {
    const dir = path.join(tempRoot, "missing-fields");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "installation.json"), JSON.stringify({ version: 1, installationId: "not-a-uuid" }), "utf8");
    await assert.rejects(() => initializeInstallationIdentity({ dataDir: dir }), /CORRUPT/i);
  });
  await check("8 写入目录不可用（路径被文件占用）时明确失败", async () => {
    const blocker = path.join(tempRoot, "blocker-file");
    await writeFile(blocker, "not a directory", "utf8");
    await assert.rejects(() => initializeInstallationIdentity({ dataDir: blocker }), /ENOTDIR|EACCES|EEXIST|ENOTFOUND|EISDIR|Error/i);
  });
  await check("9&10 两个独立 Worker 同时首次初始化同一 dataDir 得到相同 installationId", async () => {
    const dir = path.join(tempRoot, "concurrent-init");
    const [a, b] = await Promise.all([runWorker(dir), runWorker(dir)]);
    assert.equal(a.ok, true, "worker A 失败: " + a.error);
    assert.equal(b.ok, true, "worker B 失败: " + b.error);
    assert.equal(a.identity.installationId, b.identity.installationId);
    assert.equal(a.identity.ownerId, b.identity.ownerId);
  });
  await check("11 并发初始化后身份文件只有一份有效记录", async () => {
    const dir = path.join(tempRoot, "concurrent-init");
    const entries = await readdir(dir);
    assert.equal(entries.filter((n) => n === "installation.json").length, 1);
    assert.equal(entries.some((n) => n.startsWith(".installation.json.lock.")), false, "不应残留活跃锁");
  });
  await check("12 不同 dataDir 得到不同 installationId", async () => {
    const idA = await initializeInstallationIdentity({ dataDir: dataDirA });
    const idB = await initializeInstallationIdentity({ dataDir: dataDirB });
    assert.notEqual(idA.installationId, idB.installationId);
  });

  const { openDatabase, closeDatabase, withTransaction } = await import("../../server/core/tx-db/database.js");
  const { insertAsset, insertOperation } = await import("../../server/core/tx-db/repository.js");
  await check("13 Repository 缺失 ownerId 时拒绝写入", async () => {
    const db = openDatabase({ databasePath: path.join(tempRoot, "repo-no.sqlite") });
    assert.throws(() => withTransaction(db, (tx) => insertAsset(tx, { assetId: "a1", storageKey: "k1" })), /invalid_owner_id/i);
    assert.throws(() => withTransaction(db, (tx) => insertOperation(tx, { operationId: "o1", operationType: "upload", status: "received" })), /invalid_owner_id/i);
    closeDatabase(db);
  });
  await check("14 Repository 显式提供有效 ownerId 时正常工作", async () => {
    const db = openDatabase({ databasePath: path.join(tempRoot, "repo-ok.sqlite") });
    const owner = "local:11111111-1111-4111-8111-111111111111";
    withTransaction(db, (tx) => insertAsset(tx, { assetId: "a1", ownerId: owner, storageKey: "k1" }));
    assert.equal(db.prepare("SELECT owner_id FROM assets WHERE asset_id='a1'").get().owner_id, owner);
    closeDatabase(db);
  });
  await check("15 无效 ownerId 被拒绝", async () => {
    const db = openDatabase({ databasePath: path.join(tempRoot, "repo-inv.sqlite") });
    for (const bad of ["installation-local", "", "   ", "no-namespace", 123, null]) {
      assert.throws(() => withTransaction(db, (tx) => insertAsset(tx, { assetId: "x" + String(bad), ownerId: bad, storageKey: "k" + String(bad) })), /invalid_owner_id/i);
    }
    closeDatabase(db);
  });
  await check("16 进程内缓存 getter 行为", async () => {
    _resetIdentityCacheForTests();
    assert.throws(() => getInstallationId(), /NOT_INITIALIZED/i);
    const dir = path.join(tempRoot, "cache-test");
    const { initializeInstallationIdentityCached } = idMod;
    await initializeInstallationIdentityCached({ dataDir: dir });
    assert.match(getInstallationId(), UUID_V4);
    assert.equal(getCurrentOwnerId(), "local:" + getInstallationId());
    assert.equal(getIdentitySnapshot().version, 1);
    _resetIdentityCacheForTests();
  });

  // ===== 陈旧锁 / 生命周期安全（16 项，覆盖任务五 1-11）=====

  await check("17 陈旧 epoch 锁（PID 死亡）+ 无身份文件可恢复创建", async () => {
    const dir = path.join(tempRoot, "stale-basic");
    const lock = await seedStaleLock(dir, 1);
    assert.ok(existsSync(lock));
    const id = await initializeInstallationIdentity({ dataDir: dir, timeoutMs: 5000 });
    assert.match(id.installationId, UUID_V4);
    assert.equal(existsSync(path.join(dir, "installation.json")), true);
  });

  await check("18 陈旧锁回收后只有一份有效身份、epoch 单调推进", async () => {
    const dir = path.join(tempRoot, "stale-basic");
    const entries = await readdir(dir);
    assert.equal(entries.filter((n) => n === "installation.json").length, 1);
    const doc = parseIdentityDocument(await readFile(path.join(dir, "installation.json"), "utf8"));
    assert.match(doc.installationId, UUID_V4);
    // 新协议不删除陈旧锁（避免竞争窗口），而是推进 epoch；验证出现更高 epoch 的锁或墓碑。
    const advanced = entries.some((n) => (n.startsWith(".installation.json.lock.") || n.startsWith(".installation.json.done."))
      && Number(n.slice(n.lastIndexOf(".") + 1)) >= 2);
    assert.equal(advanced, true, "应推进到更高 epoch: " + entries.join(","));
  });

  await check("19 多 Worker 同时处理同一陈旧锁只生成一个 installationId", async () => {
    const dir = path.join(tempRoot, "stale-two-workers");
    await seedStaleLock(dir, 1);
    const [a, b] = await Promise.all([runWorker(dir, 15000), runWorker(dir, 15000)]);
    assert.equal(a.ok, true, "worker A 失败: " + a.error);
    assert.equal(b.ok, true, "worker B 失败: " + b.error);
    assert.equal(a.identity.installationId, b.identity.installationId);
    const entries = await readdir(dir);
    assert.equal(entries.filter((n) => n === "installation.json").length, 1);
    // 陈旧锁按协议保留；只验证未出现两个不同身份（活跃状态由 epoch 保证唯一）。
  });

  await check("20 活跃锁（PID 存活）超过轮询时间也不会被误删", async () => {
    const dir = path.join(tempRoot, "active-lock");
    await mkdir(dir, { recursive: true });
    const epoch = 1, token = "active-" + "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    // 用一个确实存活的 PID（当前进程），证明「PID 存活 ⇒ 即使无身份也不回收」。
    const doc = { version: 2, epoch, token, pid: process.pid, createdAt: Date.now() };
    await writeFile(lockName(dir, epoch), JSON.stringify(doc) + "\n", "utf8");
    const r = await runWorker(dir, 1200);
    assert.equal(r.ok, false, "活跃锁无身份时 Worker 应超时失败而非回收");
    assert.match(String(r.error), /TIMEOUT/i);
    const after = JSON.parse(await readFile(lockName(dir, epoch), "utf8"));
    assert.equal(after.token, token, "活跃锁不得被回收/改名/篡改");
    assert.equal(existsSync(path.join(dir, "installation.json")), false);
  });

  await check("21 竞争回收多陈旧锁不产生两个不同 installationId", async () => {
    const dir = path.join(tempRoot, "stale-multi-race");
    await seedStaleLock(dir, 1);
    const results = await Promise.all([1, 2, 3, 4].map(() => runWorker(dir, 15000)));
    assert.ok(results.every((r) => r.ok), "所有 Worker 应成功: " + JSON.stringify(results.map((r) => r.error)));
    const ids = new Set(results.map((r) => r.identity.installationId));
    assert.equal(ids.size, 1, "只能形成一个 installationId: " + [...ids].join(","));
    assert.equal((await readdir(dir)).filter((n) => n === "installation.json").length, 1);
  });

  await check("22 已有身份快路径复用：陈旧锁存在时也直接复用已有身份", async () => {
    const dir = path.join(tempRoot, "fastpath-reuse");
    const first = await initializeInstallationIdentity({ dataDir: dir });
    await seedStaleLock(dir, 1);
    const second = await initializeInstallationIdentity({ dataDir: dir, timeoutMs: 5000 });
    assert.equal(second.installationId, first.installationId, "已有身份必须复用，不得重建");
    assert.equal((await readdir(dir)).filter((n) => n === "installation.json").length, 1);
  });

  await check("23 损坏身份明确失败：不可读身份不得被覆盖", async () => {
    const dir = path.join(tempRoot, "corrupt-identity");
    await mkdir(dir, { recursive: true });
    await mkdir(path.join(dir, "installation.json"), { recursive: true });
    await seedStaleLock(dir, 1);
    await assert.rejects(() => initializeInstallationIdentity({ dataDir: dir, timeoutMs: 2000 }), /EISDIR|CORRUPT|invalid JSON|not an object/i);
    assert.equal((await stat(path.join(dir, "installation.json"))).isDirectory(), true);
  });

  await check("24 [屏障] 锁释放与新进程获取同时发生，不得删除新锁", async () => {
    // 精确编排：worker 持有 epoch 1（PID 存活）；另一 worker 尝试初始化（应等待/超时）；
    // 随后持有者释放 epoch 1 → 墓碑；再启动初始化应成功；验证释放只作用于自己的 epoch。
    const dir = path.join(tempRoot, "barrier-release-vs-acquire");
    const c1 = await coordWorker(dir);
    try {
      const token1 = "t1-" + "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const occ = await c1.send({ cmd: "occupy", epoch: 1, token: token1, pid: process.pid, createdAt: Date.now() });
      assert.equal(occ.ok, true, "协调持有者应占据 epoch1: " + JSON.stringify(occ));
      // 并发初始化：活跃锁存在，应超时失败（不回收）。
      const r = await runWorker(dir, 1200);
      assert.equal(r.ok, false);
      assert.match(String(r.error), /TIMEOUT/i);
      assert.ok(existsSync(lockName(dir, 1)), "epoch1 活跃锁仍在");
      // 旧持有者释放自己的 epoch1。
      const rel = await c1.send({ cmd: "release", epoch: 1, token: token1 });
      assert.equal(rel.ok, true);
      assert.equal(existsSync(lockName(dir, 1)), false);
      assert.equal(existsSync(doneName(dir, 1)), true, "应留下墓碑而非直接删除");
      // 释放后重新初始化成功。
      const after = await initializeInstallationIdentity({ dataDir: dir, timeoutMs: 5000 });
      assert.match(after.installationId, UUID_V4);
    } finally { await c1.close(); }
  });

  await check("25 [屏障] 陈旧锁回收与新锁创建同时发生，不得回收新锁", async () => {
    // 精确编排：先由协调 worker 占据 epoch 2（PID 存活的新锁），同时制造陈旧 epoch 1；
    // 多个 worker 初始化时看到 maxEpoch=2 活跃 ⇒ 不得回收 epoch2，应超时。
    const dir = path.join(tempRoot, "barrier-reclaim-vs-create");
    const c1 = await coordWorker(dir);
    try {
      await seedStaleLock(dir, 1);
      const token2 = "t2-" + "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const occ = await c1.send({ cmd: "occupy", epoch: 2, token: token2, pid: process.pid, createdAt: Date.now() });
      assert.equal(occ.ok, true);
      const results = await Promise.all([runWorker(dir, 1200), runWorker(dir, 1200)]);
      assert.ok(results.every((r) => r.ok === false && /TIMEOUT/i.test(String(r.error))), "活跃 epoch2 锁不得被回收: " + JSON.stringify(results));
      const after = JSON.parse(await readFile(lockName(dir, 2), "utf8"));
      assert.equal(after.token, token2, "新锁 token 不得被改变");
      assert.equal(existsSync(path.join(dir, "installation.json")), false);
    } finally { await c1.close(); }
  });

  await check("26 [屏障] 旧持有者失去所有权后释放，不得影响新持有者", async () => {
    // 精确编排：epoch1 旧持有者 token T1；epoch2 新持有者 token T2 活跃。
    // 旧持有者执行 release（仅作用于 lock.1）；验证 lock.2 完好、身份不受影响。
    const dir = path.join(tempRoot, "barrier-stale-owner-release");
    const c1 = await coordWorker(dir);
    const c2 = await coordWorker(dir);
    try {
      const t1 = "old-" + "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
      const t2 = "new-" + "ffffffff-ffff-4fff-8fff-ffffffffffff";
      assert.equal((await c1.send({ cmd: "occupy", epoch: 1, token: t1, pid: DEAD_PID, createdAt: 1 })).ok, true);
      assert.equal((await c2.send({ cmd: "occupy", epoch: 2, token: t2, pid: process.pid, createdAt: Date.now() })).ok, true);
      // 旧持有者（epoch1）释放自己：只改 lock.1 → done.1。
      const rel = await c1.send({ cmd: "release", epoch: 1, token: t1 });
      assert.equal(rel.ok, true);
      assert.equal(existsSync(lockName(dir, 1)), false);
      assert.equal(existsSync(doneName(dir, 1)), true);
      // 新持有者 epoch2 的锁完好无损。
      const epoch2 = JSON.parse(await readFile(lockName(dir, 2), "utf8"));
      assert.equal(epoch2.token, t2, "新持有者锁不得被旧持有者的 release 影响");
    } finally { await c1.close(); await c2.close(); }
  });

  await check("27 创建锁后写 token 前模拟崩溃：不完整候选不被识别为锁，可恢复", async () => {
    const dir = path.join(tempRoot, "crash-before-token");
    await mkdir(dir, { recursive: true });
    // 模拟「只创建了 cand 私有文件、尚未 link 成锁」就崩溃：留下不完整 cand。
    await writeFile(path.join(dir, ".installation.json.cand.1.crashed"), '{"partial":true', "utf8");
    const id = await initializeInstallationIdentity({ dataDir: dir, timeoutMs: 5000 });
    assert.match(id.installationId, UUID_V4);
    // 残缺 cand 不阻碍恢复；活跃锁列表为空。
    assert.equal((await readdir(dir)).some((n) => n.startsWith(".installation.json.lock.")), false);
  });

  await check("28 回收发生真正系统错误（锁路径被目录占用）时明确失败", async () => {
    const dir = path.join(tempRoot, "reclaim-syserror");
    await mkdir(dir, { recursive: true });
    // lock.1 是一个目录 ⇒ link/typename 冲突，系统层错误。
    await mkdir(lockName(dir, 1), { recursive: true });
    await assert.rejects(
      () => initializeInstallationIdentity({ dataDir: dir, timeoutMs: 1500 }),
      /EISDIR|EEXIST|EPERM|TIMEOUT|LOCK/i
    );
    assert.equal(existsSync(path.join(dir, "installation.json")), false, "系统错误路径不得生成身份");
  });

} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n[r1b-identity] 通过 ${passed} / 失败 ${failed.length}`);
if (failed.length) {
  console.error("[r1b-identity] 失败项: " + failed.join(", "));
  process.exitCode = 1;
}
