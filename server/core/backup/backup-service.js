// SERVER-TX-R1C：本地数据备份服务。
//
// 一致性方案（关键，不能假设 API 存在）：
// - 当前运行环境核实：node:sqlite 的 DatabaseSync 没有 backup() API，
//   但提供 serialize()/deserialize()（Node v26.13.1 实测，serialize 返回 Uint8Array，
//   写出后是完整可打开的 SQLite 库，integrity_check=ok，且包含 WAL 中已提交事务）。
// - 因此数据库快照使用 db.serialize() 这一「引擎内在线一致快照」，而不是
//   直接复制 server-tx.sqlite 主文件 + 猜测 WAL。这样避免「写入期间复制出不一致快照」。
// - 素材/JSON 文件通过备份任务级锁 + 快照时刻的文件清单（size + sha256）保护；
//   备份完成后再次校验清单，若文件在备份期间被改动导致校验失败，则整份备份作废，
//   不会留下「表面成功的残缺备份」。
// - 当前项目业务尚未接入 R1A 数据库（grep 无 openDatabase 调用点），因此不存在
//   备份与业务 DB 写入的并发；锁是为 TX-1 接入后的最小必要预留。
//
// 备份只会写到备份根目录（与 dataDir 分离），绝不写回 / 删除原始数据。

import { createHash, randomUUID } from "node:crypto";
import {
  open, readFile, writeFile, mkdir, readdir, rm, rename, stat, copyFile
} from "node:fs/promises";
import path from "node:path";
import { dataDir as defaultDataDir } from "../app-paths.js";
import { openDatabase, closeDatabase, checkIntegrity, describeDatabase, resolveDatabasePath } from "../tx-db/database.js";
import { SCHEMA_VERSION, TABLE_NAMES } from "../tx-db/schema.js";
import {
  BACKUP_SCHEMA_VERSION, DEFAULT_DAILY_KEEP, DEFAULT_WEEKLY_KEEP,
  MANIFEST_FILENAME, DATABASE_SUBDIR, DATA_SUBDIR, KINDS,
  resolveBackupRoot, generateBackupId, applyRetention, assertSafeRelativePath,
  assertNoSymlinksInPath, assertNoSymlinksAbsolute
} from "./backup-config.js";
import { acquireBackupLock } from "./backup-lock.js";

// Windows 上原子发布 rename 常遇到杀软/Defender 对刚写入文件的瞬时扫描锁
// （EPERM/EBUSY/EACCES）。沿用 history-store.js 的 renameWithRetry 退避模式，
// 只重试可恢复的错误码，不掩盖真实失败。
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_RETRY_DELAYS_MS = [100, 200, 400, 800, 1600, 3200];

async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!RENAME_RETRY_CODES.has(error?.code) || attempt >= RENAME_RETRY_DELAYS_MS.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
    }
  }
}

// 备份时排除的文件：数据库主文件/WAL/SHM（由 serialize 统一处理）、
// 备份任务锁、以及进行中的临时片段。其余 dataDir 内容（含所有素材目录与 JSON 索引）全量纳入。
function isExcludedFromData(relativePath, dbFileName) {
  const base = path.basename(relativePath);
  if (base === dbFileName) return true;
  if (base === dbFileName + "-wal" || base === dbFileName + "-shm" || base === dbFileName + "-journal") return true;
  if (base === ".backup-task.lock") return true;
  if (base.startsWith(".installation.json.lock.") || base.startsWith(".installation.json.done.") || base.startsWith(".installation.json.cand.")) return true;
  if (base.endsWith(".tmp")) return true;
  if (base.startsWith(".backup-tmp-")) return true;
  return false;
}

async function walkFiles(root, dbFileName) {
  const result = [];
  async function visit(dir, relPrefix) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relPrefix ? path.join(relPrefix, entry.name) : entry.name;
      if (isExcludedFromData(rel, dbFileName)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(abs, rel);
      } else if (entry.isFile()) {
        const st = await stat(abs);
        // P1-3：初始清单就记录源文件的 size + SHA256，作为一致性基线。
        result.push({ relative: rel, size: st.size, sha256: await sha256File(abs) });
      }
      // 符号链接 / 其它类型跳过（不跟随，避免越界读到 dataDir 之外）。
    }
  }
  await visit(root, "");
  return result.sort((a, b) => a.relative.localeCompare(b.relative));
}

// ============ 测试专用一致性 hook（P1-3，默认关闭）============
// 仅在 JINGYIN_R1C_TEST_HOOKS=1 时生效；用于确定性制造「复制前/复制中/复制后」文件变化。
// hook 只被备份流程在固定点调用，不影响生产（生产变量不存在，全是 no-op）。
const R1C_TEST_HOOKS_ENABLED = process.env.JINGYIN_R1C_TEST_HOOKS === "1";
let activeR1cHooks = null;
export function _r1cInstallTestHooks(hooks) {
  if (!R1C_TEST_HOOKS_ENABLED) throw new Error("R1C_TEST_HOOKS_DISABLED");
  activeR1cHooks = hooks || null;
}
async function r1cHook(name, payload) {
  if (R1C_TEST_HOOKS_ENABLED && typeof activeR1cHooks?.[name] === "function") {
    await activeR1cHooks[name](payload);
  }
}

export async function sha256File(filePath) {
  const hash = createHash("sha256");
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, position);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// 校验一份已落盘的备份目录：manifest 完整、所有清单文件存在且 size/sha256 匹配、
// 数据库可打开且 integrity_check=ok、版本/表结构可用。
// 返回 { ok, checks, errors } —— 明确区分各维度，不把某一项通过当成整体通过。
export async function verifyBackupDir(backupDir, { expectedKind, backupRoot } = {}) {
  const errors = [];
  const checks = {
    manifestValid: false,
    versionValid: false,
    databaseOpenable: false,
    databaseIntegrity: false,
    schemaValid: false,
    filesComplete: false
  };
  // 符号链接安全：在读任何文件之前，先确认 backupRoot 本身、kind/id 目录、
  // backupDir 到 manifest.json 的所有组件都不是符号链接，否则 readFile 会跟随
  // 链接读到备份目录之外的文件（P0-1：root 自身也必须检查）。
  // backupRoot 由调用方显式传入；未传时按 backupRoot/kind/id 结构推断父两级。
  try {
    const verifyRoot = backupRoot ? path.resolve(backupRoot) : path.dirname(path.dirname(backupDir));
    await assertNoSymlinksAbsolute(verifyRoot, backupDir, "backupRoot->backupDir");
    await assertNoSymlinksInPath(backupDir, MANIFEST_FILENAME, "manifest.json");
  } catch (error) {
    errors.push("symlink: " + error.message);
    return { ok: false, checks, errors };
  }

  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(backupDir, MANIFEST_FILENAME), "utf8"));
    checks.manifestValid = Boolean(manifest && manifest.status === "complete" && Array.isArray(manifest.files));
  } catch (error) {
    errors.push("manifest: " + error.message);
    return { ok: false, checks, errors };
  }
  if (!checks.manifestValid) errors.push("manifest status != complete or files missing");
  if (manifest.backupVersion === BACKUP_SCHEMA_VERSION) checks.versionValid = true;
  else errors.push("backupVersion mismatch: " + manifest.backupVersion);
  if (expectedKind && manifest.kind !== expectedKind) errors.push("kind mismatch: " + manifest.kind);

  // 文件清单校验（含数据库文件）。每条路径先做严格安全校验（P0-2）：
  // 非法路径立即失败，绝不允许读取备份目录之外的文件。
  let filesOk = true;
  for (const entry of manifest.files || []) {
    let abs;
    try {
      abs = assertSafeRelativePath(entry?.path, backupDir, "entry.path");
      if (entry?.dataRelative != null) {
        // dataRelative 也必须安全（即使本函数不直接使用它，也拒绝带毒清单）。
        assertSafeRelativePath(entry.dataRelative, path.join(backupDir, DATA_SUBDIR), "entry.dataRelative");
      }
    } catch (error) {
      filesOk = false; errors.push("unsafe path: " + error.message); continue;
    }
    // 符号链接：逐组件检查（中间目录 + 最终文件），任一为链接即拒绝。
    try {
      await assertNoSymlinksInPath(backupDir, entry.path, "entry.path");
    } catch (error) {
      filesOk = false; errors.push("symlink: " + error.message); continue;
    }
    try {
      const st = await stat(abs);
      if (st.size !== entry.size) { filesOk = false; errors.push("size mismatch: " + entry.path); continue; }
      const actual = await sha256File(abs);
      if (actual !== entry.sha256) { filesOk = false; errors.push("sha256 mismatch: " + entry.path); }
    } catch (error) {
      filesOk = false; errors.push("missing file: " + entry.path + " (" + error.message + ")");
    }
  }
  checks.filesComplete = filesOk;

  // 数据库文件路径固定在备份数据库子目录内（P0-2）：只取 basename 并再次安全校验，
  // 不允许 manifest.database 指向备份目录外的任意文件。
  let dbFile;
  try {
    // manifest.database 必须是「database/<安全文件名>」，不接受任意路径/越界/盘符。
    const dbRef = String(manifest.database || "");
    if (!dbRef) throw new Error("BACKUP_UNSAFE_PATH: manifest.database empty");
    // 原始引用本身必须是安全的相对路径（含子目录），拒绝 .. / 绝对 / UNC 等。
    assertSafeRelativePath(dbRef, backupDir, "manifest.database");
    const dbRel = path.join(DATABASE_SUBDIR, path.basename(dbRef));
    if (dbRel !== dbRef.replace(/\\/g, "/").replace(/\//g, path.sep)) {
      throw new Error("BACKUP_UNSAFE_PATH: manifest.database must be inside " + DATABASE_SUBDIR);
    }
    dbFile = assertSafeRelativePath(dbRel, backupDir, "manifest.database(resolved)");
    // 数据库文件及其目录组件（database/）同样禁止符号链接。
    await assertNoSymlinksInPath(backupDir, dbRel, "manifest.database");
  } catch (error) {
    errors.push("unsafe database path: " + error.message);
    return { ok: false, checks, errors, manifest };
  }
  let db = null;
  try {
    db = openDatabase({ databasePath: dbFile, runMigration: false, integrityCheck: false });
    checks.databaseOpenable = true;
    try {
      checkIntegrity(db);
      checks.databaseIntegrity = true;
    } catch (error) { errors.push("integrity: " + error.message); }
    try {
      const desc = describeDatabase(db);
      if (desc.version === SCHEMA_VERSION && desc.requiredTablesPresent) checks.schemaValid = true;
      else errors.push("schema: version=" + desc.version + " tables=" + desc.tables.join(","));
    } catch (error) { errors.push("schema: " + error.message); }
  } catch (error) {
    errors.push("database open: " + error.message);
  } finally {
    if (db) { try { closeDatabase(db); } catch { /* ignore */ } }
  }

  const ok = checks.manifestValid && checks.versionValid && checks.databaseOpenable
    && checks.databaseIntegrity && checks.schemaValid && checks.filesComplete && errors.length === 0;
  return { ok, checks, errors, manifest };
}

// 创建备份。返回 { ok, backupDir, manifest, checks }；失败抛错（不返回表面成功）。
export async function createBackup({
  // 生产默认：直接用 app-paths 的真实 dataDir，不依赖调用方传参（P0-1）。
  dataDir = defaultDataDir,
  backupRoot: backupRootOverride,
  databasePath: databasePathOverride,
  kind = "manual",
  now = Date.now(),
  runRetention = true
} = {}) {
  if (!KINDS.includes(kind)) throw new Error("BACKUP_KIND_INVALID: " + kind);
  const backupRoot = resolveBackupRoot(backupRootOverride, dataDir);
  const lock = await acquireBackupLock(backupRoot);
  const tempDir = path.join(backupRoot, ".backup-tmp-" + randomUUID());
  let db = null;

  try {
    const dbFile = resolveDatabasePath(databasePathOverride);
    const dbFileName = path.basename(dbFile);

    // 1) 打开数据库（不迁移），运行完整性/结构检查。
    db = openDatabase({ databasePath: dbFile, runMigration: false, integrityCheck: true });
    const desc = describeDatabase(db);
    if (desc.version !== SCHEMA_VERSION || !desc.requiredTablesPresent) {
      throw new Error("BACKUP_SOURCE_DB_SCHEMA_INVALID: version=" + desc.version);
    }

    // 2) 引擎内一致快照（含 WAL 已提交事务）。
    const serialized = Buffer.from(db.serialize());
    const dbSha = sha256Bytes(serialized);
    closeDatabase(db);
    db = null;

    // 3) 扫描素材/JSON 文件清单（快照时刻）。
    const files = await walkFiles(dataDir, dbFileName);

    // 4) 写临时备份目录。
    await mkdir(path.join(tempDir, DATABASE_SUBDIR), { recursive: true });
    await mkdir(path.join(tempDir, DATA_SUBDIR), { recursive: true });
    const dbBackupRel = path.join(DATABASE_SUBDIR, dbFileName);
    await writeFile(path.join(tempDir, dbBackupRel), serialized);

    const manifestFiles = [{
      path: dbBackupRel,
      size: serialized.length,
      sha256: dbSha,
      kind: "database"
    }];
    for (const entry of files) {
      const src = path.join(dataDir, entry.relative);
      const dstRel = path.join(DATA_SUBDIR, entry.relative);
      const dst = path.join(tempDir, dstRel);
      // P1-3：复制前再次读取源 size+sha（与初始清单比对），捕获「扫描后被修改」。
      await r1cHook("beforeCopy", { relative: entry.relative, src });
      const srcStatBefore = await stat(src);
      const srcShaBefore = await sha256File(src);
      if (srcStatBefore.size !== entry.size || srcShaBefore !== entry.sha256) {
        throw new Error("BACKUP_SOURCE_CHANGED_BEFORE_COPY: " + entry.relative);
      }
      await mkdir(path.dirname(dst), { recursive: true });
      await copyFile(src, dst);
      // P1-3：复制后校验目标 size+sha 与「初始源清单」一致——
      // 不是只算目标自身哈希，而是确认目标 == 快照时刻的源。
      await r1cHook("afterCopy", { relative: entry.relative, src, dst });
      const dstStat = await stat(dst);
      const dstSha = await sha256File(dst);
      if (dstStat.size !== entry.size || dstSha !== entry.sha256) {
        throw new Error("BACKUP_COPY_MISMATCH: " + entry.relative);
      }
      manifestFiles.push({
        path: dstRel,
        dataRelative: entry.relative, // 明确的相对 dataDir 路径（跨平台恢复用）
        size: entry.size,
        sha256: dstSha,
        kind: "data"
      });
    }

    // P1-3：复制完成后重新扫描源目录，对比前后清单：
    // 新增/删除/内容修改/大小变化任一发生即整份失败，不留 status=complete 的残缺备份。
    const afterScan = await walkFiles(dataDir, dbFileName);
    const beforeMap = new Map(files.map((f) => [f.relative, f]));
    const afterMap = new Map(afterScan.map((f) => [f.relative, f]));
    for (const rel of afterMap.keys()) {
      if (!beforeMap.has(rel)) throw new Error("BACKUP_SOURCE_FILE_ADDED: " + rel);
    }
    for (const rel of beforeMap.keys()) {
      const before = beforeMap.get(rel);
      const after = afterMap.get(rel);
      if (!after) throw new Error("BACKUP_SOURCE_FILE_REMOVED: " + rel);
      if (after.size !== before.size) throw new Error("BACKUP_SOURCE_SIZE_CHANGED: " + rel);
      if (after.sha256 !== before.sha256) throw new Error("BACKUP_SOURCE_CONTENT_CHANGED: " + rel);
    }
    await r1cHook("afterRescan", { before: files, after: afterScan });

    const backupId = generateBackupId(kind, now);
    const manifest = {
      backupVersion: BACKUP_SCHEMA_VERSION,
      status: "complete", // 最后一步才写，异常退出时不会残留「complete」清单
      kind,
      id: backupId,
      createdAt: now,
      database: dbBackupRel,
      databaseSha256: dbSha,
      schemaVersion: SCHEMA_VERSION,
      requiredTables: TABLE_NAMES,
      files: manifestFiles,
      sourceDataDir: path.resolve(dataDir)
    };
    await writeFile(path.join(tempDir, MANIFEST_FILENAME), JSON.stringify(manifest, null, 2) + "\n", "utf8");

    // 5) 落盘后完整校验（含 DB 可打开/完整性/结构）。
    const verification = await verifyBackupDir(tempDir, { expectedKind: kind, backupRoot });
    if (!verification.ok) {
      throw new Error("BACKUP_VERIFY_FAILED: " + verification.errors.join("; "));
    }

    // 6) 原子发布：临时目录 rename 到正式备份目录。
    const finalDir = path.join(backupRoot, kind, backupId);
    await mkdir(path.dirname(finalDir), { recursive: true });
    await renameWithRetry(tempDir, finalDir);

    // 7) 应用保留策略（清理失败不影响本次有效备份）。
    const retentionErrors = [];
    if (runRetention) {
      try { await pruneBackups({ backupRoot, dailyKeep: DEFAULT_DAILY_KEEP, weeklyKeep: DEFAULT_WEEKLY_KEEP }); }
      catch (error) { retentionErrors.push(String(error?.message || error)); }
    }

    return { ok: true, backupDir: finalDir, manifest, checks: verification.checks, retentionErrors };
  } catch (error) {
    // 失败：删除临时目录，保留原有有效备份。
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    if (db) { try { closeDatabase(db); } catch { /* ignore */ } }
    await lock.release().catch(() => {});
  }
}

// 清理旧备份（超出保留策略）。只删除 <backupRoot>/<kind>/<id> 下带有效 manifest 的备份目录，
// 且绝不删除正在使用的临时目录或锁文件。清理失败逐个记录，不中断整体。
export async function pruneBackups({
  backupRoot: backupRootOverride,
  dailyKeep = DEFAULT_DAILY_KEEP,
  weeklyKeep = DEFAULT_WEEKLY_KEEP
} = {}) {
  const backupRoot = resolveBackupRoot(backupRootOverride);
  const entries = [];
  const errors = [];
  for (const kind of KINDS) {
    const kindDir = path.join(backupRoot, kind);
    let dirs;
    try { dirs = await readdir(kindDir, { withFileTypes: true }); }
    catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      try {
        const manifest = JSON.parse(await readFile(path.join(kindDir, d.name, MANIFEST_FILENAME), "utf8"));
        if (manifest.status === "complete" && manifest.kind === kind) {
          entries.push({ id: d.name, kind, createdAt: manifest.createdAt, dir: path.join(kindDir, d.name) });
        }
      } catch { /* 无有效 manifest 的目录不参与保留策略，也不删除 */ }
    }
  }
  const { removeIds } = applyRetention(entries, { dailyKeep, weeklyKeep });
  for (const entry of entries.filter((e) => removeIds.includes(e.id))) {
    try {
      await rm(entry.dir, { recursive: true, force: true });
    } catch (error) {
      errors.push({ id: entry.id, error: String(error?.message || error) });
    }
  }
  return { removed: entries.filter((e) => removeIds.includes(e.id)).map((e) => e.id), errors };
}

// 列出所有有效备份（供恢复/诊断）。
export async function listBackups({ backupRoot: backupRootOverride } = {}) {
  const backupRoot = resolveBackupRoot(backupRootOverride);
  const result = [];
  for (const kind of KINDS) {
    const kindDir = path.join(backupRoot, kind);
    let dirs;
    try { dirs = await readdir(kindDir, { withFileTypes: true }); }
    catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      try {
        const manifest = JSON.parse(await readFile(path.join(kindDir, d.name, MANIFEST_FILENAME), "utf8"));
        if (manifest.status === "complete") result.push({ id: d.name, kind, createdAt: manifest.createdAt, dir: path.join(kindDir, d.name), manifest });
      } catch { /* ignore invalid */ }
    }
  }
  return result.sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
}
