// SERVER-TX-R1B-LOCAL-IDENTITY 专项测试。
// 全部使用独立临时目录，绝不触碰真实 dataDir 或真实素材。

import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, mkdir, readdir, utimes, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const workerScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "server-tx-r1b-identity-worker.mjs");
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

const {
  initializeInstallationIdentity, parseIdentityDocument, getInstallationId,
  getCurrentOwnerId, getIdentitySnapshot, _resetIdentityCacheForTests, STALE_LOCK_MS
} = await import("../../server/core/identity/installation-identity.js");

// 制造一个陈旧锁：写入带 token 的锁文件并把 mtime 调到阈值之前。
async function seedStaleLock(dataDir) {
  await mkdir(dataDir, { recursive: true });
  const lock = path.join(dataDir, ".installation.json.lock");
  const token = "stale-" + "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const payload = JSON.stringify({ version: 1, token, pid: 999999, createdAt: 1 });
  await writeFile(lock, payload + "\n", "utf8");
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
    }, timeoutMs + 3000);
    worker.once("message", (msg) => finish(resolve, msg));
    worker.once("error", (err) => finish(reject, err));
    worker.once("exit", (code) => {
      if (!settled) finish(reject, new Error("identity worker exited " + code + " before result"));
    });
  });
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

try {
  const dataDirA = path.join(tempRoot, "data-a");
  const dataDirB = path.join(tempRoot, "data-b");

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
    assert.equal(await readFile(file, "utf8"), before, "损坏文件不得被覆盖");
  });

  await check("6 身份文件为空时安全失败", async () => {
    const dir = path.join(tempRoot, "empty-file");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "installation.json");
    await writeFile(file, "", "utf8");
    await assert.rejects(() => initializeInstallationIdentity({ dataDir: dir }), /CORRUPT|invalid JSON/i);
  });

  await check("7 身份文件缺少必要字段时安全失败", async () => {
    const dir = path.join(tempRoot, "missing-fields");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "installation.json");
    await writeFile(file, JSON.stringify({ version: 1, installationId: "not-a-uuid" }), "utf8");
    await assert.rejects(() => initializeInstallationIdentity({ dataDir: dir }), /CORRUPT/i);
  });

  await check("8 写入目录不可用（路径被文件占用）时明确失败", async () => {
    // 用「dataDir 是一个普通文件」制造不可写目录，跨平台稳定触发 ENOTDIR/EACCES。
    const blocker = path.join(tempRoot, "blocker-file");
    await writeFile(blocker, "not a directory", "utf8");
    await assert.rejects(() => initializeInstallationIdentity({ dataDir: blocker }), /ENOTDIR|EACCES|EEXIST|ENOTFOUND|EISDIR|Error/i);
  });

  await check("9&10 两个独立 Worker 同时首次初始化同一 dataDir 得到相同 installationId", async () => {
    const dir = path.join(tempRoot, "concurrent-init");
    const [a, b] = await Promise.all([runWorker(dir), runWorker(dir)]);
    assert.equal(a.ok, true, "worker A 失败: " + a.error);
    assert.equal(b.ok, true, "worker B 失败: " + b.error);
    assert.equal(a.identity.installationId, b.identity.installationId, "两个进程必须得到同一 installationId");
    assert.equal(a.identity.ownerId, b.identity.ownerId);
  });

  await check("11 并发初始化后身份文件只有一份有效记录", async () => {
    const dir = path.join(tempRoot, "concurrent-init");
    const entries = await readdir(dir);
    const identityFiles = entries.filter((name) => name === "installation.json");
    assert.equal(identityFiles.length, 1, "身份文件应只有一份");
    const doc = parseIdentityDocument(await readFile(path.join(dir, "installation.json"), "utf8"));
    assert.match(doc.installationId, UUID_V4);
    // 不应残留 lock 文件
    assert.equal(entries.some((name) => name.includes(".lock")), false, "不应残留锁文件");
  });

  await check("12 不同 dataDir 得到不同 installationId", async () => {
    const idA = await initializeInstallationIdentity({ dataDir: dataDirA });
    const idB = await initializeInstallationIdentity({ dataDir: dataDirB });
    assert.notEqual(idA.installationId, idB.installationId);
    assert.notEqual(idA.ownerId, idB.ownerId);
  });

  // Repository 校验：用 R1A 的 DB 模块在独立临时库测试。
  const { openDatabase, closeDatabase, withTransaction } = await import("../../server/core/tx-db/database.js");
  const { insertAsset, insertOperation, insertReference } = await import("../../server/core/tx-db/repository.js");

  await check("13 Repository 缺失 ownerId 时拒绝写入", async () => {
    const dbPath = path.join(tempRoot, "repo-no-owner.sqlite");
    const db = openDatabase({ databasePath: dbPath });
    assert.throws(() => withTransaction(db, (tx) => insertAsset(tx, {
      assetId: "a1", storageKey: "k1" // 无 ownerId
    })), /invalid_owner_id/i);
    assert.throws(() => withTransaction(db, (tx) => insertOperation(tx, {
      operationId: "o1", operationType: "upload", status: "received"
    })), /invalid_owner_id/i);
    assert.throws(() => withTransaction(db, (tx) => insertReference(tx, {
      referenceId: "r1", assetId: "a1", referenceType: "draft"
    })), /invalid_owner_id/i);
    closeDatabase(db);
  });

  await check("14 Repository 显式提供有效 ownerId 时正常工作", async () => {
    const dbPath = path.join(tempRoot, "repo-ok-owner.sqlite");
    const db = openDatabase({ databasePath: dbPath });
    const owner = "local:" + "11111111-1111-4111-8111-111111111111";
    withTransaction(db, (tx) => insertAsset(tx, { assetId: "a1", ownerId: owner, storageKey: "k1" }));
    withTransaction(db, (tx) => insertOperation(tx, { operationId: "o1", ownerId: owner, operationType: "upload", status: "received" }));
    assert.equal(db.prepare("SELECT owner_id FROM assets WHERE asset_id='a1'").get().owner_id, owner);
    assert.equal(db.prepare("SELECT owner_id FROM operations WHERE operation_id='o1'").get().owner_id, owner);
    closeDatabase(db);
  });

  await check("15 无效 ownerId（固定默认值/空串/格式错）被拒绝", async () => {
    const dbPath = path.join(tempRoot, "repo-invalid-owner.sqlite");
    const db = openDatabase({ databasePath: dbPath });
    for (const bad of ["installation-local", "", "   ", "no-namespace", 123, null]) {
      assert.throws(() => withTransaction(db, (tx) => insertAsset(tx, {
        assetId: "x" + String(bad), ownerId: bad, storageKey: "k" + String(bad)
      })), /invalid_owner_id/i, "应拒绝 ownerId=" + String(bad));
    }
    closeDatabase(db);
  });

  await check("16 进程内缓存 getter 在初始化后可用，未初始化时明确报错", async () => {
    _resetIdentityCacheForTests();
    assert.throws(() => getInstallationId(), /NOT_INITIALIZED/i);
    assert.throws(() => getCurrentOwnerId(), /NOT_INITIALIZED/i);
    const dir = path.join(tempRoot, "cache-test");
    await initializeInstallationIdentityCachedForTest(dir);
    assert.match(getInstallationId(), UUID_V4);
    assert.equal(getCurrentOwnerId(), "local:" + getInstallationId());
    assert.equal(getIdentitySnapshot().version, 1);
    _resetIdentityCacheForTests();
  });

  // ===== SERVER-TX-R1B-LOCK-RECOVERY-FIX：陈旧锁回收专项 =====

  await check("17 人工制造超阈值陈旧锁，无 installation.json 时重新初始化成功", async () => {
    const dir = path.join(tempRoot, "stale-basic");
    const lock = await seedStaleLock(dir);
    assert.ok(existsSync(lock), "陈旧锁应存在");
    assert.equal(existsSync(path.join(dir, "installation.json")), false, "身份文件应不存在");
    const id = await initializeInstallationIdentity({ dataDir: dir, timeoutMs: 5000 });
    assert.match(id.installationId, UUID_V4);
    assert.equal(existsSync(path.join(dir, "installation.json")), true);
    assert.equal(existsSync(lock), false, "陈旧锁应被回收清除");
  });

  await check("18 回收陈旧锁后只生成一份有效身份文件", async () => {
    const dir = path.join(tempRoot, "stale-basic"); // 复用 17 的结果
    const entries = await readdir(dir);
    assert.equal(entries.filter((n) => n === "installation.json").length, 1);
    const doc = parseIdentityDocument(await readFile(path.join(dir, "installation.json"), "utf8"));
    assert.match(doc.installationId, UUID_V4);
    // 不应残留锁或认领残留
    assert.equal(entries.some((n) => n.includes(".lock") || n.includes(".claimed")), false,
      "不应残留锁/认领文件: " + entries.join(","));
  });

  await check("19 两个独立 Worker 同时处理同一陈旧锁，只形成一个有效身份", async () => {
    const dir = path.join(tempRoot, "stale-two-workers");
    await seedStaleLock(dir);
    const [a, b] = await Promise.all([runWorker(dir, 15000), runWorker(dir, 15000)]);
    assert.equal(a.ok, true, "worker A 失败: " + a.error);
    assert.equal(b.ok, true, "worker B 失败: " + b.error);
    assert.equal(a.identity.installationId, b.identity.installationId, "两个 Worker 必须得到同一 ID");
    const entries = await readdir(dir);
    assert.equal(entries.filter((n) => n === "installation.json").length, 1);
    assert.equal(entries.some((n) => n.includes(".lock") || n.includes(".claimed")), false,
      "不得残留锁: " + entries.join(","));
  });

  await check("20 正常活跃锁不能被其他 Worker 回收", async () => {
    const dir = path.join(tempRoot, "active-lock");
    await mkdir(dir, { recursive: true });
    const lock = path.join(dir, ".installation.json.lock");
    const activeToken = "active-" + "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await writeFile(lock, JSON.stringify({ version: 1, token: activeToken, pid: process.pid, createdAt: Date.now() }) + "\n", "utf8");
    // 活跃锁 mtime 是现在，未超阈值。短超时 Worker 不能回收它，应超时失败。
    const r = await runWorker(dir, 1200);
    assert.equal(r.ok, false, "活跃锁未生成身份时 Worker 应失败而非回收");
    assert.match(String(r.error), /TIMEOUT/i);
    // 活跃锁仍在，未被删除/改名
    const doc = JSON.parse(await readFile(lock, "utf8"));
    assert.equal(doc.token, activeToken, "活跃锁不得被回收/篡改");
    assert.equal(existsSync(path.join(dir, "installation.json")), false);
  });

  await check("21 竞争回收多个陈旧锁不产生两个不同 installationId", async () => {
    const dir = path.join(tempRoot, "stale-multi-race");
    await seedStaleLock(dir);
    const results = await Promise.all([1, 2, 3, 4].map(() => runWorker(dir, 15000)));
    assert.ok(results.every((r) => r.ok), "所有 Worker 应成功: " + JSON.stringify(results.map((r) => r.error)));
    const ids = new Set(results.map((r) => r.identity.installationId));
    assert.equal(ids.size, 1, "竞争回收只能形成一个 installationId: " + [...ids].join(","));
    const entries = await readdir(dir);
    assert.equal(entries.filter((n) => n === "installation.json").length, 1);
  });

  await check("22 陈旧锁回收后二次检查：已有身份时复用而非重建", async () => {
    const dir = path.join(tempRoot, "stale-recheck");
    // 先生成有效身份
    const first = await initializeInstallationIdentity({ dataDir: dir });
    // 制造陈旧锁（身份仍然存在）
    await seedStaleLock(dir);
    const second = await initializeInstallationIdentity({ dataDir: dir, timeoutMs: 5000 });
    assert.equal(second.installationId, first.installationId, "已有身份时必须复用，不得重建");
    // 快路径直接复用已有身份，不触碰锁文件（陈旧锁保留到真正需要初始化时才回收）。
    const entries = await readdir(dir);
    assert.equal(entries.filter((n) => n === "installation.json").length, 1, "不得重建出第二份身份");
  });

  await check("23 陈旧锁 + 身份文件不可读时明确失败，不静默生成第二个身份", async () => {
    const dir = path.join(tempRoot, "stale-reclaim-fail");
    await mkdir(dir, { recursive: true });
    // installation.json 是一个目录：读取身份时报 EISDIR/错误，明确失败而非静默覆盖。
    await mkdir(path.join(dir, "installation.json"), { recursive: true });
    const lock = await seedStaleLock(dir);
    assert.ok(existsSync(lock), "陈旧锁应存在");
    await assert.rejects(
      () => initializeInstallationIdentity({ dataDir: dir, timeoutMs: 2000 }),
      /EISDIR|INSTALLATION_IDENTITY_CORRUPT|invalid JSON|not an object/i
    );
    // 不得凭空生成一份新身份文件覆盖损坏状态
    const st = await stat(path.join(dir, "installation.json"));
    assert.equal(st.isDirectory(), true, "不得用新身份覆盖不可读的身份路径");
  });

} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}

// 辅助：初始化并写入进程缓存（避免污染其他测试的缓存状态）。
async function initializeInstallationIdentityCachedForTest(dataDir) {
  const { initializeInstallationIdentityCached } = await import("../../server/core/identity/installation-identity.js");
  return initializeInstallationIdentityCached({ dataDir });
}

console.log(`\n[r1b-identity] 通过 ${passed} / 失败 ${failed.length}`);
if (failed.length) {
  console.error("[r1b-identity] 失败项: " + failed.join(", "));
  process.exitCode = 1;
}
