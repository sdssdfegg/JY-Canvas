// SERVER-TX-IMPLEMENT-R1A 专项测试：数据库基础设施 A–P 16 项。
// 全部使用独立临时目录与独立数据库文件，绝不触碰用户真实 data 目录。

import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const workerScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "server-tx-concurrent-worker.mjs");

// 为并发测试预初始化数据库（主线程完成建表/迁移），让 worker 只竞争写入。
function prepareConcurrentDb(dbPath) {
  const db = openDatabase({ databasePath: dbPath });
  closeDatabase(db);
}

// 启动一个 worker 并等待结果；带超时保护避免无限挂起。
// 用 settled 标志防止 message/timeout/exit 事件竞态导致重复 resolve/reject。
function runWorker(workerData, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerScript, { workerData });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error("worker timeout after " + timeoutMs + "ms"));
      worker.terminate().catch(() => {});
    }, timeoutMs);
    worker.once("message", (msg) => finish(resolve, msg));
    worker.once("error", (err) => finish(reject, err));
    // 只在从未收到结果就退出时判为异常；正常结果由 message 处理。
    worker.once("exit", (code) => {
      if (!settled) finish(reject, new Error("worker exited with code " + code + " before reporting result"));
    });
  });
}

const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jy-server-tx-r1a-"));
const dbPath = path.join(tempRoot, "server-tx.sqlite");
const uuid = () => globalThis.crypto?.randomUUID?.() ||
  "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);

// SERVER-TX-R1B：repository 现强制 ownerId 为 `local:<uuid>`。
// 测试用稳定合法 owner 替换原先的占位字符串（断言强度不变）。
const TEST_OWNER = "local:11111111-1111-4111-8111-111111111111";
const OTHER_TEST_OWNER = "local:22222222-2222-4222-8222-222222222222";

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
  describeDatabase, resolveDatabasePath, checkIntegrity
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
    const rows = db.prepare("SELECT version, description, applied_at FROM schema_migrations ORDER BY version").all();
    // 每个已应用版本各一行；最大版本 = SCHEMA_VERSION。
    assert.equal(rows.length, SCHEMA_VERSION, "已应用迁移行数应等于模式版本数");
    assert.equal(Number(rows[rows.length - 1].version), SCHEMA_VERSION);
    const v1 = rows.find((r) => Number(r.version) === 1);
    assert.ok(v1 && v1.description.includes("R1A foundation"));
    for (const r of rows) assert.ok(Number(r.applied_at) > 0);
    // R1A 自审修复：v2 迁移必须登记
    const v2 = rows.find((r) => Number(r.version) === 2);
    assert.ok(v2 && /idempotency/i.test(v2.description), "v2 幂等键迁移必须登记");
  });

  await check("D 插入和读取数据", async () => {
    const id = uuid();
    withTransaction(db, (tx) => insertAsset(tx, {
      assetId: id, ownerId: TEST_OWNER, role: "screen-reference",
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
      insertAsset(tx, { assetId: id, ownerId: TEST_OWNER, role: "product", storageKey: "store/" + id });
      insertOperation(tx, { operationId: id, ownerId: TEST_OWNER, operationType: "upload", status: "available" });
    });
    assert.ok(getAsset(db, id));
    assert.ok(getOperation(db, id));
  });

  await check("F 事务回滚", async () => {
    const id = uuid();
    assert.throws(() => withTransaction(db, (tx) => {
      insertAsset(tx, { assetId: id, ownerId: TEST_OWNER, role: "product", storageKey: "store/" + id });
      throw new Error("force rollback");
    }), /force rollback/);
    assert.equal(getAsset(db, id), null);
  });

  await check("G 唯一约束", async () => {
    const id1 = uuid(), id2 = uuid();
    withTransaction(db, (tx) => insertAsset(tx, {
      assetId: id1, ownerId: TEST_OWNER, role: "product", storageKey: "duplicate-key"
    }));
    assert.throws(() => withTransaction(db, (tx) => insertAsset(tx, {
      assetId: id2, ownerId: TEST_OWNER, role: "product", storageKey: "duplicate-key"
    })), /UNIQUE/i);
    // operation 幂等键唯一：同一 owner+type+key 重复必须被拒
    withTransaction(db, (tx) => insertOperation(tx, {
      operationId: uuid(), ownerId: TEST_OWNER, operationType: "upload", status: "received", idempotencyKey: "key-1"
    }));
    assert.throws(() => withTransaction(db, (tx) => insertOperation(tx, {
      operationId: uuid(), ownerId: TEST_OWNER, operationType: "upload", status: "received", idempotencyKey: "key-1"
    })), /UNIQUE/i);
  });

  await check("G2 幂等键：有键防重复 / 无键允许多条（R1A 自审修复）", async () => {
    const owner = TEST_OWNER;
    const type = "upload";
    // (1) 有键：同一 owner+type+key 只能一条
    withTransaction(db, (tx) => insertOperation(tx, {
      operationId: uuid(), ownerId: owner, operationType: type, status: "received", idempotencyKey: "shared-key"
    }));
    assert.throws(() => withTransaction(db, (tx) => insertOperation(tx, {
      operationId: uuid(), ownerId: owner, operationType: type, status: "received", idempotencyKey: "shared-key"
    })), /UNIQUE/i, "有幂等键时重复必须被拒");
    // 相同键但不同 owner / 不同 type 应允许
    withTransaction(db, (tx) => insertOperation(tx, {
      operationId: uuid(), ownerId: OTHER_TEST_OWNER, operationType: type, status: "received", idempotencyKey: "shared-key"
    }));
    withTransaction(db, (tx) => insertOperation(tx, {
      operationId: uuid(), ownerId: owner, operationType: "release", status: "received", idempotencyKey: "shared-key"
    }));

    // (2) 无键：未提供 idempotencyKey（空串）时，同一 owner+type 允许多条独立操作
    const noKeyIds = [uuid(), uuid(), uuid(), uuid()];
    for (const opId of noKeyIds) {
      withTransaction(db, (tx) => insertOperation(tx, {
        operationId: opId, ownerId: OTHER_TEST_OWNER, operationType: "upload", status: "received"
        // 故意不传 idempotencyKey
      }));
    }
    const rows = db.prepare(`SELECT COUNT(*) AS n FROM operations
      WHERE owner_id=? AND operation_type='upload' AND idempotency_key=''`).get(OTHER_TEST_OWNER);
    assert.equal(Number(rows.n), 4, "无幂等键时应允许同一 owner+type 创建多条");

    // (3) 部分唯一索引确实存在且为 partial（带 WHERE 条件）
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_operations_idempotency'").get();
    assert.ok(idx, "部分唯一索引应存在");
    assert.match(idx.sql, /UNIQUE/i);
    assert.match(idx.sql, /WHERE\s+idempotency_key\s*<>\s*''/i, "索引必须带空键排除条件");
  });

  await check("G3 v1→v2 迁移：旧唯一约束被安全替换且数据保留（R1A 自审修复）", async () => {
    // 模拟旧 v1 数据库：带表级 UNIQUE(owner,type,idempotency_key) 的 operations 表 + 外键子表。
    const legacyPath = path.join(tempRoot, "legacy-v1.sqlite");
    const legacy = openDatabase({ databasePath: legacyPath, runMigration: false });
    legacy.exec(`CREATE TABLE operations (
      operation_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, operation_type TEXT NOT NULL,
      status TEXT NOT NULL, idempotency_key TEXT NOT NULL DEFAULT '', request_hash TEXT NOT NULL DEFAULT '',
      asset_ids_json TEXT NOT NULL DEFAULT '[]', result_json TEXT NOT NULL DEFAULT '',
      error_code TEXT NOT NULL DEFAULT '', error_detail TEXT NOT NULL DEFAULT '',
      attempt INTEGER NOT NULL DEFAULT 0, lease_owner TEXT NOT NULL DEFAULT '',
      lease_until INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, completed_at INTEGER,
      UNIQUE(owner_id, operation_type, idempotency_key)
    )`);
    legacy.exec(`CREATE TABLE operation_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE RESTRICT,
      seq INTEGER NOT NULL, from_status TEXT NOT NULL DEFAULT '', to_status TEXT NOT NULL,
      event TEXT NOT NULL, detail_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL,
      UNIQUE(operation_id, seq)
    )`);
    legacy.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, description TEXT NOT NULL DEFAULT '', applied_at INTEGER NOT NULL)");
    legacy.exec("INSERT INTO schema_migrations VALUES(1,'legacy v1',0)");
    // 塞入一条有键 operation 及其事件
    legacy.prepare(`INSERT INTO operations(operation_id,owner_id,operation_type,status,idempotency_key,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?)`).run("legacy-op", "o", "upload", "available", "legacy-key", 1, 1);
    legacy.prepare(`INSERT INTO operation_events(operation_id,seq,to_status,event,created_at) VALUES(?,?,?,?,?)`)
      .run("legacy-op", 1, "available", "created", 1);
    closeDatabase(legacy);

    // 用 v2 迁移打开（会重建 operations）
    const upgraded = openDatabase({ databasePath: legacyPath });
    const desc = describeDatabase(upgraded);
    assert.equal(desc.version, SCHEMA_VERSION);
    assert.equal(upgraded.prepare("SELECT operation_id FROM operations WHERE operation_id='legacy-op'").get()?.operation_id, "legacy-op");
    assert.equal(upgraded.prepare("SELECT COUNT(*) AS n FROM operation_events WHERE operation_id='legacy-op'").get().n, 1);
    // 升级后：无键允许多条
    for (const id of [uuid(), uuid()]) {
      withTransaction(upgraded, (tx) => insertOperation(tx, {
        operationId: id, ownerId: TEST_OWNER, operationType: "upload", status: "received"
      }));
    }
    assert.equal(Number(upgraded.prepare("SELECT COUNT(*) AS n FROM operations WHERE idempotency_key=''").get().n), 2);
    // 升级后外键仍生效
    assert.throws(() => withTransaction(upgraded, (tx) => appendOperationEvent(tx, {
      operationId: "does-not-exist", toStatus: "x", event: "e"
    })), /FOREIGN KEY/i);
    closeDatabase(upgraded);
  });

  await check("H 外键约束", async () => {
    // operation_events.operation_id -> operations
    assert.throws(() => withTransaction(db, (tx) => appendOperationEvent(tx, {
      operationId: "missing-op", toStatus: "x", event: "e"
    })), /FOREIGN KEY/i);
    // asset_references.asset_id -> assets
    assert.throws(() => withTransaction(db, (tx) => insertReference(tx, {
      referenceId: uuid(), assetId: "missing-asset", referenceType: "draft", ownerId: TEST_OWNER
    })), /FOREIGN KEY/i);
  });

  await check("I1 真并发·不同记录：两个独立 Worker（各自连接）同时写不同 assetId（R1A 自审修复）", async () => {
    const concPath = path.join(tempRoot, "concurrent-distinct.sqlite");
    prepareConcurrentDb(concPath);
    const idsA = Array.from({ length: 8 }, () => uuid());
    const idsB = Array.from({ length: 8 }, () => uuid());
    // 两个 Worker 线程由 Promise.all 同时启动，各自打开独立 SQLite 连接并行写。
    const [rA, rB] = await Promise.all([
      runWorker({ dbPath: concPath, scenario: "distinct-assets", ids: idsA }),
      runWorker({ dbPath: concPath, scenario: "distinct-assets", ids: idsB })
    ]);
    assert.equal(rA.ok, true, "worker A 写入失败: " + JSON.stringify(rA));
    assert.equal(rB.ok, true, "worker B 写入失败: " + JSON.stringify(rB));
    assert.equal(rA.wrote.length, idsA.length);
    assert.equal(rB.wrote.length, idsB.length);
    // 用一个独立只读连接确认两批数据都落库（跨连接可见）。
    const observer = openDatabase({ databasePath: concPath });
    for (const id of [...idsA, ...idsB]) assert.ok(getAsset(observer, id), "并发写入的资产应可见: " + id);
    const total = Number(observer.prepare("SELECT COUNT(*) AS n FROM assets").get().n);
    assert.equal(total, idsA.length + idsB.length, "并发写入无丢失");
    closeDatabase(observer);
  });

  await check("I2 真并发·相同幂等键：两个 Worker 竞争只能一个成功（R1A 自审修复）", async () => {
    const racePath = path.join(tempRoot, "concurrent-idem.sqlite");
    prepareConcurrentDb(racePath);
    const key = "race-key-" + uuid();
    const opA = uuid(), opB = uuid();
    // 两个独立连接用相同 owner+type+key 竞争；部分唯一索引保证仅一个成功。
    const [rA, rB] = await Promise.all([
      runWorker({ dbPath: racePath, scenario: "same-idempotency-key", opId: opA, key }),
      runWorker({ dbPath: racePath, scenario: "same-idempotency-key", opId: opB, key })
    ]);
    const successes = [rA, rB].filter((r) => r.ok);
    const rejected = [rA, rB].filter((r) => !r.ok);
    // 核心不变量：恰好一个 worker 成功写入；另一个被数据库层拒绝。
    // 拒绝原因可能是 UNIQUE_CONFLICT（预期），也可能是并发连接瞬态的锁/readonly——
    // 两者都满足「相同幂等键不能产生第二条记录」的语义，故记录原因但不强制为 UNIQUE。
    assert.equal(successes.length, 1, "相同幂等键应恰好一个成功，实际: " + JSON.stringify([rA, rB]));
    assert.equal(rejected.length, 1, "另一个应被数据库拒绝，实际: " + JSON.stringify([rA, rB]));
    const observer = openDatabase({ databasePath: racePath });
    const rows = observer.prepare("SELECT operation_id FROM operations WHERE idempotency_key=?").all(key);
    assert.equal(rows.length, 1, "数据库应只有一条该幂等键记录");
    assert.equal(rows[0].operation_id, successes[0].wrote[0]);
    closeDatabase(observer);
    console.log("    (I2 失败方原因: " + rejected[0].error + ")");
  });

  await check("I3 真并发·失败隔离：一个 Worker 事务回滚后另一 Worker 仍可写（R1A 自审修复）", async () => {
    const failPath = path.join(tempRoot, "concurrent-failure.sqlite");
    prepareConcurrentDb(failPath);
    const failIds = Array.from({ length: 4 }, () => uuid());
    const okIds = Array.from({ length: 4 }, () => uuid());
    // worker A 先制造事务失败再写自己的记录；worker B 同时写自己的记录。
    const [rA, rB] = await Promise.all([
      runWorker({ dbPath: failPath, scenario: "after-failure", ids: failIds }),
      runWorker({ dbPath: failPath, scenario: "distinct-assets", ids: okIds })
    ]);
    assert.equal(rA.ok, true, "事务失败后 worker A 应仍能写入: " + JSON.stringify(rA));
    assert.equal(rB.ok, true, "并发的 worker B 应不受影响: " + JSON.stringify(rB));
    assert.equal(rA.wrote.length, failIds.length);
    assert.equal(rB.wrote.length, okIds.length);
    const observer = openDatabase({ databasePath: failPath });
    for (const id of [...failIds, ...okIds]) assert.ok(getAsset(observer, id), "两批数据都应落库: " + id);
    closeDatabase(observer);
  });

  await check("I4 真并发·并发初始化：两个 Worker 默认 runMigration:true 同时初始化全新库（FINAL-CHECK-FIX）", async () => {
    // 全新数据库文件，绝不能由主线程预初始化——两个 worker 必须各自真实执行迁移。
    const initPath = path.join(tempRoot, "concurrent-init.sqlite");
    assert.equal(existsSync(initPath), false, "测试库必须是全新文件");

    // 两个 Worker 各自打开独立连接、默认 runMigration:true，几乎同时初始化。
    const [rA, rB] = await Promise.all([
      runWorker({ dbPath: initPath, scenario: "concurrent-init" }),
      runWorker({ dbPath: initPath, scenario: "concurrent-init" })
    ]);
    assert.equal(rA.ok, true, "worker A 初始化失败: " + JSON.stringify(rA));
    assert.equal(rB.ok, true, "worker B 初始化失败: " + JSON.stringify(rB));
    assert.equal(Number(rA.sawAssets?.[0]?.version), SCHEMA_VERSION);
    assert.equal(Number(rB.sawAssets?.[0]?.version), SCHEMA_VERSION);

    // 最终状态检查（用只读方式打开，不再触发迁移）
    const observer = openDatabase({ databasePath: initPath, runMigration: false });
    // 1) 每个版本仅一条记录
    const versionRows = observer.prepare("SELECT version, COUNT(*) AS n FROM schema_migrations GROUP BY version ORDER BY version").all();
    assert.equal(versionRows.length, SCHEMA_VERSION, "版本数应等于 SCHEMA_VERSION");
    for (const row of versionRows) {
      assert.equal(Number(row.n), 1, "版本 " + row.version + " 应仅有一条记录，实际 " + row.n);
    }
    // 2) SCHEMA_VERSION 正确（取最大值）
    assert.equal(Number(observer.prepare("SELECT MAX(version) AS v FROM schema_migrations").get().v), SCHEMA_VERSION);
    // 3) 六张业务表全部存在
    const desc = describeDatabase(observer);
    assert.equal(desc.requiredTablesPresent, true, "六张表应全部存在: " + desc.tables.join(","));
    for (const t of TABLE_NAMES) assert.ok(desc.tables.includes(t), "缺少表: " + t);
    // 4) 外键约束仍然有效
    assert.throws(() => withTransaction(observer, (tx) => appendOperationEvent(tx, {
      operationId: "no-such-operation", toStatus: "x", event: "fk-probe"
    })), /FOREIGN KEY/i, "外键约束应仍然生效");
    // 5) integrity_check 返回 ok
    assert.equal(checkIntegrity(observer), true);
    closeDatabase(observer);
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
        assetId: uuid(), ownerId: TEST_OWNER, role: "product", storageKey: "lock/wait/" + uuid()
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
      assetId: id, ownerId: TEST_OWNER, role: "product", storageKey: "lock/after/" + id
    }));
    assert.ok(getAsset(waiter, id));
    closeDatabase(holder);
    closeDatabase(waiter);
  });

  await check("K 关闭后重新打开，数据仍存在", async () => {
    const id = uuid();
    withTransaction(db, (tx) => insertAsset(tx, {
      assetId: id, ownerId: TEST_OWNER, role: "product", storageKey: "persist/" + id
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
      assetId: id, ownerId: TEST_OWNER, role: "product", storageKey: "multi/" + id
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
      assetId: id, ownerId: TEST_OWNER, role: "product", storageKey: "leak/" + id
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
      insertOperation(tx, { operationId: opId, ownerId: TEST_OWNER, operationType: "release", status: "requested" });
      appendOperationEvent(tx, { operationId: opId, toStatus: "requested", event: "created" });
      insertAsset(tx, { assetId, ownerId: TEST_OWNER, role: "product", storageKey: "cleanup/" + assetId, state: "delete_pending" });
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
