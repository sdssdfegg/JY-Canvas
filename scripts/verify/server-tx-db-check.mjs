// SERVER-TX-IMPLEMENT-R1A 专项测试：数据库基础设施 A–P 16 项。
// 全部使用独立临时目录与独立数据库文件，绝不触碰用户真实 data 目录。

import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jy-server-tx-r1a-"));
const dbPath = path.join(tempRoot, "server-tx.sqlite");
const uuid = () => globalThis.crypto?.randomUUID?.() ||
  "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);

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
  openDatabase, closeDatabase, withTransaction,
  describeDatabase, resolveDatabasePath
} = await import("../../server/core/tx-db/database.js");
const {
  insertAsset, getAsset, updateAssetState,
  insertOperation, getOperation, appendOperationEvent, listOperationEvents,
  insertReference,
  insertCleanupJob, getCleanupJob, claimCleanupJob
} = await import("../../server/core/tx-db/repository.js");
const { SCHEMA_VERSION, TABLE_NAMES } = await import("../../server/core/tx-db/schema.js");

try {
  // A. 首次初始化成功
  await check("A 首次初始化成功", async () => {
    const opened = openDatabase({ databasePath: dbPath });
    const desc = describeDatabase(opened);
    assert.equal(desc.version, SCHEMA_VERSION);
    assert.equal(desc.requiredTablesPresent, true);
    for (const t of TABLE_NAMES) assert.ok(desc.tables.includes(t), t);
    closeDatabase(opened);
  });

  let db = openDatabase({ databasePath: dbPath });

  await check("B 重复初始化安全", async () => {
    const again = openDatabase({ databasePath: dbPath });
    const desc = describeDatabase(again);
    assert.equal(desc.version, SCHEMA_VERSION);
    const rows = again.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = ?").get(SCHEMA_VERSION);
    assert.equal(Number(rows.n), 1);
    closeDatabase(again);
  });

  await check("C 数据库版本记录正确", async () => {
    const row = db.prepare("SELECT version, description, applied_at FROM schema_migrations ORDER BY version").all();
    assert.equal(row.length, SCHEMA_VERSION);
    assert.equal(Number(row[0].version), SCHEMA_VERSION);
    assert.ok(row[0].description.includes("R1A foundation"));
    assert.ok(Number(row[0].applied_at) > 0);
  });

  await check("D 插入和读取数据", async () => {
    const id = uuid();
    withTransaction(db, (tx) => insertAsset(tx, {
      assetId: id, ownerId: "test-owner", role: "screen-reference",
      storageKey: "store/" + id + ".png", mimeType: "image/png", sizeBytes: 10, sha256: "abc",
      state: "available", fileState: "final"
    }));
    const got = getAsset(db, id);
    assert.equal(got.asset_id, id);
    assert.equal(got.role, "screen-reference");
    assert.equal(got.state, "available");
    assert.equal(got.revision, 1);
  });

  await check("E 事务提交", async () => {
    const id = uuid();
    withTransaction(db, (tx) => {
      insertAsset(tx, { assetId: id, ownerId: "o", role: "product", storageKey: "store/" + id });
      insertOperation(tx, { operationId: id, ownerId: "o", operationType: "upload", status: "available" });
    });
    assert.ok(getAsset(db, id));
    assert.ok(getOperation(db, id));
  });

  await check("F 事务回滚", async () => {
    const id = uuid();
    assert.throws(() => withTransaction(db, (tx) => {
      insertAsset(tx, { assetId: id, ownerId: "o", role: "product", storageKey: "store/" + id });
      throw new Error("force rollback");
    }), /force rollback/);
    assert.equal(getAsset(db, id), null);
  });

  await check("G 唯一约束", async () => {
    const id1 = uuid(), id2 = uuid();
    withTransaction(db, (tx) => insertAsset(tx, {
      assetId: id1, ownerId: "o", role: "product", storageKey: "duplicate-key"
    }));
    assert.throws(() => withTransaction(db, (tx) => insertAsset(tx, {
      assetId: id2, ownerId: "o", role: "product", storageKey: "duplicate-key"
    })), /UNIQUE/i);
    // operation 幂等键唯一
    withTransaction(db, (tx) => insertOperation(tx, {
      operationId: uuid(), ownerId: "o", operationType: "upload", status: "received", idempotencyKey: "key-1"
    }));
    assert.throws(() => withTransaction(db, (tx) => insertOperation(tx, {
      operationId: uuid(), ownerId: "o", operationType: "upload", status: "received", idempotencyKey: "key-1"
    })), /UNIQUE/i);
  });

  await check("H 外键约束", async () => {
    // operation_events.operation_id -> operations
    assert.throws(() => withTransaction(db, (tx) => appendOperationEvent(tx, {
      operationId: "missing-op", toStatus: "x", event: "e"
    })), /FOREIGN KEY/i);
    // asset_references.asset_id -> assets
    assert.throws(() => withTransaction(db, (tx) => insertReference(tx, {
      referenceId: uuid(), assetId: "missing-asset", referenceType: "draft"
    })), /FOREIGN KEY/i);
  });

  await check("I 并发写入", async () => {
    const db2 = openDatabase({ databasePath: dbPath });
    const ids = Array.from({ length: 10 }, () => uuid());
    const results = await Promise.allSettled(ids.map((id) => new Promise((resolve, reject) => {
      try {
        withTransaction(db, (tx) => insertAsset(tx, {
          assetId: id, ownerId: "o", role: "product", storageKey: "concurrent/" + id
        }));
        resolve(id);
      } catch (e) { reject(e); }
    })));
    const db2Results = ids.slice(5).map((id) => {
      try {
        withTransaction(db2, (tx) => {
          const existing = getAsset(tx, id);
          if (!existing) insertAsset(tx, {
            assetId: id, ownerId: "o", role: "product", storageKey: "concurrent/" + id
          });
        });
        return "ok";
      } catch (e) { return e.message; }
    });
    assert.ok(results.some((r) => r.status === "fulfilled"));
    assert.ok(db2Results.every((r) => r === "ok" || /UNIQUE/i.test(r)));
    for (const id of ids) assert.ok(getAsset(db, id), id);
    closeDatabase(db2);
  });

  await check("J 锁等待与超时", async () => {
    // 用独立临时 DB，避免影响主库。
    const lockPath = path.join(tempRoot, "lock.sqlite");
    const holder = openDatabase({ databasePath: lockPath });
    const waiter = openDatabase({ databasePath: lockPath });

    // busy_timeout 必须已设置（PRAGMA 生效）。
    assert.equal(Number(holder.prepare("PRAGMA busy_timeout").get().timeout), 5000);

    // 连接1持写锁；连接2的写因同进程同步阻塞无法在同 tick 等到释放，
    // 但必须「等待一段可观测时间」后才报 locked，证明 busy_timeout 生效而非立即失败。
    holder.exec("BEGIN IMMEDIATE");
    holder.prepare("INSERT INTO assets(asset_id, owner_id, role, storage_key, created_at, updated_at) VALUES(?,?,?,?,?,?)")
      .run(uuid(), "o", "product", "lock/hold/" + uuid(), Date.now(), Date.now());
    const start = Date.now();
    let lockedError = null;
    try {
      withTransaction(waiter, (tx) => insertAsset(tx, {
        assetId: uuid(), ownerId: "o", role: "product", storageKey: "lock/wait/" + uuid()
      }));
    } catch (e) {
      lockedError = e;
    }
    const elapsed = Date.now() - start;
    assert.ok(lockedError, "持锁期间第二个连接的写应失败");
    assert.match(String(lockedError.message), /locked|busy/i);
    assert.ok(elapsed >= 3000, `应经过 busy_timeout 等待（约5s）后才失败，实际 ${elapsed}ms`);

    // 释放锁后，等待方连接可正常写入（资源未泄漏）。
    holder.exec("COMMIT");
    const id = uuid();
    withTransaction(waiter, (tx) => insertAsset(tx, {
      assetId: id, ownerId: "o", role: "product", storageKey: "lock/after/" + id
    }));
    assert.ok(getAsset(waiter, id));
    closeDatabase(holder);
    closeDatabase(waiter);
  });

  await check("K 关闭后重新打开，数据仍存在", async () => {
    const id = uuid();
    withTransaction(db, (tx) => insertAsset(tx, {
      assetId: id, ownerId: "o", role: "product", storageKey: "persist/" + id
    }));
    closeDatabase(db);
    const reopened = openDatabase({ databasePath: dbPath });
    assert.ok(getAsset(reopened, id));
    closeDatabase(reopened);
    db = openDatabase({ databasePath: dbPath });
  });

  await check("L 数据库文件位置正确", async () => {
    assert.equal(resolveDatabasePath(dbPath), path.resolve(dbPath));
    assert.equal(existsSync(dbPath), true);
    // 生产默认路径来自 app-paths dataDir，不是源码目录
    const defaultPath = resolveDatabasePath();
    assert.match(defaultPath, /[\\/]data[\\/]server-tx\.sqlite$/);
    assert.ok(!defaultPath.includes(path.join("src")));
  });

  await check("M 损坏数据库安全失败，原文件不被自动删除", async () => {
    const corruptPath = path.join(tempRoot, "corrupt.sqlite");
    await writeFile(corruptPath, "this is not a sqlite database");
    const before = await readFile(corruptPath, "utf8");
    assert.throws(() => openDatabase({ databasePath: corruptPath }), /SERVER_TX_DB_CORRUPT|not a database/i);
    const after = await readFile(corruptPath, "utf8");
    assert.equal(after, before); // 原文件未被覆盖
  });

  await check("N 迁移重复执行安全", async () => {
    const before = db.prepare("SELECT COUNT(*) AS n FROM assets").get().n;
    // 重复 migrate 不改变数据与版本
    const { migrate } = await import("../../server/core/tx-db/database.js");
    const v = migrate(db);
    assert.equal(v, SCHEMA_VERSION);
    const after = db.prepare("SELECT COUNT(*) AS n FROM assets").get().n;
    assert.equal(Number(after), Number(before));
  });

  await check("O 多连接场景下数据一致性", async () => {
    const db2 = openDatabase({ databasePath: dbPath });
    const db3 = openDatabase({ databasePath: dbPath });
    const id = uuid();
    withTransaction(db, (tx) => insertAsset(tx, {
      assetId: id, ownerId: "o", role: "product", storageKey: "multi/" + id
    }));
    assert.ok(getAsset(db2, id));
    assert.ok(getAsset(db3, id));
    const updated = updateAssetState(db2, id, "delete_pending");
    assert.equal(updated.state, "delete_pending");
    assert.equal(getAsset(db3, id).state, "delete_pending");
    closeDatabase(db2);
    closeDatabase(db3);
  });

  await check("P 连接异常后的资源释放", async () => {
    const leakPath = path.join(tempRoot, "leak.sqlite");
    const leakDb = openDatabase({ databasePath: leakPath });
    assert.throws(() => withTransaction(leakDb, () => { throw new Error("boom"); }), /boom/);
    // 回滚后连接仍可用
    const id = uuid();
    withTransaction(leakDb, (tx) => insertAsset(tx, {
      assetId: id, ownerId: "o", role: "product", storageKey: "leak/" + id
    }));
    assert.ok(getAsset(leakDb, id));
    assert.equal(closeDatabase(leakDb), true);
    assert.doesNotThrow(() => closeDatabase(null));
    // 关闭后可重新打开（无残留锁）
    const reopened = openDatabase({ databasePath: leakPath });
    assert.ok(getAsset(reopened, id));
    closeDatabase(reopened);
  });

  // 额外：事件与清理账本基础能力（R1A 配套，不计入 A-P 但需可用）
  await check("附加 operation_events 与 cleanup_jobs 基础链路", async () => {
    const opId = uuid(), assetId = uuid(), jobId = uuid();
    withTransaction(db, (tx) => {
      insertOperation(tx, { operationId: opId, ownerId: "o", operationType: "release", status: "requested" });
      appendOperationEvent(tx, { operationId: opId, toStatus: "requested", event: "created" });
      insertAsset(tx, { assetId, ownerId: "o", role: "product", storageKey: "cleanup/" + assetId, state: "delete_pending" });
      insertCleanupJob(tx, { jobId, assetId, operationId: opId, storageKey: "cleanup/" + assetId });
    });
    assert.equal(listOperationEvents(db, opId).length, 1);
    assert.ok(getCleanupJob(db, jobId));
    assert.equal(claimCleanupJob(db, { jobId, leaseOwner: "worker-1", leaseUntil: Date.now() + 1000 }), true);
    assert.equal(claimCleanupJob(db, { jobId, leaseOwner: "worker-2", leaseUntil: Date.now() + 1000 }), false);
  });

  closeDatabase(db);
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n[server-tx-db] 通过 ${passed} / 失败 ${failed.length}`);
if (failed.length) {
  console.error("[server-tx-db] 失败项: " + failed.join(", "));
  process.exitCode = 1;
}
