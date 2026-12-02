// 服务端资产事务基础设施 —— 数据库连接、迁移与事务封装。
//
// 驱动：Node 内置 node:sqlite（DatabaseSync）。稳定性现状见 docs/ai-tryon/SERVER-TX-R0-IMPLEMENTATION.md。
// 数据库路径：只来自 app-paths 的 dataDir，绝不写源码目录 / 临时构建目录 / 只读安装目录。
// 数据库损坏时安全失败：抛错且不自动删除、覆盖或重建原数据库文件。

import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { dataDir } from "../app-paths.js";
import { MIGRATIONS, SCHEMA_VERSION, getSchemaVersion, TABLE_NAMES } from "./schema.js";

export const DATABASE_FILENAME = "server-tx.sqlite";

// 允许注入 databasePath 供测试使用临时目录；生产路径恒为 dataDir。
export function resolveDatabasePath(databasePath) {
  if (databasePath) return path.resolve(databasePath);
  return path.join(dataDir, DATABASE_FILENAME);
}

// 打开连接并应用 PRAGMA。PRAGMA foreign_keys 必须每连接设置。
// busy_timeout 让多连接写入等待而非立即 SQLITE_BUSY。
function openRaw(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  // WAL 只在真实文件数据库生效；:memory: 会自动回落 delete 模式，不报错。
  try {
    db.exec("PRAGMA journal_mode = WAL");
  } catch {
    // 只读 / 特殊文件系统上设置失败不应阻止打开，迁移阶段会给出明确错误。
  }
  return db;
}

// integrity_check 在打开后运行；损坏时抛错且绝不删除文件。
export function checkIntegrity(db) {
  const row = db.prepare("PRAGMA integrity_check").get();
  const result = String(row?.integrity_check || "");
  if (result !== "ok") {
    throw new Error("SERVER_TX_DB_CORRUPT: " + result);
  }
  return true;
}

// 迁移：逐版本在单个事务内执行；已应用版本跳过（幂等）。
// 需要重建被外键引用的表时（foreignKeysOff），在事务「外」临时关闭外键——
// SQLite 不允许在事务内切换 foreign_keys，且 DROP 被引用的父表会触发 FK 失败。
// 重建后恢复外键，确保后续写入仍受约束保护。
export function migrate(db) {
  // 事务外预读仅用于判断是否需要关闭外键（PRAGMA 不能在事务内切换）。
  // 注意：此视图可能过期（其它连接并发初始化），不能作为迁移决策依据。
  const readApplied = () => {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
    return new Set(row
      ? db.prepare("SELECT version FROM schema_migrations").all().map((r) => Number(r.version))
      : []);
  };
  const preApriori = readApplied();
  const needsFkOff = MIGRATIONS.some((m) => m.foreignKeysOff && !preApriori.has(m.version));

  if (needsFkOff) db.exec("PRAGMA foreign_keys = OFF");
  try {
    // BEGIN IMMEDIATE 获取写锁；事务内重新读取已应用版本作为权威决策依据，
    // 避免多连接并发初始化时都认为迁移未执行而重复插入（真并发测试发现的竞态）。
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version      INTEGER PRIMARY KEY,
        description  TEXT    NOT NULL DEFAULT '',
        applied_at   INTEGER NOT NULL
      )`);
      const appliedInTx = readApplied();
      for (const migration of MIGRATIONS) {
        if (appliedInTx.has(migration.version)) continue;
        for (const statement of migration.statements) db.exec(statement);
        db.prepare("INSERT INTO schema_migrations(version, description, applied_at) VALUES(?, ?, ?)")
          .run(migration.version, migration.description, Date.now());
      }
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* 回滚失败不得掩盖原始错误 */ }
      throw error;
    }
  } finally {
    if (needsFkOff) db.exec("PRAGMA foreign_keys = ON");
  }
  return getSchemaVersion(db);
}

// 重复初始化安全：多次调用不会产生重复表、重复迁移行或数据损失。
export function openDatabase({ databasePath, runMigration = true, integrityCheck = true } = {}) {
  const filePath = resolveDatabasePath(databasePath);
  const db = openRaw(filePath);
  try {
    if (integrityCheck) checkIntegrity(db);
    if (runMigration) migrate(db);
    return db;
  } catch (error) {
    try { db.close(); } catch { /* 关闭失败不得掩盖原始错误 */ }
    throw error;
  }
}

// 事务辅助：fn(db) 在 BEGIN IMMEDIATE 内执行；成功 COMMIT，抛错 ROLLBACK。
// 写事务保持短小，不跨大文件 IO 或模型调用（R0 §8）。
export function withTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 回滚失败不得掩盖原始错误 */ }
    throw error;
  }
}

export function closeDatabase(db) {
  if (!db) return false;
  db.close();
  return true;
}

// 只读诊断：返回表清单与版本，不修改任何数据。
export function describeDatabase(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all().map((row) => row.name);
  return {
    version: getSchemaVersion(db),
    expectedVersion: SCHEMA_VERSION,
    tables,
    requiredTablesPresent: TABLE_NAMES.every((name) => tables.includes(name))
  };
}
