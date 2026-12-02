// R1A 自审修复：真正并发测试用的 Worker Thread。
// 每个 worker 在自己的线程内打开独立 SQLite 连接，执行指定场景后返回结果。
// 由 server-tx-db-check.mjs 的 I2 项 spawn，全部写入独立临时目录。

import { parentPort, workerData } from "node:worker_threads";

const { dbPath, scenario, opId, ids, key } = workerData || {};
// SERVER-TX-R1B：repository 强制合法 ownerId。
const TEST_OWNER = "local:33333333-3333-4333-8333-333333333333";

try {
  const { openDatabase, closeDatabase, withTransaction } = await import("../../server/core/tx-db/database.js");
  const { insertAsset, insertOperation, getAsset } = await import("../../server/core/tx-db/repository.js");

  // 每个 worker 线程在此立即打开自己的独立连接并开始执行；
  // 主线程用 Promise.all 同时 spawn 多个 worker，天然并行（真并发，非同步调用伪装）。
  // - concurrent-init 场景：用默认 runMigration:true 初始化全新库，验证并发初始化竞态。
  // - 其余写入竞争场景：DB 由主线程在 spawn 前预初始化，worker 只打开已有库(runMigration:false)。
  const isInit = scenario === "concurrent-init";
  const db = openDatabase(isInit ? { databasePath: dbPath } : { databasePath: dbPath, runMigration: false });
  const result = { worker: scenario, ok: true, wrote: [], error: null, sawAssets: [] };

  // SQLite 并发下可能出现瞬态 readonly/busy/locked（WAL 初始化竞态），
  // 对这类瞬态错误做有界重试；UNIQUE 等语义错误不重试。
  const isTransient = (e) => /readonly|busy|locked/i.test(String(e?.message || ""));
  const withRetry = (fn, attempts = 4) => {
    for (let i = 0; i < attempts; i++) {
      try { return fn(); }
      catch (e) {
        if (!isTransient(e) || i === attempts - 1) throw e;
        const wait = 20 * (i + 1);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
      }
    }
  };

  try {
    if (scenario === "concurrent-init") {
      // 用默认 runMigration:true 打开全新数据库并正常关闭。
      // 不加重试：两个 worker 同时初始化必须都成功，任何竞态都要真实暴露。
      const version = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()?.v;
      result.sawAssets = [{ version: Number(version) }];
    } else if (scenario === "distinct-assets") {
      // 每个 worker 写自己那批不同 assetId 的记录。
      for (const id of ids) {
        withRetry(() => withTransaction(db, (tx) => insertAsset(tx, {
          assetId: id, ownerId: TEST_OWNER, role: "product",
          storageKey: "concurrent/" + id
        })));
        result.wrote.push(id);
      }
    } else if (scenario === "same-idempotency-key") {
      // 两个 worker 用相同 owner+type+key 竞争：数据库部分唯一索引只允许一个成功。
      try {
        withRetry(() => withTransaction(db, (tx) => insertOperation(tx, {
          operationId: opId, ownerId: TEST_OWNER, operationType: "upload",
          status: "received", idempotencyKey: key
        })));
        result.wrote.push(opId);
      } catch (e) {
        result.ok = false;
        result.error = /UNIQUE/i.test(String(e.message)) ? "UNIQUE_CONFLICT" : String(e.message);
      }
    } else if (scenario === "after-failure") {
      // 先制造一次事务失败（回滚），确认连接仍可用于后续写入。
      try {
        withTransaction(db, () => { throw new Error("intentional worker failure"); });
      } catch { /* 预期失败 */ }
      for (const id of ids) {
        withRetry(() => withTransaction(db, (tx) => insertAsset(tx, {
          assetId: id, ownerId: TEST_OWNER, role: "product",
          storageKey: "after-failure/" + id
        })));
        result.wrote.push(id);
      }
    } else if (scenario === "observe") {
      // 只读观察：返回当前可见的某些 assetId 是否存在（用于跨连接一致性检查）。
      for (const id of ids) result.sawAssets.push({ id, present: Boolean(getAsset(db, id)) });
    } else {
      throw new Error("unknown scenario: " + scenario);
    }
  } finally {
    closeDatabase(db);
  }

  parentPort.postMessage(result);
} catch (error) {
  parentPort.postMessage({ worker: scenario, ok: false, fatal: String(error?.stack || error) });
}
