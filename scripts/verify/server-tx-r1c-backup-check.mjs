// SERVER-TX-R1C-LOCAL-BACKUP-RESTORE-FOUNDATION 专项测试。
// 全部使用独立临时目录，绝不触碰真实 dataDir / 真实素材。
// 覆盖任务 §六 A-R：真实创建数据 → 备份 → 破坏 → 恢复 → 对比。

import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const execFileAsync = promisify(execFile);
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const verifyDirAbs = path.dirname(fileURLToPath(import.meta.url));
const readdirPromise = readdir;
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jy-r1c-backup-"));

let passed = 0;
const failed = [];
const check = async (name, task) => {
  try { await task(); passed += 1; console.log("PASS " + name); }
  catch (error) { failed.push(name); console.error("FAIL " + name + ": " + (error?.stack || error)); }
};

const { openDatabase, closeDatabase, withTransaction, checkIntegrity, describeDatabase } = await import("../../server/core/tx-db/database.js");
const { insertAsset } = await import("../../server/core/tx-db/repository.js");
const { initializeInstallationIdentity } = await import("../../server/core/identity/installation-identity.js");
const backupService = await import("../../server/core/backup/backup-service.js");
const restoreService = await import("../../server/core/backup/restore-service.js");
const { resolveBackupRoot, applyRetention } = await import("../../server/core/backup/backup-config.js");
const { maybeAutoBackup } = await import("../../server/core/backup/auto-backup.js");
const { SCHEMA_VERSION } = await import("../../server/core/tx-db/schema.js");

const OWNER = "local:11111111-1111-4111-8111-111111111111";

function env(name) { return path.join(tempRoot, name); }
function mkData(name) {
  const root = env(name);
  const dataDir = path.join(root, "data");
  const backupRoot = path.join(root, "backups");
  return { root, dataDir, backupRoot, dbPath: path.join(dataDir, "server-tx.sqlite") };
}
async function fresh(name) {
  const e = mkData(name);
  await mkdir(e.dataDir, { recursive: true });
  return e;
}
async function seedDb(dbPath, count = 1) {
  const db = openDatabase({ databasePath: dbPath });
  for (let i = 0; i < count; i++) {
    withTransaction(db, (tx) => insertAsset(tx, {
      assetId: "asset-" + i, ownerId: OWNER, storageKey: "detail-assets/f" + i + ".png",
      sha256: "sha-" + i, sizeBytes: 100 + i
    }));
  }
  closeDatabase(db);
}
function countAssets(dbPath) {
  const db = openDatabase({ databasePath: dbPath, runMigration: false });
  const n = db.prepare("SELECT count(*) c FROM assets").get().c;
  closeDatabase(db);
  return Number(n);
}
async function writeAsset(dataDir, rel, content) {
  const abs = path.join(dataDir, rel);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, content, "utf8");
  return abs;
}

try {
  // ===== A 正常创建备份 =====
  await check("A 正常创建备份（DB+身份+素材+JSON，manifest 完整）", async () => {
    const e = await fresh("a-normal");
    await initializeInstallationIdentity({ dataDir: e.dataDir });
    await seedDb(e.dbPath, 2);
    await writeAsset(e.dataDir, "detail-assets/index.json", '[{"id":"x"}]');
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    assert.equal(b.ok, true);
    assert.ok(existsSync(path.join(b.backupDir, "manifest.json")));
    assert.ok(existsSync(path.join(b.backupDir, "database", "server-tx.sqlite")));
    assert.ok(existsSync(path.join(b.backupDir, "data", "installation.json")));
    assert.ok(existsSync(path.join(b.backupDir, "data", "detail-assets", "index.json")));
    const v = await backupService.verifyBackupDir(b.backupDir);
    assert.equal(v.ok, true, JSON.stringify(v.checks) + " errors=" + v.errors.join(";"));
  });

  // ===== B 空数据库备份 =====
  await check("B 空数据库（仅 schema）可备份并通过校验", async () => {
    const e = await fresh("b-empty-db");
    const db = openDatabase({ databasePath: e.dbPath });
    closeDatabase(db); // 空库但已有 schema
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    assert.equal(b.ok, true);
    const v = await backupService.verifyBackupDir(b.backupDir);
    assert.equal(v.ok, true);
    assert.equal(v.checks.schemaValid, true);
  });

  // ===== C 有数据库记录的备份 =====
  await check("C 有记录数据库备份：serialize 快照含全部记录", async () => {
    const e = await fresh("c-records");
    await seedDb(e.dbPath, 5);
    assert.equal(countAssets(e.dbPath), 5);
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    assert.equal(b.ok, true);
    const dbFile = path.join(b.backupDir, "database", "server-tx.sqlite");
    const db = openDatabase({ databasePath: dbFile, runMigration: false });
    assert.equal(Number(db.prepare("SELECT count(*) c FROM assets").get().c), 5, "备份库应含 5 条记录");
    closeDatabase(db);
  });

  // ===== D 有素材文件的备份 =====
  await check("D 素材目录/JSON 索引纳入备份清单且校验通过", async () => {
    const e = await fresh("d-assets");
    await seedDb(e.dbPath, 1);
    await writeAsset(e.dataDir, "reference-assets/ref1.png", "PNGDATA1");
    await writeAsset(e.dataDir, "detail-assets/index.json", '[{"id":"a"}]');
    await writeAsset(e.dataDir, "history.json", "{}");
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    const dataFiles = b.manifest.files.filter((f) => f.kind === "data").map((f) => f.dataRelative).sort();
    assert.ok(dataFiles.includes(path.join("reference-assets", "ref1.png")), "清单=" + dataFiles.join(","));
    assert.ok(dataFiles.includes(path.join("detail-assets", "index.json")));
    assert.ok(dataFiles.includes("history.json"));
    assert.equal(b.ok, true);
  });

  // ===== E WAL 存在时的一致性备份 =====
  await check("E WAL 未 checkpoint 时的 serialize 快照一致性", async () => {
    const e = await fresh("e-wal");
    const db = openDatabase({ databasePath: e.dbPath });
    const mode = db.prepare("PRAGMA journal_mode").get().journal_mode;
    assert.equal(String(mode).toLowerCase(), "wal", "数据库应为 WAL 模式");
    withTransaction(db, (tx) => insertAsset(tx, { assetId: "wal-a", ownerId: OWNER, storageKey: "k-wal", sha256: "s" }));
    // 不 checkpoint，直接备份（serialize 应包含 WAL 中已提交事务）
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    assert.equal(b.ok, true);
    const bakDb = openDatabase({ databasePath: path.join(b.backupDir, "database", "server-tx.sqlite"), runMigration: false });
    assert.equal(Number(bakDb.prepare("SELECT count(*) c FROM assets WHERE asset_id='wal-a'").get().c), 1);
    closeDatabase(bakDb);
    closeDatabase(db);
  });

  // ===== F 备份期间模拟异常退出 =====
  await check("F 异常退出残留的临时目录不被当作有效备份", async () => {
    const e = await fresh("f-crash");
    await seedDb(e.dbPath, 1);
    // 模拟一个崩溃残留：临时目录有 manifest 但 status=incomplete，且无数据库。
    const crashTmp = path.join(e.backupRoot, ".backup-tmp-crashed");
    await mkdir(path.join(crashTmp, "database"), { recursive: true });
    await writeFile(path.join(crashTmp, "manifest.json"), JSON.stringify({ status: "incomplete", backupVersion: 1, files: [] }));
    const v = await backupService.verifyBackupDir(crashTmp);
    assert.equal(v.ok, false, "不完整临时备份不得通过校验");
    const list = await backupService.listBackups({ backupRoot: e.backupRoot });
    assert.equal(list.length, 0, "崩溃残留不得出现在有效备份列表");
    // 之后正常备份仍成功
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    assert.equal(b.ok, true);
  });

  // ===== G 备份文件损坏检测 =====
  await check("G 备份数据库被篡改后 verify 检测失败", async () => {
    const e = await fresh("g-corrupt");
    await seedDb(e.dbPath, 1);
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    await writeFile(path.join(b.backupDir, "database", "server-tx.sqlite"), "CORRUPTED");
    const v = await backupService.verifyBackupDir(b.backupDir);
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((x) => /sha256|size|database open|integrity/i.test(x)), "应报告具体损坏: " + v.errors.join(";"));
  });

  // ===== H 缺失素材检测 =====
  await check("H 备份素材文件缺失时 verify 检测失败", async () => {
    const e = await fresh("h-missing-asset");
    await seedDb(e.dbPath, 1);
    await writeAsset(e.dataDir, "detail-assets/index.json", '[{"id":"a"}]');
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    await rm(path.join(b.backupDir, "data", "detail-assets", "index.json"));
    const v = await backupService.verifyBackupDir(b.backupDir);
    assert.equal(v.ok, false);
    assert.equal(v.checks.filesComplete, false);
    assert.ok(v.errors.some((x) => /missing file/i.test(x)));
  });

  // ===== I 备份元数据损坏检测 =====
  await check("I manifest 损坏/版本不符时 verify 明确失败", async () => {
    const e = await fresh("i-bad-manifest");
    await seedDb(e.dbPath, 1);
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    const mf = path.join(b.backupDir, "manifest.json");
    await writeFile(mf, "{not json");
    const v1 = await backupService.verifyBackupDir(b.backupDir);
    assert.equal(v1.ok, false);
    assert.ok(v1.errors.some((x) => /manifest/i.test(x)));
    // 版本不符：重新造一份有效备份再改版本
    const b2 = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    const mf2 = path.join(b2.backupDir, "manifest.json");
    const m2 = JSON.parse(await readFile(mf2, "utf8"));
    m2.backupVersion = 999;
    await writeFile(mf2, JSON.stringify(m2));
    const v2 = await backupService.verifyBackupDir(b2.backupDir);
    assert.equal(v2.ok, false);
    assert.equal(v2.checks.versionValid, false);
  });

  // ===== J 正常恢复（真实 备份→破坏→恢复→对比）=====
  let restoreCtx = null;
  await check("J 正常恢复：备份→破坏→恢复→数据库与素材逐项对比", async () => {
    const e = await fresh("j-restore");
    await initializeInstallationIdentity({ dataDir: e.dataDir });
    await seedDb(e.dbPath, 3);
    const beforeId = JSON.parse(await readFile(path.join(e.dataDir, "installation.json"), "utf8")).installationId;
    await writeAsset(e.dataDir, "detail-assets/index.json", '[{"id":"a1"}]');
    await writeAsset(e.dataDir, "reference-assets/r1.png", "IMAGE-BYTES");
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    assert.equal(b.ok, true);

    // 破坏：删记录、改素材、清空索引、删安装身份
    let db = openDatabase({ databasePath: e.dbPath });
    db.exec("DELETE FROM assets");
    closeDatabase(db);
    await writeAsset(e.dataDir, "detail-assets/index.json", "BROKEN");
    await rm(path.join(e.dataDir, "reference-assets", "r1.png"));
    await rm(path.join(e.dataDir, "installation.json"));
    assert.equal(countAssets(e.dbPath), 0);

    const r = await restoreService.restoreBackup({ dataDir: e.dataDir, backupId: b.manifest.id, backupRoot: e.backupRoot });
    assert.equal(r.ok, true, JSON.stringify(r));
    // 对比：数据库记录恢复
    assert.equal(countAssets(e.dbPath), 3, "应恢复 3 条记录");
    // 对比：素材与索引恢复
    assert.equal(await readFile(path.join(e.dataDir, "detail-assets", "index.json"), "utf8"), '[{"id":"a1"}]');
    assert.equal(await readFile(path.join(e.dataDir, "reference-assets", "r1.png"), "utf8"), "IMAGE-BYTES");
    // 对比：安装身份恢复
    const afterId = JSON.parse(await readFile(path.join(e.dataDir, "installation.json"), "utf8")).installationId;
    assert.equal(afterId, beforeId, "安装身份应随备份恢复");
    restoreCtx = { e, b, r };
  });

  // ===== K 恢复后数据库完整性检查 =====
  await check("K 恢复后数据库 integrity_check + schema 校验", async () => {
    const { e } = restoreCtx;
    const db = openDatabase({ databasePath: e.dbPath, runMigration: false, integrityCheck: false });
    assert.equal(checkIntegrity(db), true);
    const desc = describeDatabase(db);
    assert.equal(desc.version, SCHEMA_VERSION);
    assert.equal(desc.requiredTablesPresent, true);
    closeDatabase(db);
    assert.equal(restoreCtx.r.stages.databaseIntegrity, true);
    assert.equal(restoreCtx.r.stages.schemaValid, true);
  });

  // ===== L 恢复后素材文件校验 =====
  await check("L 恢复后素材文件逐文件 sha256 校验通过", async () => {
    const { r } = restoreCtx;
    assert.equal(r.stages.assetsComplete, true);
    assert.equal(r.filesRestored, r.manifest.files.length, "恢复文件数应等于清单数");
  });

  // ===== M 恢复中途失败及回滚保护 =====
  await check("M 恢复失败时回滚保护：现有数据未被破坏", async () => {
    const e = await fresh("m-rollback");
    await seedDb(e.dbPath, 2);
    await writeAsset(e.dataDir, "detail-assets/index.json", "ORIGINAL");
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    // 制造一个损坏的备份（篡改素材文件 sha）
    const mfPath = path.join(b.backupDir, "manifest.json");
    const mf = JSON.parse(await readFile(mfPath, "utf8"));
    const dataEntry = mf.files.find((f) => f.kind === "data");
    mf.files = mf.files.filter((f) => f !== dataEntry).concat({ ...dataEntry, sha256: "deadbeef" });
    await writeFile(mfPath, JSON.stringify(mf));
    const before = await readFile(path.join(e.dataDir, "detail-assets", "index.json"), "utf8");
    const beforeCount = countAssets(e.dbPath);
    // 恢复应失败（备份校验不过），且现有数据完好
    const r = await restoreService.restoreBackup({ dataDir: e.dataDir, backupId: b.manifest.id, backupRoot: e.backupRoot });
    assert.equal(r.ok, false, "损坏备份应拒绝恢复");
    assert.equal(await readFile(path.join(e.dataDir, "detail-assets", "index.json"), "utf8"), before, "原数据不得被破坏");
    assert.equal(countAssets(e.dbPath), beforeCount, "原数据库不得被破坏");
  });

  // ===== M2 恢复中途失败（staging 后、发布前）真实回滚 =====
  await check("M2 恢复发布前失败时真实回滚：dataDir 恢复到操作前状态", async () => {
    const e = await fresh("m2-rollback-staging");
    await seedDb(e.dbPath, 2);
    await writeAsset(e.dataDir, "detail-assets/index.json", "KEEP-ME");
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    const beforeCount = countAssets(e.dbPath);
    const beforeContent = await readFile(path.join(e.dataDir, "detail-assets", "index.json"), "utf8");

    // 子进程设置门控环境变量，执行真实 restoreBackup（在 staging 后注入失败）。
    const script = `
      import { restoreBackup } from ${JSON.stringify("file://" + path.join(verifyDirAbs, "..", "..", "server", "core", "backup", "restore-service.js"))};
      const r = await restoreBackup({ dataDir: ${JSON.stringify(e.dataDir)}, backupId: ${JSON.stringify(b.manifest.id)}, backupRoot: ${JSON.stringify(e.backupRoot)} });
      console.log("R1C_RESULT=" + JSON.stringify(r));
    `;
    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, JINGYIN_R1C_TEST_FAIL_AFTER_STAGING: "1" },
      cwd: process.cwd()
    });
    const line = stdout.split("\n").find((l) => l.startsWith("R1C_RESULT="));
    assert.ok(line, "子进程应输出结果: " + stdout);
    const r = JSON.parse(line.slice("R1C_RESULT=".length));
    assert.equal(r.ok, false, "注入失败应导致恢复失败");
    assert.match(r.error, /R1C_TEST_INJECTED_FAILURE_AFTER_STAGING/, "应走注入失败路径");
    assert.equal(r.rollbackSucceeded, true, "回滚应成功: " + JSON.stringify(r.rollbackErrors));
    // 关键：操作前数据完好
    assert.equal(await readFile(path.join(e.dataDir, "detail-assets", "index.json"), "utf8"), beforeContent, "原素材应回滚");
    assert.equal(countAssets(e.dbPath), beforeCount, "原数据库应回滚");
    // staging 与回滚点不残留半成品在 dataDir 位置
    const entries = await readdirPromise(e.root);
    assert.equal(entries.some((n) => n.includes(".r1c-restore-stage-")), false, "不应残留 staging");
  });

  // ===== N 多备份任务并发（锁）=====
  await check("N 并发备份任务：同一时刻只允许一个，第二个明确失败", async () => {
    const e = await fresh("n-concurrent");
    await seedDb(e.dbPath, 1);
    const acquire = (await import("../../server/core/backup/backup-lock.js")).acquireBackupLock;
    const lock1 = await acquire(e.backupRoot);
    let busy = false;
    try { await acquire(e.backupRoot); } catch (error) { busy = /BACKUP_BUSY/.test(error.message); }
    assert.equal(busy, true, "第二个任务应收到 BACKUP_BUSY");
    await lock1.release();
    const lock2 = await acquire(e.backupRoot);
    await lock2.release(); // 释放后可再次获取
  });

  // ===== O 自动保留策略 =====
  await check("O 自动保留策略：daily 7 / weekly 4，manual 不清", async () => {
    const entries = [];
    for (let i = 0; i < 10; i++) entries.push({ id: "daily-" + i, kind: "daily", createdAt: 1000 + i });
    for (let i = 0; i < 6; i++) entries.push({ id: "weekly-" + i, kind: "weekly", createdAt: 2000 + i });
    entries.push({ id: "manual-x", kind: "manual", createdAt: 1 });
    const { keepIds, removeIds } = applyRetention(entries, { dailyKeep: 7, weeklyKeep: 4 });
    assert.equal(keepIds.filter((x) => x.startsWith("daily-")).length, 7);
    assert.equal(keepIds.filter((x) => x.startsWith("weekly-")).length, 4);
    assert.ok(keepIds.includes("manual-x"), "manual 必须保留");
    assert.equal(removeIds.length, 5, "10-7 + 6-4 = 5 应被清理");
  });

  // ===== P 旧备份清理失败不影响有效备份 =====
  await check("P 清理旧备份时，损坏目录不影响有效备份", async () => {
    const e = await fresh("p-prune");
    await seedDb(e.dbPath, 1);
    const b1 = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, kind: "manual" });
    // 放一个无 manifest 的残留目录
    await mkdir(path.join(e.backupRoot, "daily", "orphan-dir"), { recursive: true });
    const v = await backupService.verifyBackupDir(b1.backupDir);
    assert.equal(v.ok, true, "有效备份不受孤儿目录影响");
    // prune 不会删除孤儿目录（无 manifest 不参与），也不会误删有效备份
    await backupService.pruneBackups({ backupRoot: e.backupRoot });
    assert.ok(existsSync(b1.backupDir), "有效备份不应被清理");
  });

  // ===== Q Windows 路径/文件占用：路径安全校验 =====
  await check("Q 备份根目录安全校验：拒绝 dataDir 重叠与危险目录", async () => {
    const e = await fresh("q-pathsafety");
    await mkdir(e.dataDir, { recursive: true });
    assert.throws(() => resolveBackupRoot(e.dataDir, e.dataDir), /OVERLAPS_DATA_DIR/, "备份根不得等于 dataDir");
    assert.throws(() => resolveBackupRoot(path.join(e.dataDir, "sub"), e.dataDir), /OVERLAPS_DATA_DIR/, "备份根不得在 dataDir 内");
    assert.throws(() => resolveBackupRoot(path.dirname(e.dataDir), e.dataDir), /OVERLAPS_DATA_DIR/, "备份根不得包含 dataDir");
    assert.throws(() => resolveBackupRoot(path.parse(e.dataDir).root, e.dataDir), /DANGEROUS/, "不得指向文件系统根");
    const good = resolveBackupRoot(e.backupRoot, e.dataDir);
    assert.ok(good.endsWith("backups"));
  });

  // ===== R Ubuntu/Windows 路径与权限：备份根不存在时自动创建 =====
  await check("R 备份根目录不存在时自动创建（跨平台路径）", async () => {
    const e = await fresh("r-mkdir");
    await seedDb(e.dbPath, 1);
    const deepBackupRoot = path.join(e.root, "deep", "nested", "backups");
    assert.equal(existsSync(deepBackupRoot), false);
    const b = await backupService.createBackup({ dataDir: e.dataDir, backupRoot: deepBackupRoot, databasePath: e.dbPath, kind: "manual" });
    assert.equal(b.ok, true);
    assert.ok(existsSync(path.join(deepBackupRoot, "manual")));
  });

  // ===== 自动备份（每日/每周）+ 失败不影响运行 =====
  await check("自动备份：每日/每周幂等 + 失败不影响调用", async () => {
    const e = await fresh("auto");
    await seedDb(e.dbPath, 1);
    const now = Date.UTC(2026, 0, 15, 12, 0, 0);
    const r1 = await maybeAutoBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, now });
    assert.equal(r1.ran.length, 2, "首次应创建 daily + weekly");
    assert.equal(r1.errors.length, 0);
    const r2 = await maybeAutoBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: e.dbPath, now });
    assert.equal(r2.ran.length, 0, "同一天/周不应重复备份");
    // 备份失败（数据库路径无效）不影响运行：返回错误而非抛出
    const r3 = await maybeAutoBackup({ dataDir: e.dataDir, backupRoot: e.backupRoot, databasePath: path.join(e.root, "nonexistent.sqlite"), now: now + 86400000, force: true });
    assert.equal(r3.errors.length, 2, "失败应被记录为错误而非抛出");
  });

  console.log(`\n[r1c-backup] 阶段1 通过 ${passed} / 失败 ${failed.length}`);
} catch (error) {
  console.error("[r1c-backup] 顶层错误:", error?.stack || error);
  process.exitCode = 1;
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n[r1c-backup] 最终通过 ${passed} / 失败 ${failed.length}`);
if (failed.length) {
  console.error("[r1c-backup] 失败项: " + failed.join(", "));
  process.exitCode = 1;
}
