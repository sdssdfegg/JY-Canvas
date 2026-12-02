// 服务端资产事务基础设施 —— 数据库 schema 与迁移。
//
// 边界（R1A）：这里只定义「独立基础设施」的表结构，不接触现有 JSON 资产索引，
// 也不改变 /api/detail-assets、/api/images 等任何业务接口行为。
// 现有业务在基础设施完成验证前不得依赖本模块。
//
// 设计依据：docs/ai-tryon/SERVER-TX-DESIGN-R0.md §4 数据模型、§8 锁与并发边界。
// 所有表都带 owner_id 概念但 R1A 不引入鉴权中间件（见 R0 R-02 未决项）；
// owner_id 作为普通 TEXT 列存在，默认 installation-local，供后续阶段接入。

export const SCHEMA_VERSION = 4;

// 迁移以「版本 -> 语句数组」表达，按顺序执行；每个版本在单个事务内完成，
// 重复执行天然安全（先检查 schema_migrations 是否已有该版本）。
export const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    description: "R1A foundation: assets / operations / operation_events / asset_references / cleanup_jobs",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version      INTEGER PRIMARY KEY,
        description  TEXT    NOT NULL DEFAULT '',
        applied_at   INTEGER NOT NULL
      )`,

      // 资产主表。asset_id 由服务端生成、不复用；storage_key 唯一，防止两个资产指向同一文件。
      `CREATE TABLE IF NOT EXISTS assets (
        asset_id     TEXT    PRIMARY KEY,
        owner_id     TEXT    NOT NULL,
        role         TEXT    NOT NULL,
        storage_key  TEXT    NOT NULL UNIQUE,
        mime_type    TEXT    NOT NULL DEFAULT '',
        size_bytes   INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
        sha256       TEXT    NOT NULL DEFAULT '',
        state        TEXT    NOT NULL DEFAULT 'staging',
        file_state   TEXT    NOT NULL DEFAULT 'absent',
        revision     INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        metadata_json TEXT   NOT NULL DEFAULT '{}',
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL,
        expires_at   INTEGER,
        deleted_at   INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_assets_owner_state ON assets(owner_id, state)`,
      `CREATE INDEX IF NOT EXISTS idx_assets_state_updated ON assets(state, updated_at)`,

      // 操作日志（统一 operation journal）。
      // 唯一约束覆盖 owner + type + idempotency_key，防重复请求产生双资产。
      `CREATE TABLE IF NOT EXISTS operations (
        operation_id     TEXT    PRIMARY KEY,
        owner_id         TEXT    NOT NULL,
        operation_type   TEXT    NOT NULL,
        status           TEXT    NOT NULL,
        idempotency_key  TEXT    NOT NULL DEFAULT '',
        request_hash     TEXT    NOT NULL DEFAULT '',
        asset_ids_json   TEXT    NOT NULL DEFAULT '[]',
        result_json      TEXT    NOT NULL DEFAULT '',
        error_code       TEXT    NOT NULL DEFAULT '',
        error_detail     TEXT    NOT NULL DEFAULT '',
        attempt          INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
        lease_owner      TEXT    NOT NULL DEFAULT '',
        lease_until      INTEGER NOT NULL DEFAULT 0,
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL,
        completed_at     INTEGER
      )`,
      // 幂等键唯一性用「部分唯一索引」而非表级 UNIQUE：
      // 有键(非空)时同一 owner+type+key 防重复；无键(空串)表示调用方未提供幂等键，
      // 属正常业务场景，应允许同一 owner+type 创建多条独立操作。空串被 WHERE 排除。
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_idempotency
        ON operations(owner_id, operation_type, idempotency_key)
        WHERE idempotency_key <> ''`,
      `CREATE INDEX IF NOT EXISTS idx_operations_status_lease ON operations(status, lease_until)`,
      `CREATE INDEX IF NOT EXISTS idx_operations_owner_type ON operations(owner_id, operation_type, created_at)`,

      // 操作事件：append-only，seq 在单个 operation 内单调递增。
      `CREATE TABLE IF NOT EXISTS operation_events (
        event_id      INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_id  TEXT    NOT NULL REFERENCES operations(operation_id) ON DELETE RESTRICT,
        seq           INTEGER NOT NULL CHECK (seq >= 1),
        from_status   TEXT    NOT NULL DEFAULT '',
        to_status     TEXT    NOT NULL,
        event         TEXT    NOT NULL,
        detail_json   TEXT    NOT NULL DEFAULT '{}',
        created_at    INTEGER NOT NULL,
        UNIQUE(operation_id, seq)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_events_operation ON operation_events(operation_id, seq)`,

      // 资产引用。asset_id 为外键；state 表达 active/releasing/released。
      // SQLite 对含 NULL 的 UNIQUE 不判重，所以 group_id/screen_id 规范化为空串而非 NULL。
      `CREATE TABLE IF NOT EXISTS asset_references (
        reference_id       TEXT    PRIMARY KEY,
        asset_id           TEXT    NOT NULL REFERENCES assets(asset_id) ON DELETE RESTRICT,
        owner_id           TEXT    NOT NULL,
        reference_type     TEXT    NOT NULL,
        group_id           TEXT    NOT NULL DEFAULT '',
        screen_id          TEXT    NOT NULL DEFAULT '',
        business_revision  INTEGER NOT NULL DEFAULT 0 CHECK (business_revision >= 0),
        operation_id       TEXT    NOT NULL DEFAULT '',
        state              TEXT    NOT NULL DEFAULT 'active',
        created_at         INTEGER NOT NULL,
        released_at        INTEGER,
        UNIQUE(asset_id, reference_type, group_id, screen_id, business_revision)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_refs_asset_state ON asset_references(asset_id, state)`,
      `CREATE INDEX IF NOT EXISTS idx_refs_group_screen ON asset_references(group_id, screen_id, state)`,

      // 清理任务账本。UNIQUE(operation_id, asset_id) 中 operation_id 规范化为空串防 NULL 漏洞。
      `CREATE TABLE IF NOT EXISTS cleanup_jobs (
        job_id           TEXT    PRIMARY KEY,
        asset_id         TEXT    NOT NULL REFERENCES assets(asset_id) ON DELETE RESTRICT,
        operation_id     TEXT    NOT NULL DEFAULT '',
        storage_key      TEXT    NOT NULL,
        status           TEXT    NOT NULL DEFAULT 'pending',
        attempt_count    INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        next_retry_at    INTEGER NOT NULL DEFAULT 0,
        lease_owner      TEXT    NOT NULL DEFAULT '',
        lease_until      INTEGER NOT NULL DEFAULT 0,
        last_error_code  TEXT    NOT NULL DEFAULT '',
        last_error_detail TEXT   NOT NULL DEFAULT '',
        quarantine_key   TEXT    NOT NULL DEFAULT '',
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL,
        UNIQUE(operation_id, asset_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_cleanup_status_retry ON cleanup_jobs(status, next_retry_at)`,
      `CREATE INDEX IF NOT EXISTS idx_cleanup_asset ON cleanup_jobs(asset_id)`
    ])
  }),
  Object.freeze({
    version: 2,
    description: "idempotency key uniqueness via partial index (allow multiple keyless operations)",
    // 旧 v1 的 operations 表带表级 UNIQUE(owner_id, operation_type, idempotency_key)，
    // 空串默认键导致同一 owner+type 无法创建多条无键操作。SQLite 不能 DROP CONSTRAINT，
    // 需重建表：由于 operation_events 外键引用 operations，必须在事务外临时关闭外键，
    // 重建+迁移数据后恢复（见 database.js migrate 的 foreignKeysOff 处理）。
    // 全新数据库在 v1 已用正确结构创建，此迁移对空/新表同样安全（重建不丢数据）。
    foreignKeysOff: true,
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS operations_v2 (
        operation_id     TEXT    PRIMARY KEY,
        owner_id         TEXT    NOT NULL,
        operation_type   TEXT    NOT NULL,
        status           TEXT    NOT NULL,
        idempotency_key  TEXT    NOT NULL DEFAULT '',
        request_hash     TEXT    NOT NULL DEFAULT '',
        asset_ids_json   TEXT    NOT NULL DEFAULT '[]',
        result_json      TEXT    NOT NULL DEFAULT '',
        error_code       TEXT    NOT NULL DEFAULT '',
        error_detail     TEXT    NOT NULL DEFAULT '',
        attempt          INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
        lease_owner      TEXT    NOT NULL DEFAULT '',
        lease_until      INTEGER NOT NULL DEFAULT 0,
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL,
        completed_at     INTEGER
      )`,
      `INSERT INTO operations_v2 SELECT
        operation_id, owner_id, operation_type, status, idempotency_key, request_hash,
        asset_ids_json, result_json, error_code, error_detail, attempt, lease_owner,
        lease_until, created_at, updated_at, completed_at
        FROM operations`,
      `DROP TABLE operations`,
      `ALTER TABLE operations_v2 RENAME TO operations`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_idempotency
        ON operations(owner_id, operation_type, idempotency_key)
        WHERE idempotency_key <> ''`,
      `CREATE INDEX IF NOT EXISTS idx_operations_status_lease ON operations(status, lease_until)`,
      `CREATE INDEX IF NOT EXISTS idx_operations_owner_type ON operations(owner_id, operation_type, created_at)`
    ])
  }),
  Object.freeze({
    version: 3,
    description: "TX-1: JSON->SQLite migration ledger + detail-assets name index",
    // json_migrations：每个业务域的迁移状态/校验摘要。主键=domain，保证同一域只有一行，
    // 迁移幂等由 (domain, source_sha256, status) 驱动；跨进程互斥由 SQLite 写事务保证。
    // 不删除、不覆盖原 JSON；状态机 pending/migrating/verifying/completed/failed。
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS json_migrations (
        domain          TEXT    PRIMARY KEY,
        status          TEXT    NOT NULL,
        source_path     TEXT    NOT NULL DEFAULT '',
        source_sha256   TEXT    NOT NULL DEFAULT '',
        source_bytes    INTEGER NOT NULL DEFAULT 0,
        record_count    INTEGER NOT NULL DEFAULT 0,
        ref_count       INTEGER NOT NULL DEFAULT 0,
        checksum_json   TEXT    NOT NULL DEFAULT '',
        last_error      TEXT    NOT NULL DEFAULT '',
        attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        started_at      INTEGER,
        completed_at    INTEGER,
        updated_at      INTEGER NOT NULL
      )`
      // 注意：不在此处创建依赖 assets 表的索引。R1A G3 会用「残缺 v1 库」
      // （只有 operations/operation_events，无 assets）验证 v1→v2 迁移，
      // 此时 v1 被跳过、assets 不存在，任何依赖 assets 的 DDL 都会让升级失败。
      // detail-assets 所需索引由 TX-1 迁移程序在确认 assets 存在后惰性创建。
    ])
  }),
  Object.freeze({
    version: 4,
    description: "TX-1 force-claim fix: add claim_token to json_migrations",
    // claim_token：迁移认领令牌。认领时写入随机 token，后续状态更新必须携带并校验，
    // 防止旧进程（崩溃残留/被抢占）在超时后覆盖新进程的状态。
    statements: Object.freeze([
      `ALTER TABLE json_migrations ADD COLUMN claim_token TEXT NOT NULL DEFAULT ''`
    ])
  })
]);

export const TABLE_NAMES = Object.freeze([
  "schema_migrations",
  "assets",
  "operations",
  "operation_events",
  "asset_references",
  "cleanup_jobs",
  "json_migrations"
]);

export function getSchemaVersion(db) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  if (!row) return 0;
  const versionRow = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get();
  return Number(versionRow?.version || 0);
}
