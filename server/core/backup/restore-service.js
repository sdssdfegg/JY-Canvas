// SERVER-TX-R1C：受控恢复服务。
//
// 流程：
//  1) 校验备份目录（manifest/版本/清单/DB 可打开/integrity/schema/素材齐全）；
//  2) 获取任务锁，防止与备份/其它恢复并发；
//  3) 把当前 dataDir 原子改名到回滚点（保护现有数据，禁止无保护覆盖）；
//  4) 从备份复制数据库与素材文件到新 dataDir，逐文件校验 size+sha256；
//  5) 恢复后打开数据库做 integrity_check + schema + 素材完整性验证；
//  6) 任一步失败 → 删除半成品新 dataDir，把回滚点改回 dataDir（尽力恢复操作前状态）；
//  7) 成功 → 保留回滚点目录并在结果中返回其路径（供人工二次确认后清理）。
//
// 明确区分：备份校验通过 / DB 结构可用 / integrity 通过 / 素材完整 / 整体恢复成功。
// 不把其中某一项通过描述成整个恢复成功。

import { randomUUID } from "node:crypto";
import { mkdir, rm, rename, stat, copyFile } from "node:fs/promises";
import path from "node:path";
import { openDatabase, closeDatabase, checkIntegrity, describeDatabase } from "../tx-db/database.js";
import { SCHEMA_VERSION } from "../tx-db/schema.js";
import {
  MANIFEST_FILENAME, resolveBackupRoot, KINDS, assertSafeRelativePath, DATABASE_SUBDIR,
  assertNoSymlinksInPath, assertNoSymlinksAbsolute
} from "./backup-config.js";
import { acquireBackupLock } from "./backup-lock.js";
import { verifyBackupDir, sha256File } from "./backup-service.js";

async function exists(filePath) {
  try { await stat(filePath); return true; } catch (error) { if (error?.code === "ENOENT") return false; throw error; }
}

// 找到备份目录：按 backupRoot/kind/id 或 backupRoot/id（遍历 kind）解析。
async function resolveBackupDir(backupRoot, backupId) {
  for (const kind of KINDS) {
    const candidate = path.join(backupRoot, kind, backupId);
    if (await exists(path.join(candidate, MANIFEST_FILENAME))) return candidate;
  }
  // 兼容直接传入完整目录路径
  if (await exists(path.join(backupId, MANIFEST_FILENAME))) return path.resolve(backupId);
  throw new Error("RESTORE_BACKUP_NOT_FOUND: " + backupId);
}

// 执行恢复。返回分阶段验证结果 + 整体成功标记。
export async function restoreBackup({
  dataDir,
  backupId,
  backupRoot: backupRootOverride,
  keepRollback = true
} = {}) {
  const backupRoot = resolveBackupRoot(backupRootOverride, dataDir);
  // P0-1：在解析/探测备份目录之前，先确认 backupRoot 自身不是符号链接，
  // 避免 resolveBackupDir 的 stat 经链接探测到外部目录（不允许通过链接读取外部备份）。
  try {
    await assertNoSymlinksAbsolute(backupRoot, backupRoot, "backupRoot");
  } catch (error) {
    return { ok: false, stages: { backupVerified: false, databaseOpenable: false, databaseIntegrity: false, schemaValid: false, assetsComplete: false, overallSuccess: false }, error: "RESTORE_BACKUP_INVALID: " + error.message, rollbackErrors: [], rollbackSucceeded: true };
  }
  const backupDir = await resolveBackupDir(backupRoot, backupId);
  const lock = await acquireBackupLock(backupRoot);

  const rollbackDir = path.resolve(String(dataDir) + ".r1c-restore-backup-" + Date.now() + "-" + randomUUID().slice(0, 8));
  const stagingDir = path.resolve(String(dataDir) + ".r1c-restore-stage-" + randomUUID().slice(0, 8));
  let rollbackCreated = false;
  let stagingCreated = false;
  let db = null;

  const stages = {
    backupVerified: false,
    databaseOpenable: false,
    databaseIntegrity: false,
    schemaValid: false,
    assetsComplete: false,
    overallSuccess: false
  };

  try {
    // 1) 备份目录校验（在动现有数据之前）。
    // 符号链接：从 backupRoot 到 backupDir 的 kind/id 组件不得为链接，
    // 防止解析越出 backupRoot（额外审查项）。
    await assertNoSymlinksAbsolute(backupRoot, backupDir, "backupDir-from-root");
    const verification = await verifyBackupDir(backupDir, { backupRoot });
    if (!verification.ok) throw new Error("RESTORE_BACKUP_INVALID: " + verification.errors.join("; "));
    stages.backupVerified = true;
    const manifest = verification.manifest;

    // 1b) 纵深防御（P0-2）：在改动现有 dataDir 之前，显式校验 manifest 中每一条路径。
    // 即使 verifyBackupDir 已校验，恢复路径仍需独立确认，确保任何越界清单在动数据前被拒绝。
    for (const entry of manifest.files || []) {
      assertSafeRelativePath(entry?.path, backupDir, "entry.path");
      // 符号链接：备份源路径的每个组件（含中间目录与文件）必须非链接。
      await assertNoSymlinksInPath(backupDir, entry.path, "entry.path");
      if (entry?.kind === "database") {
        // 数据库文件固定：只能是 DATABASE_SUBDIR 下的安全 basename。
        assertSafeRelativePath(path.join(DATABASE_SUBDIR, path.basename(String(entry.path))), backupDir, "database entry.path");
      } else if (entry?.dataRelative != null) {
        assertSafeRelativePath(entry.dataRelative, stagingDir, "entry.dataRelative");
      } else {
        throw new Error("BACKUP_UNSAFE_PATH: data entry missing dataRelative");
      }
    }

    // 2) 保护现有 dataDir：原子改名到回滚点。
    if (await exists(dataDir)) {
      await rename(dataDir, rollbackDir);
      rollbackCreated = true;
    }

    // 3) 在 staging 目录构建恢复内容，全部成功后原子 rename 到 dataDir。
    await mkdir(stagingDir, { recursive: true });
    stagingCreated = true;

    let copied = 0;
    for (const entry of manifest.files) {
      const src = assertSafeRelativePath(entry.path, backupDir, "entry.path");
      // copyFile 前再次检查符号链接（缩小「检查→复制」之间的 TOCTOU 窗口；
      // 纯 fs API 无法完全消除，见交付报告风险说明）。
      await assertNoSymlinksInPath(backupDir, entry.path, "entry.path(copy)");
      // database 固定落在 staging 根下的安全 basename；data 只用已校验的 dataRelative，
      // 不再从 entry.path 派生（避免任何派生路径越界）。
      const relativeInData = entry.kind === "database"
        ? path.basename(String(entry.path))
        : entry.dataRelative;
      const dst = assertSafeRelativePath(relativeInData, stagingDir, "restore destination");
      await mkdir(path.dirname(dst), { recursive: true });
      await copyFile(src, dst);
      const st = await stat(dst);
      if (st.size !== entry.size) throw new Error("RESTORE_SIZE_MISMATCH: " + entry.path);
      const sha = await sha256File(dst);
      if (sha !== entry.sha256) throw new Error("RESTORE_SHA_MISMATCH: " + entry.path);
      copied += 1;
    }
    stages.assetsComplete = true;

    const dbFile = path.join(stagingDir, path.basename(manifest.database || "server-tx.sqlite"));

    // 4) 恢复后 DB 验证（staging 内，不污染 dataDir）。
    db = openDatabase({ databasePath: dbFile, runMigration: false, integrityCheck: false });
    stages.databaseOpenable = true;
    checkIntegrity(db);
    stages.databaseIntegrity = true;
    const desc = describeDatabase(db);
    if (desc.version !== SCHEMA_VERSION || !desc.requiredTablesPresent) {
      throw new Error("RESTORE_SCHEMA_INVALID: version=" + desc.version);
    }
    stages.schemaValid = true;
    closeDatabase(db);
    db = null;

    // 测试专用失败注入（仅环境变量 JINGYIN_R1C_TEST_FAIL_AFTER_STAGING=1 生效）：
    // 模拟「staging 构建完成、发布前崩溃」，用于验证真实回滚路径。
    // 生产环境该变量不存在，此分支完全不生效。
    if (process.env.JINGYIN_R1C_TEST_FAIL_AFTER_STAGING === "1") {
      throw new Error("R1C_TEST_INJECTED_FAILURE_AFTER_STAGING");
    }

    // 5) 原子发布 staging → dataDir。
    await rename(stagingDir, dataDir);
    stagingCreated = false;

    // 6) 成功：回滚点保留（除非调用方要求删除）。
    let rollbackKept = null;
    if (rollbackCreated) {
      if (keepRollback) rollbackKept = rollbackDir;
      else { await rm(rollbackDir, { recursive: true, force: true }); rollbackCreated = false; }
    }

    stages.overallSuccess = true;
    return {
      ok: true,
      stages,
      backupDir,
      manifest,
      filesRestored: copied,
      rollbackDir: rollbackKept,
      dataDir
    };
  } catch (error) {
    // 尽力回滚到操作前状态。
    const rollbackErrors = [];
    try {
      if (db) { closeDatabase(db); db = null; }
    } catch (e) { rollbackErrors.push("db close: " + e.message); }
    try {
      if (stagingCreated) await rm(stagingDir, { recursive: true, force: true });
    } catch (e) { rollbackErrors.push("staging cleanup: " + e.message); }
    try {
      if (rollbackCreated) {
        // 若 dataDir 已被发布（异常发生在发布后），先移走半成品。
        if (await exists(dataDir)) await rm(dataDir, { recursive: true, force: true });
        await rename(rollbackDir, dataDir);
        rollbackCreated = false;
      }
    } catch (e) { rollbackErrors.push("rollback: " + e.message); }

    return {
      ok: false,
      stages,
      error: String(error?.message || error),
      rollbackErrors,
      rollbackSucceeded: !rollbackCreated && rollbackErrors.length === 0
    };
  } finally {
    await lock.release().catch(() => {});
  }
}
