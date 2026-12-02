// SERVER-TX-R1B-LOCAL-IDENTITY 专项测试。
// 全部使用独立临时目录，绝不触碰真实 dataDir 或真实素材。

import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, mkdir, readdir } from "node:fs/promises";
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
  getCurrentOwnerId, getIdentitySnapshot, _resetIdentityCacheForTests
} = await import("../../server/core/identity/installation-identity.js");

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
