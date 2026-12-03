// SERVER-TX-TX1：JSON → SQLite 正式迁移程序（detail-assets 业务域）。
//
// 流程（失败阶段明确记录，原 JSON 在任何失败下都不删除/不覆盖）：
//   1. 打开 DB（确保 schema v3 的 json_migrations 表存在）。
//   2. 原子认领迁移权：BEGIN IMMEDIATE 读写 json_migrations 状态行 CAS。
//      - status=completed 且 source_sha256 匹配 → skipped（幂等）
//      - status=migrating 且未过期 → busy（另一进程正在迁移，本进程放弃）
//      - 否则 UPSERT status='migrating' → 本进程获得迁移权
//   3. 先用 R1C createBackup 备份（迁移前保护）。
//   4. 读旧 JSON（detail-assets/index.json）并严格校验结构/ID/引用。
//   5. 事务内：清本域旧 SQLite 数据 → 逐条写入 assets + asset_references。
//   6. 完整性验证（数量/主键/关键字段/引用/文件存在性）。
//   7. 事务内：status='completed' + checksum。
//   8. 任一阶段失败：status='failed' + last_error，原 JSON 不动，可重试。
//
// 跨进程互斥由步骤 2 的 SQLite 写事务 CAS 提供（BEGIN IMMEDIATE + busy_timeout）。
// 不使用自己另造的备份系统——步骤 3 复用 server/core/backup/backup-service.js。

import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { openDatabase, closeDatabase, withTransaction } from "./database.js";
import { DETAIL_ASSETS_DOMAIN, DETAIL_ASSETS_STORAGE_PREFIX, putDetailAsset, listDetailAssetRecords, ensureDetailAssetsIndexes } from "./detail-assets-store.js";
import { createBackup } from "../backup/backup-service.js";
import { detailAssetIndexFile, detailAssetDir } from "../app-paths.js";

const ASSET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STALE_MIGRATION_MS = 10 * 60 * 1000; // migrating 状态超过 10 分钟视为崩溃残留，允许抢占

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// 读并严格校验旧 detail-assets index.json。返回 { version, assets, sourceSha, sourceBytes }。
// 任何结构损坏/重复 ID/无效引用都抛错（不静默跳过）。
export async function readLegacyDetailAssetsIndex(indexFile = detailAssetIndexFile) {
  let bytes;
  try {
    bytes = await readFile(indexFile);
  } catch (error) {
    if (error?.code === "ENOENT") {
      // 无旧数据：合法的「全新安装」。
      return { version: 1, assets: {}, sourceSha: "", sourceBytes: 0, absent: true };
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("TX1_LEGACY_INDEX_INVALID_JSON: " + indexFile);
  }
  if (!parsed || parsed.version !== 1 || !parsed.assets || typeof parsed.assets !== "object" || Array.isArray(parsed.assets)) {
    throw new Error("TX1_LEGACY_INDEX_INVALID_STRUCTURE: " + indexFile);
  }
  const seen = new Set();
  for (const [assetId, record] of Object.entries(parsed.assets)) {
    if (!ASSET_ID_PATTERN.test(assetId) || !record || typeof record !== "object") {
      throw new Error("TX1_LEGACY_INDEX_INVALID_RECORD: " + assetId);
    }
    if (seen.has(assetId)) throw new Error("TX1_LEGACY_INDEX_DUPLICATE_ID: " + assetId);
    seen.add(assetId);
    if (!Array.isArray(record.references)) throw new Error("TX1_LEGACY_INDEX_INVALID_REFERENCES: " + assetId);
    for (const ref of record.references) {
      if (!ref || !["draft", "group", "screen"].includes(String(ref.scope))) {
        throw new Error("TX1_LEGACY_INDEX_INVALID_REFERENCE_SCOPE: " + assetId);
      }
    }
  }
  return { version: parsed.version, assets: parsed.assets, sourceSha: sha256(bytes), sourceBytes: bytes.length, absent: false };
}

// 生成迁移前后可比较的完整性报告。
export function buildIntegrityReport(legacy, records) {
  const legacyIds = Object.keys(legacy.assets || {}).sort();
  const sqliteIds = records.map((r) => r.assetId).sort();
  const legacyRefCount = Object.values(legacy.assets || {}).reduce((n, r) => n + (r.references?.length || 0), 0);
  const sqliteRefCount = records.reduce((n, r) => n + (r.references?.length || 0), 0);
  const missingIds = legacyIds.filter((id) => !sqliteIds.includes(id));
  const extraIds = sqliteIds.filter((id) => !legacyIds.includes(id));
  const fieldMismatches = [];
  for (const id of legacyIds) {
    const before = legacy.assets[id];
    const after = records.find((r) => r.assetId === id);
    if (!after) continue;
    for (const key of ["role", "mimeType", "size", "createdAt", "name", "filename", "scope", "groupId", "screenId"]) {
      const a = before[key];
      const b = after[key];
      if (String(a ?? "") !== String(b ?? "")) fieldMismatches.push({ id, key, before: a, after: b });
    }
  }
  return {
    recordCountBefore: legacyIds.length,
    recordCountAfter: sqliteIds.length,
    refCountBefore: legacyRefCount,
    refCountAfter: sqliteRefCount,
    primaryKeySetEqual: missingIds.length === 0 && extraIds.length === 0,
    missingIds,
    extraIds,
    fieldMismatches
  };
}

// 查询迁移状态行。
export function getMigrationState(db, domain = DETAIL_ASSETS_DOMAIN) {
  return db.prepare("SELECT * FROM json_migrations WHERE domain = ?").get(String(domain)) || null;
}

// 原子认领迁移权。返回 { claim: 'claimed' | 'skipped' | 'busy', state, claimToken }。
//
// 状态机（判断与认领在同一 BEGIN IMMEDIATE 事务内完成）：
//   completed + 源 sha 相同 → skipped（force 也不绕过，避免覆盖已完成数据）
//   migrating 未超时       → busy（force 也 busy —— 修复 force 绕过 busy 的漏洞）
//   migrating 已超时       → 仅 force=true 允许认领（用于崩溃残留恢复）；否则 busy
//   failed / pending / 无记录 → 认领（正常重试）
//
// 认领成功后写入随机 claimToken；后续所有状态更新必须携带该 token 并校验，
// 防止超时被抢占后旧进程覆盖新进程状态。
export function claimMigration(db, domain, sourceSha, now, force = false) {
  return withTransaction(db, (tx) => {
    const state = getMigrationState(tx, domain);
    if (state?.status === "completed" && state.source_sha256 === sourceSha) {
      return { claim: "skipped", state, claimToken: null };
    }
    if (state?.status === "migrating") {
      const stale = (now - Number(state.started_at || 0)) >= STALE_MIGRATION_MS;
      if (!stale) return { claim: "busy", state, claimToken: null }; // 未超时：任何情况都 busy
      if (!force) return { claim: "busy", state, claimToken: null }; // 超时但非 force：保守 busy
      // 超时 + force：允许认领（崩溃残留恢复）。
    }
    // failed / stale-migrating(force) / pending / none → 认领，attempts+1。
    const attempts = Number(state?.attempts || 0) + 1;
    const claimToken = randomUUID();
    tx.prepare(`INSERT INTO json_migrations
      (domain, status, source_path, source_sha256, last_error, attempts, started_at, updated_at, claim_token)
      VALUES (?, 'migrating', ?, ?, '', ?, ?, ?, ?)
      ON CONFLICT(domain) DO UPDATE SET
        status='migrating', source_path=excluded.source_path, source_sha256=excluded.source_sha256,
        last_error='', attempts=excluded.attempts, started_at=excluded.started_at,
        updated_at=excluded.updated_at, claim_token=excluded.claim_token`)
      .run(String(domain), String(detailAssetIndexFile), String(sourceSha), attempts, now, now, claimToken);
    return { claim: "claimed", state: getMigrationState(tx, domain), claimToken };
  });
}

// 带 token 校验的状态更新。只有 claim_token 仍属于本进程才允许更新（changes!==1 抛错）。
export function setState(db, domain, status, patch, claimToken, now = Date.now()) {
  withTransaction(db, (tx) => {
    const keys = Object.keys(patch);
    const sets = keys.map((k) => `${k}=?`).join(", ");
    const values = keys.map((k) => patch[k]);
    const info = tx.prepare(`UPDATE json_migrations SET status=?, updated_at=?${sets ? ", " + sets : ""}
      WHERE domain=? AND claim_token=?`)
      .run(String(status), now, ...values, String(domain), String(claimToken || ""));
    if (Number(info.changes) !== 1) {
      throw new Error("TX1_CLAIM_LOST: 迁移权已被其它进程接管，拒绝覆盖状态");
    }
  });
}

// 主入口：执行 detail-assets 域的 JSON→SQLite 迁移。
// 返回 { ok, status: 'migrated'|'skipped'|'busy', integrity, backupDir, error, stage }。
export async function migrateDetailAssetsToSqlite({
  databasePath,
  dataDir,
  backupRoot,
  ownerId,
  indexFile = detailAssetIndexFile,
  assetsDir = detailAssetDir,
  now = Date.now(),
  force = false
} = {}) {
  if (!ownerId) throw new Error("TX1_OWNER_ID_REQUIRED");
  let db = null;
  let claimToken = null;
  let stage = "open-db";
  try {
    db = openDatabase({ databasePath });
    ensureDetailAssetsIndexes(db);

    stage = "read-legacy";
    const legacy = await readLegacyDetailAssetsIndex(indexFile);
    // 全新安装（无旧 JSON）：直接标记 completed（0 条），不备份空数据也可，但为一致仍备份。
    const sourceSha = legacy.sourceSha;

    stage = "claim";
    // 认领与状态判断在同一事务内完成；force 只影响「超时 migrating 残留」的恢复，
    // 绝不绕过未超时的 migrating（busy 一律早返回，不备份、不写 SQLite）。
    const claim = claimMigration(db, DETAIL_ASSETS_DOMAIN, sourceSha, now, force);
    if (claim.claim === "skipped") {
      return { ok: true, status: "skipped", integrity: null, backupDir: null, stage: "claim" };
    }
    if (claim.claim === "busy") {
      return { ok: false, status: "busy", error: "TX1_MIGRATION_IN_PROGRESS", stage: "claim" };
    }
    claimToken = claim.claimToken;

    stage = "backup";
    // 全新安装（无旧 JSON）时没有任何原始数据需要保护，跳过备份：
    // 既避免无意义备份，也绕开 Windows 上新建库文件被占用导致的 rename EPERM。
    // 有旧数据时必须备份（迁移前保护红线不变），且先关闭本进程 db 连接——
    // R1C createBackup 会对含本数据库文件的目录做原子 rename，Windows 不允许
    // 持有连接时 rename。认领状态已在上方事务落库，关闭不影响跨进程互斥。
    let backup = null;
    if (!legacy.absent) {
      closeDatabase(db);
      db = null;
      try {
        backup = await createBackup({ dataDir, backupRoot, databasePath, kind: "manual" });
      } finally {
        // 备份失败也必须重开连接，保证 catch 能记录 failed 状态。
        db = openDatabase({ databasePath });
      }
    }

    stage = "write-sqlite";
    withTransaction(db, (tx) => {
      // 只清本域数据：storage_key 前缀匹配，绝不动其它业务域。
      const oldIds = tx.prepare("SELECT asset_id FROM assets WHERE storage_key LIKE ?").all(DETAIL_ASSETS_STORAGE_PREFIX + "%").map((r) => r.asset_id);
      for (const id of oldIds) {
        tx.prepare("DELETE FROM asset_references WHERE asset_id = ?").run(id);
      }
      tx.prepare("DELETE FROM assets WHERE storage_key LIKE ?").run(DETAIL_ASSETS_STORAGE_PREFIX + "%");
      for (const [assetId, record] of Object.entries(legacy.assets || {})) {
        putDetailAsset(tx, { ...record, assetId }, ownerId);
      }
    });

    stage = "verify";
    const records = listDetailAssetRecords(db);
    const integrity = buildIntegrityReport(legacy, records);
    if (!integrity.primaryKeySetEqual || integrity.fieldMismatches.length > 0
      || integrity.recordCountAfter !== integrity.recordCountBefore
      || integrity.refCountAfter !== integrity.refCountBefore) {
      throw new Error("TX1_INTEGRITY_MISMATCH: " + JSON.stringify(integrity).slice(0, 500));
    }
    // 文件存在性校验（不搬动、不修改文件）。
    const missingFiles = [];
    for (const record of records) {
      const filePath = path.join(assetsDir, record.filename);
      const info = await stat(filePath).catch(() => null);
      if (!info?.isFile()) missingFiles.push(record.filename);
    }
    if (missingFiles.length) throw new Error("TX1_ASSET_FILES_MISSING: " + missingFiles.join(","));

    stage = "complete";
    setState(db, DETAIL_ASSETS_DOMAIN, "completed", {
      source_path: String(indexFile),
      source_sha256: sourceSha,
      source_bytes: legacy.sourceBytes,
      record_count: integrity.recordCountAfter,
      ref_count: integrity.refCountAfter,
      checksum_json: sha256(Buffer.from(JSON.stringify(integrity))),
      last_error: "",
      completed_at: now
    }, claimToken, now);

    closeDatabase(db);
    db = null;
    return { ok: true, status: "migrated", integrity, backupDir: backup ? backup.backupDir : null, stage: "done" };
  } catch (error) {
    // 失败：记录 failed 状态；原 JSON 完全不动；可重试。
    if (db) {
      try { setState(db, DETAIL_ASSETS_DOMAIN, "failed", { last_error: String(error?.message || error) }, claimToken, now); }
      catch { /* 状态写入失败（如 claim 已丢失）不得掩盖原始错误 */ }
    }
    const message = String(error?.message || error);
    return { ok: false, status: "failed", error: message, stage, errorInstance: error };
  } finally {
    if (db) { try { closeDatabase(db); } catch { /* ignore */ } }
  }
}

// 查询迁移是否已成功完成（供业务读写入口判断是否切换到 SQLite）。
export function isDetailAssetsMigrated(db, expectedSourceSha) {
  const state = getMigrationState(db, DETAIL_ASSETS_DOMAIN);
  if (!state || state.status !== "completed") return false;
  if (expectedSourceSha != null && state.source_sha256 !== expectedSourceSha) return false;
  return true;
}
