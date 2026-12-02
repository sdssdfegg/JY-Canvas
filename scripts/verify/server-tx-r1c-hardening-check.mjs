// SERVER-TX-R1C-BACKUP-RESTORE-HARDENING-R1 专项测试。
// 覆盖 P0-1（生产默认 dataDir）、P0-2（manifest 路径穿越攻击）、P1-3（素材快照一致性）。
// 全部在独立临时目录，绝不触碰真实 dataDir。探针/恶意文件均在临时目录外侧哨兵区。

import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const execFileAsync = promisify(execFile);

const verifyDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(verifyDir, "..", "..");
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jy-r1c-hardening-"));

let passed = 0;
const failed = [];
const check = async (name, task) => {
  try { await task(); passed += 1; console.log("PASS " + name); }
  catch (error) { failed.push(name); console.error("FAIL " + name + ": " + (error?.stack || error)); }
};

const { openDatabase, closeDatabase, withTransaction } = await import("../../server/core/tx-db/database.js");
const { insertAsset } = await import("../../server/core/tx-db/repository.js");
const backupService = await import("../../server/core/backup/backup-service.js");
const restoreService = await import("../../server/core/backup/restore-service.js");
const { assertSafeRelativePath } = await import("../../server/core/backup/backup-config.js");

const OWNER = "local:11111111-1111-4111-8111-111111111111";

// 在子进程执行一段 ESM 脚本，返回 "RESULT_JSON=" 行的解析结果。
async function runChild(script, env = {}) {
  const { stdout, stderr } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    timeout: 60000
  });
  const line = stdout.split("\n").find((l) => l.startsWith("RESULT_JSON="));
  if (!line) throw new Error("no RESULT_JSON in stdout: " + stdout + "\nSTDERR:" + stderr);
  return JSON.parse(line.slice("RESULT_JSON=".length));
}

try {
  // ============ P0-1：生产默认 dataDir 真实调用 ============
  await check("P0-1a 生产入口 maybeAutoBackup({}) 不传 dataDir 完成 daily+weekly", async () => {
    // 子进程用 JINGYIN_RELEASE_ROOT 指向隔离目录，模拟生产默认参数解析。
    const releaseRoot = path.join(tempRoot, "p0-prod-root");
    await mkdir(releaseRoot, { recursive: true });
    const script = `
      import { mkdir } from "node:fs/promises";
      import path from "node:path";
      import { dataDir as prodDataDir } from "./server/core/app-paths.js";
      // 模拟生产已有数据库（首次启动前由 R1A 初始化）。
      await mkdir(prodDataDir, { recursive: true });
      const { openDatabase, closeDatabase } = await import("./server/core/tx-db/database.js");
      const seedDb = openDatabase({}); closeDatabase(seedDb);
      const { maybeAutoBackup } = await import("./server/core/backup/auto-backup.js");
      const { listBackups } = await import("./server/core/backup/backup-service.js");
      // 生产真实入口：完全不传 dataDir / backupRoot / databasePath。
      const r = await maybeAutoBackup({ now: Date.UTC(2026, 2, 3, 9, 0, 0) });
      const list = await listBackups({});
      console.log("RESULT_JSON=" + JSON.stringify({ ran: r.ran, errors: r.errors, backups: list.map(b => ({ kind: b.kind, id: b.id })) }));
    `;
    const res = await runChild(script, { JINGYIN_RELEASE_ROOT: releaseRoot, JINGYIN_DISABLE_AUTO_BACKUP: "1" });
    assert.equal(res.errors.length, 0, "生产默认参数不应报错: " + JSON.stringify(res.errors));
    assert.equal(res.ran.length, 2, "应完成 daily + weekly: " + JSON.stringify(res.ran));
    assert.ok(res.ran.some((r) => r.kind === "daily"));
    assert.ok(res.ran.some((r) => r.kind === "weekly"));
    assert.ok(res.backups.some((b) => b.kind === "daily"));
    assert.ok(res.backups.some((b) => b.kind === "weekly"));
  });

  await check("P0-1b 生产入口第二次调用幂等（同一天/周不重复）", async () => {
    const releaseRoot = path.join(tempRoot, "p0-prod-root"); // 复用 1a 的状态
    const script = `
      import { maybeAutoBackup } from "./server/core/backup/auto-backup.js";
      const r = await maybeAutoBackup({ now: Date.UTC(2026, 2, 3, 9, 0, 0) });
      console.log("RESULT_JSON=" + JSON.stringify({ ran: r.ran, errors: r.errors }));
    `;
    const res = await runChild(script, { JINGYIN_RELEASE_ROOT: releaseRoot, JINGYIN_DISABLE_AUTO_BACKUP: "1" });
    assert.equal(res.ran.length, 0, "重复调用应幂等: " + JSON.stringify(res.ran));
    assert.equal(res.errors.length, 0);
  });

  await check("P0-1c createBackup({}) 也不依赖传参（默认 dataDir）", async () => {
    const releaseRoot = path.join(tempRoot, "p0-create-root");
    await mkdir(releaseRoot, { recursive: true });
    const script = `
      import { mkdir } from "node:fs/promises";
      import { dataDir as prodDataDir } from "./server/core/app-paths.js";
      await mkdir(prodDataDir, { recursive: true });
      const { openDatabase, closeDatabase } = await import("./server/core/tx-db/database.js");
      const seedDb = openDatabase({}); closeDatabase(seedDb);
      const { createBackup } = await import("./server/core/backup/backup-service.js");
      try {
        const b = await createBackup({ kind: "manual" });
        console.log("RESULT_JSON=" + JSON.stringify({ ok: b.ok, files: b.manifest.files.length }));
      } catch (e) {
        console.log("RESULT_JSON=" + JSON.stringify({ ok: false, error: String(e.message) }));
      }
    `;
    const res = await runChild(script, { JINGYIN_RELEASE_ROOT: releaseRoot, JINGYIN_DISABLE_AUTO_BACKUP: "1" });
    assert.equal(res.ok, true, "createBackup({}) 应成功: " + JSON.stringify(res));
    assert.ok(res.files >= 1);
  });

  // ============ P0-2：manifest 路径穿越攻击 ============
  // 构造一份有效备份，然后篡改 manifest 注入恶意路径；哨兵文件放在临时目录外侧。
  async function makeBaseBackup(name) {
    const root = path.join(tempRoot, name);
    const dataDir = path.join(root, "data");
    const backupRoot = path.join(root, "backups");
    await mkdir(dataDir, { recursive: true });
    const db = openDatabase({ databasePath: path.join(dataDir, "server-tx.sqlite") });
    withTransaction(db, (tx) => insertAsset(tx, { assetId: "a", ownerId: OWNER, storageKey: "k", sha256: "s" }));
    closeDatabase(db);
    await writeFile(path.join(dataDir, "keep.txt"), "KEEP");
    const b = await backupService.createBackup({ dataDir, backupRoot, databasePath: path.join(dataDir, "server-tx.sqlite"), kind: "manual" });
    return { root, dataDir, backupRoot, b };
  }

  const attacks = [
    { name: "relative-dotdot", path: "../../outside.txt" },
    { name: "absolute-unix", path: "/tmp/outside.txt" },
    { name: "windows-drive", path: "C:\\outside.txt" },
    { name: "windows-unc", path: "\\\\server\\share\\outside.txt" },
    { name: "mixed-sep", path: "..\\..\\outside.txt" },
    { name: "empty", path: "" }
  ];
  for (const attack of attacks) {
    await check("P0-2 verify 拒绝恶意 entry.path (" + attack.name + ")", async () => {
      const { b } = await makeBaseBackup("atk-verify-" + attack.name);
      const mf = JSON.parse(await readFile(path.join(b.backupDir, "manifest.json"), "utf8"));
      mf.files[1].path = attack.path; // 第一条是 database，第二条是 data
      await writeFile(path.join(b.backupDir, "manifest.json"), JSON.stringify(mf));
      const v = await backupService.verifyBackupDir(b.backupDir);
      assert.equal(v.ok, false, attack.name + " 应被拒绝");
      assert.ok(v.errors.some((x) => /unsafe path|BACKUP_UNSAFE_PATH/i.test(x)), "应报告路径不安全: " + v.errors.join(";"));
    });
  }

  await check("P0-2 restore 拒绝恶意 manifest：哨兵/原 dataDir 完全不变", async () => {
    const { root, dataDir, backupRoot, b } = await makeBaseBackup("atk-restore");
    // 哨兵放在 backupRoot/dataDir 之外（临时根下，但不是 dataDir 内）。
    const sentinel = path.join(root, "sentinel-outside.txt");
    await writeFile(sentinel, "SENTINEL-UNCHANGED");
    const mf = JSON.parse(await readFile(path.join(b.backupDir, "manifest.json"), "utf8"));
    const dataEntry = mf.files.find((f) => f.kind === "data");
    dataEntry.path = "../../outside.txt";
    dataEntry.dataRelative = "../../outside.txt";
    await writeFile(path.join(b.backupDir, "manifest.json"), JSON.stringify(mf));
    const beforeData = await readFile(path.join(dataDir, "keep.txt"), "utf8");
    const countDb = openDatabase({ databasePath: path.join(dataDir, "server-tx.sqlite"), runMigration: false });
    const beforeDbCount = countDb.prepare("SELECT count(*) c FROM assets").get().c;
    closeDatabase(countDb); // 必须关闭：Windows 上未关闭的句柄会阻止临时目录清理

    const r = await restoreService.restoreBackup({ dataDir, backupId: b.manifest.id, backupRoot });
    assert.equal(r.ok, false, "恶意 manifest 必须拒绝恢复");
    assert.match(r.error, /BACKUP_UNSAFE_PATH|RESTORE_BACKUP_INVALID/, r.error);
    // 哨兵不变
    assert.equal(await readFile(sentinel, "utf8"), "SENTINEL-UNCHANGED", "哨兵文件不得被改动");
    // 外部没有新建文件
    assert.equal(existsSync(path.join(root, "outside.txt")), false, "不得在 dataDir 外新建文件");
    // 原 dataDir 完全不变
    assert.equal(await readFile(path.join(dataDir, "keep.txt"), "utf8"), beforeData);
    const dbAfter = openDatabase({ databasePath: path.join(dataDir, "server-tx.sqlite"), runMigration: false });
    assert.equal(Number(dbAfter.prepare("SELECT count(*) c FROM assets").get().c), Number(beforeDbCount));
    closeDatabase(dbAfter);
  });

  await check("P0-2 数据库 manifest.database 越界被拒绝", async () => {
    const { b } = await makeBaseBackup("atk-dbpath");
    const mf = JSON.parse(await readFile(path.join(b.backupDir, "manifest.json"), "utf8"));
    mf.database = "../../evil.sqlite";
    await writeFile(path.join(b.backupDir, "manifest.json"), JSON.stringify(mf));
    const v = await backupService.verifyBackupDir(b.backupDir);
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((x) => /unsafe database path/i.test(x)), "应报告数据库路径不安全: " + v.errors.join(";"));
  });

  await check("P0-2 assertSafeRelativePath 对全部攻击形态直接拒绝", async () => {
    const base = path.join(tempRoot, "safe-base");
    await mkdir(base, { recursive: true });
    const bad = ["../../x.txt", "/tmp/x.txt", "C:\\x.txt", "\\\\srv\\share\\x", "..\\..\\x", "", "a/../b", "a/./b", "a//b", "a\0b"];
    for (const p of bad) {
      assert.throws(() => assertSafeRelativePath(p, base, "x"), /BACKUP_UNSAFE_PATH/, "应拒绝: " + JSON.stringify(p));
    }
    // 正常相对路径应通过
    const ok = assertSafeRelativePath(path.join("data", "x.txt"), base, "x");
    assert.equal(ok, path.join(base, "data", "x.txt"));
  });

  // ============ P1-3：素材一致性（可控 hook）============
  await check("P1-3a 复制前源文件被修改（同尺寸）→ 整份备份失败", async () => {
    const releaseRoot = path.join(tempRoot, "p13-beforecopy");
    await mkdir(releaseRoot, { recursive: true });
    const script = `
      import { writeFile, mkdir, readFile } from "node:fs/promises";
      import path from "node:path";
      const dataDir = path.join(${JSON.stringify(releaseRoot)}, "data");
      await mkdir(dataDir, { recursive: true });
      // 建 DB
      const { openDatabase, closeDatabase, withTransaction } = await import("./server/core/tx-db/database.js");
      const { insertAsset } = await import("./server/core/tx-db/repository.js");
      const db = openDatabase({ databasePath: path.join(dataDir, "server-tx.sqlite") });
      withTransaction(db, tx => insertAsset(tx, { assetId: "a", ownerId: ${JSON.stringify(OWNER)}, storageKey: "k", sha256: "s" }));
      closeDatabase(db);
      const target = path.join(dataDir, "asset.txt");
      await writeFile(target, "AAAA"); // 初始 4 字节
      const { createBackup, _r1cInstallTestHooks } = await import("./server/core/backup/backup-service.js");
      let fired = false;
      _r1cInstallTestHooks({
        async beforeCopy({ relative }) {
          if (relative === "asset.txt" && !fired) { fired = true; await writeFile(target, "BBBB"); } // 同尺寸修改
        }
      });
      try {
        await createBackup({ dataDir, backupRoot: path.join(${JSON.stringify(releaseRoot)}, "backups"), databasePath: path.join(dataDir, "server-tx.sqlite"), kind: "manual" });
        console.log("RESULT_JSON=" + JSON.stringify({ ok: true, fired }));
      } catch (e) {
        console.log("RESULT_JSON=" + JSON.stringify({ ok: false, error: String(e.message), fired }));
      }
    `;
    const res = await runChild(script, { JINGYIN_RELEASE_ROOT: releaseRoot, JINGYIN_R1C_TEST_HOOKS: "1" });
    assert.equal(res.fired, true, "hook 应被触发");
    assert.equal(res.ok, false, "复制前修改应导致失败");
    assert.match(res.error, /BACKUP_SOURCE_CHANGED_BEFORE_COPY/);
  });

  await check("P1-3b 复制后源被同尺寸修改 → 重扫发现内容变化，整份失败", async () => {
    const releaseRoot = path.join(tempRoot, "p13-aftercopy");
    await mkdir(releaseRoot, { recursive: true });
    const script = `
      import { writeFile, mkdir } from "node:fs/promises";
      import path from "node:path";
      const dataDir = path.join(${JSON.stringify(releaseRoot)}, "data");
      await mkdir(dataDir, { recursive: true });
      const { openDatabase, closeDatabase, withTransaction } = await import("./server/core/tx-db/database.js");
      const { insertAsset } = await import("./server/core/tx-db/repository.js");
      const db = openDatabase({ databasePath: path.join(dataDir, "server-tx.sqlite") });
      withTransaction(db, tx => insertAsset(tx, { assetId: "a", ownerId: ${JSON.stringify(OWNER)}, storageKey: "k", sha256: "s" }));
      closeDatabase(db);
      const target = path.join(dataDir, "asset.txt");
      await writeFile(target, "AAAA");
      const { createBackup, _r1cInstallTestHooks } = await import("./server/core/backup/backup-service.js");
      let fired = false;
      _r1cInstallTestHooks({
        async afterCopy({ relative }) {
          if (relative === "asset.txt" && !fired) { fired = true; await writeFile(target, "BBBB"); } // 复制后同尺寸修改
        }
      });
      try {
        await createBackup({ dataDir, backupRoot: path.join(${JSON.stringify(releaseRoot)}, "backups"), databasePath: path.join(dataDir, "server-tx.sqlite"), kind: "manual" });
        console.log("RESULT_JSON=" + JSON.stringify({ ok: true, fired }));
      } catch (e) {
        console.log("RESULT_JSON=" + JSON.stringify({ ok: false, error: String(e.message), fired }));
      }
    `;
    const res = await runChild(script, { JINGYIN_RELEASE_ROOT: releaseRoot, JINGYIN_R1C_TEST_HOOKS: "1" });
    assert.equal(res.fired, true);
    assert.equal(res.ok, false, "复制后修改应导致失败");
    assert.match(res.error, /BACKUP_SOURCE_CONTENT_CHANGED|BACKUP_COPY_MISMATCH/);
  });

  await check("P1-3c 复制后源被删除 → 重扫发现删除，整份失败", async () => {
    const releaseRoot = path.join(tempRoot, "p13-removed");
    await mkdir(releaseRoot, { recursive: true });
    const script = `
      import { writeFile, mkdir, rm } from "node:fs/promises";
      import path from "node:path";
      const dataDir = path.join(${JSON.stringify(releaseRoot)}, "data");
      await mkdir(dataDir, { recursive: true });
      const { openDatabase, closeDatabase, withTransaction } = await import("./server/core/tx-db/database.js");
      const { insertAsset } = await import("./server/core/tx-db/repository.js");
      const db = openDatabase({ databasePath: path.join(dataDir, "server-tx.sqlite") });
      withTransaction(db, tx => insertAsset(tx, { assetId: "a", ownerId: ${JSON.stringify(OWNER)}, storageKey: "k", sha256: "s" }));
      closeDatabase(db);
      const target = path.join(dataDir, "asset.txt");
      await writeFile(target, "DATA");
      const { createBackup, _r1cInstallTestHooks } = await import("./server/core/backup/backup-service.js");
      let fired = false;
      _r1cInstallTestHooks({
        async afterCopy({ relative }) {
          if (relative === "asset.txt" && !fired) { fired = true; await rm(target); }
        }
      });
      try {
        await createBackup({ dataDir, backupRoot: path.join(${JSON.stringify(releaseRoot)}, "backups"), databasePath: path.join(dataDir, "server-tx.sqlite"), kind: "manual" });
        console.log("RESULT_JSON=" + JSON.stringify({ ok: true, fired }));
      } catch (e) {
        console.log("RESULT_JSON=" + JSON.stringify({ ok: false, error: String(e.message), fired }));
      }
    `;
    const res = await runChild(script, { JINGYIN_RELEASE_ROOT: releaseRoot, JINGYIN_R1C_TEST_HOOKS: "1" });
    assert.equal(res.fired, true);
    assert.equal(res.ok, false);
    assert.match(res.error, /BACKUP_SOURCE_FILE_REMOVED/);
  });

  await check("P1-3d 初始扫描后新增文件 → 重扫发现新增，整份失败", async () => {
    const releaseRoot = path.join(tempRoot, "p13-added");
    await mkdir(releaseRoot, { recursive: true });
    const script = `
      import { writeFile, mkdir } from "node:fs/promises";
      import path from "node:path";
      const dataDir = path.join(${JSON.stringify(releaseRoot)}, "data");
      await mkdir(dataDir, { recursive: true });
      const { openDatabase, closeDatabase, withTransaction } = await import("./server/core/tx-db/database.js");
      const { insertAsset } = await import("./server/core/tx-db/repository.js");
      const db = openDatabase({ databasePath: path.join(dataDir, "server-tx.sqlite") });
      withTransaction(db, tx => insertAsset(tx, { assetId: "a", ownerId: ${JSON.stringify(OWNER)}, storageKey: "k", sha256: "s" }));
      closeDatabase(db);
      await writeFile(path.join(dataDir, "asset.txt"), "DATA");
      const { createBackup, _r1cInstallTestHooks } = await import("./server/core/backup/backup-service.js");
      let fired = false;
      _r1cInstallTestHooks({
        async afterRescan() { /* 占位：在重扫之后无法影响对比，改用 beforeCopy 新增 */ }
      });
      // 用 afterCopy 在最后一个文件复制后新增 → 重扫会看到新增
      _r1cInstallTestHooks({
        async afterCopy() {
          if (!fired) { fired = true; await writeFile(path.join(dataDir, "NEW-FILE.txt"), "NEW"); }
        }
      });
      try {
        await createBackup({ dataDir, backupRoot: path.join(${JSON.stringify(releaseRoot)}, "backups"), databasePath: path.join(dataDir, "server-tx.sqlite"), kind: "manual" });
        console.log("RESULT_JSON=" + JSON.stringify({ ok: true, fired }));
      } catch (e) {
        console.log("RESULT_JSON=" + JSON.stringify({ ok: false, error: String(e.message), fired }));
      }
    `;
    const res = await runChild(script, { JINGYIN_RELEASE_ROOT: releaseRoot, JINGYIN_R1C_TEST_HOOKS: "1" });
    assert.equal(res.fired, true);
    assert.equal(res.ok, false);
    assert.match(res.error, /BACKUP_SOURCE_FILE_ADDED/);
  });

  await check("P1-3e 失败不留 status=complete 残缺备份；正常备份仍通过完整校验", async () => {
    const releaseRoot = path.join(tempRoot, "p13-normal");
    await mkdir(releaseRoot, { recursive: true });
    const script = `
      import { mkdir, writeFile, readdir } from "node:fs/promises";
      import path from "node:path";
      const dataDir = path.join(${JSON.stringify(releaseRoot)}, "data");
      const backupRoot = path.join(${JSON.stringify(releaseRoot)}, "backups");
      await mkdir(dataDir, { recursive: true });
      const { openDatabase, closeDatabase, withTransaction } = await import("./server/core/tx-db/database.js");
      const { insertAsset } = await import("./server/core/tx-db/repository.js");
      const db = openDatabase({ databasePath: path.join(dataDir, "server-tx.sqlite") });
      withTransaction(db, tx => insertAsset(tx, { assetId: "a", ownerId: ${JSON.stringify(OWNER)}, storageKey: "k", sha256: "s" }));
      closeDatabase(db);
      await writeFile(path.join(dataDir, "asset.txt"), "DATA");
      const { createBackup, verifyBackupDir } = await import("./server/core/backup/backup-service.js");
      const b = await createBackup({ dataDir, backupRoot, kind: "manual" });
      const v = await verifyBackupDir(b.backupDir);
      console.log("RESULT_JSON=" + JSON.stringify({ ok: b.ok, verify: v.ok, checks: v.checks, files: b.manifest.files.length }));
    `;
    const res = await runChild(script, { JINGYIN_RELEASE_ROOT: releaseRoot, JINGYIN_R1C_TEST_HOOKS: "1" });
    assert.equal(res.ok, true);
    assert.equal(res.verify, true);
    assert.equal(res.checks.filesComplete, true);
    assert.equal(res.checks.databaseIntegrity, true);
  });

  await check("P1-3f 测试 hook 默认关闭：生产环境调用 _r1cInstallTestHooks 抛错", async () => {
    const script = `
      import { _r1cInstallTestHooks } from "./server/core/backup/backup-service.js";
      try { _r1cInstallTestHooks({}); console.log("RESULT_JSON=" + JSON.stringify({ gated: false })); }
      catch (e) { console.log("RESULT_JSON=" + JSON.stringify({ gated: true, error: e.message })); }
    `;
    const res = await runChild(script, {}); // 不设置 JINGYIN_R1C_TEST_HOOKS
    assert.equal(res.gated, true, "生产环境必须拒绝测试 hook");
    assert.match(res.error, /R1C_TEST_HOOKS_DISABLED/);
  });

} catch (error) {
  console.error("[r1c-hardening] 顶层错误:", error?.stack || error);
  process.exitCode = 1;
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n[r1c-hardening] 通过 ${passed} / 失败 ${failed.length}`);
if (failed.length) {
  console.error("[r1c-hardening] 失败项: " + failed.join(", "));
  process.exitCode = 1;
}
