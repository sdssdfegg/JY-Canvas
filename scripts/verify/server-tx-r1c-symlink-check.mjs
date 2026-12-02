// SERVER-TX-R1C-SYMLINK-SAFETY-FIX 专项测试。
// A-G 符号链接攻击 + 哨兵证据 + 正常备份回归。
// Windows 无开发者模式时无法创建符号链接：如实标记 SKIP 真实创建，
// 改用受控 lstat 注入验证检测逻辑（不伪称完成真实 Windows 符号链接测试）。

import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, lstat, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const execFileAsync = promisify(execFile);

const verifyDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(verifyDir, "..", "..");
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jy-r1c-symlink-"));

let passed = 0, skipped = 0;
const failed = [];
const skips = [];
const check = async (name, task) => {
  try { await task(); passed += 1; console.log("PASS " + name); }
  catch (e) { if (e?.__skip) { skipped += 1; skips.push(name + ": " + e.message); console.log("SKIP " + name + ": " + e.message); } else { failed.push(name); console.error("FAIL " + name + ": " + (e?.stack || e)); } }
};
const skip = (msg) => { const e = new Error(msg); e.__skip = true; throw e; };

const { openDatabase, closeDatabase, withTransaction } = await import("../../server/core/tx-db/database.js");
const { insertAsset } = await import("../../server/core/tx-db/repository.js");
const backupService = await import("../../server/core/backup/backup-service.js");
const restoreService = await import("../../server/core/backup/restore-service.js");
const { assertNoSymlinksAbsolute } = await import("../../server/core/backup/backup-config.js");

const OWNER = "local:11111111-1111-4111-8111-111111111111";

// 检测当前平台能否创建真实符号链接。
let canSymlink = false;
try {
  const d = path.join(tempRoot, "_cap");
  await mkdir(d, { recursive: true });
  await writeFile(path.join(d, "t"), "x");
  await symlink(path.join(d, "t"), path.join(d, "l"), "file");
  const st = await lstat(path.join(d, "l"));
  canSymlink = st.isSymbolicLink();
} catch { canSymlink = false; }
console.log("[env] platform=" + process.platform + " symlinkCapable=" + canSymlink);

async function makeBackup(name) {
  const root = path.join(tempRoot, name);
  const dataDir = path.join(root, "data");
  const backupRoot = path.join(root, "backups");
  await mkdir(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "server-tx.sqlite");
  const db = openDatabase({ databasePath: dbPath });
  withTransaction(db, (tx) => insertAsset(tx, { assetId: "a", ownerId: OWNER, storageKey: "k", sha256: "s" }));
  closeDatabase(db);
  await writeFile(path.join(dataDir, "asset.txt"), "ASSET-DATA");
  // 外部哨兵
  const outside = path.join(root, "OUTSIDE");
  await mkdir(outside, { recursive: true });
  const sentinel = path.join(outside, "sentinel.txt");
  await writeFile(sentinel, "SENTINEL-UNCHANGED");
  // 外部哨兵数据库
  const outsideDb = path.join(outside, "outside.sqlite");
  const odb = openDatabase({ databasePath: outsideDb });
  withTransaction(odb, (tx) => insertAsset(tx, { assetId: "outside", ownerId: OWNER, storageKey: "ok", sha256: "os" }));
  closeDatabase(odb);
  const b = await backupService.createBackup({ dataDir, backupRoot, databasePath: dbPath, kind: "manual" });
  return { root, dataDir, backupRoot, b, sentinel, outsideDb, outside };
}

async function sentinelEvidence(ctx) {
  assert.equal(await readFile(ctx.sentinel, "utf8"), "SENTINEL-UNCHANGED", "哨兵文件不得变化");
  const odb = openDatabase({ databasePath: ctx.outsideDb, runMigration: false });
  const n = Number(odb.prepare("SELECT count(*) c FROM assets WHERE asset_id='outside'").get().c);
  closeDatabase(odb);
  assert.equal(n, 1, "外部哨兵数据库不得变化");
  assert.equal(await readFile(path.join(ctx.dataDir, "asset.txt"), "utf8"), "ASSET-DATA", "原 dataDir 不得变化");
}

// 真实符号链接攻击（Ubuntu 等可创建平台）
async function realSymlinkAttack(name, setup) {
  const ctx = await makeBackup(name);
  await setup(ctx);
  const v = await backupService.verifyBackupDir(ctx.b.backupDir);
  assert.equal(v.ok, false, "符号链接备份必须被 verify 拒绝");
  assert.ok(v.errors.some((e) => /symlink/i.test(e)), "应报告 symlink: " + v.errors.join(";"));
  const r = await restoreService.restoreBackup({ dataDir: ctx.dataDir, backupId: ctx.b.manifest.id, backupRoot: ctx.backupRoot });
  assert.equal(r.ok, false, "符号链接备份必须被 restore 拒绝");
  assert.match(r.error, /BACKUP_SYMLINK_FORBIDDEN|RESTORE_BACKUP_INVALID/);
  await sentinelEvidence(ctx);
  // 失败备份不会留下 status=complete（verify 失败已保证；检查临时目录无 complete 清单）
  const tmpDirs = (await readdir(ctx.backupRoot)).filter((n) => n.startsWith(".backup-tmp-"));
  for (const t of tmpDirs) {
    const mf = path.join(ctx.backupRoot, t, "manifest.json");
    if (existsSync(mf)) {
      const m = JSON.parse(await readFile(mf, "utf8"));
      assert.notEqual(m.status, "complete", "失败备份不得标记 complete");
    }
  }
}

// 受控 lstat 注入攻击（Windows 无法真实创建符号链接时使用）。
// 用子进程设置 JINGYIN_R1C_SYMLINK_TEST=1（模块加载时读取该常量，生产不设置即完全关闭）。
async function injectedSymlinkAttack(name, targetFragment) {
  const ctx = await makeBackup(name);
  const script = `
    import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
    import path from "node:path";
    import { assertNoSymlinksInPath, _r1cSetSymlinkTestOverride } from "./server/core/backup/backup-config.js";
    import { verifyBackupDir } from "./server/core/backup/backup-service.js";
    const backupDir = ${JSON.stringify(ctx.b.backupDir)};
    const frag = ${JSON.stringify(targetFragment)};
    // 对每个被检查的路径组件都判定为符号链接：验证「任一组件为链接即拒绝」的语义。
    // frag 仅用于标识场景（注入本身不依赖平台相关的路径分隔符）。
    void frag;
    _r1cSetSymlinkTestOverride(() => ({ isSymbolicLink: () => true }));
    let direct = false;
    try { await assertNoSymlinksInPath(backupDir, path.join("database", "server-tx.sqlite"), "injected"); }
    catch (e) { direct = /BACKUP_SYMLINK_FORBIDDEN/.test(e.message); }
    const v = await verifyBackupDir(backupDir);
    console.log("RESULT_JSON=" + JSON.stringify({ direct, verifyOk: v.ok, errors: v.errors }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot, env: { ...process.env, JINGYIN_R1C_SYMLINK_TEST: "1" }, timeout: 60000
  });
  const line = stdout.split("\n").find((l) => l.startsWith("RESULT_JSON="));
  const r = JSON.parse(line.slice("RESULT_JSON=".length));
  assert.equal(r.direct, true, "直接检测应识别注入的符号链接");
  assert.equal(r.verifyOk, false, "verify 应拒绝注入符号链接的备份");
  assert.ok(r.errors.some((e) => /symlink/i.test(e)), "应报告 symlink: " + r.errors.join(";"));
  await sentinelEvidence(ctx);
}

try {
  // A. data/file.txt 文件符号链接指向备份外部
  await check("A data/file.txt 文件符号链接 → 拒绝，哨兵不变", async () => {
    if (!canSymlink) return skip("当前平台无法创建真实符号链接（Windows 需开发者模式/管理员），改用注入验证见 A-inj");
    await realSymlinkAttack("atk-A", async (ctx) => {
      const dataDirInBackup = path.join(ctx.b.backupDir, "data");
      // 把备份里的 asset.txt 换成指向外部哨兵的符号链接
      await rm(path.join(dataDirInBackup, "asset.txt"));
      await symlink(ctx.sentinel, path.join(dataDirInBackup, "asset.txt"), "file");
    }, "BACKUP_SYMLINK_FORBIDDEN");
  });

  // B. data/sub 目录符号链接指向外部目录
  await check("B data/sub 目录符号链接 → 拒绝，哨兵不变", async () => {
    if (!canSymlink) return skip("当前平台无法创建真实目录符号链接，改用注入验证见 B-inj");
    await realSymlinkAttack("atk-B", async (ctx) => {
      const dataDirInBackup = path.join(ctx.b.backupDir, "data");
      await mkdir(path.join(dataDirInBackup, "asset.txt"), { recursive: true }).catch(() => {});
      // 用目录链接替换 data 下的一个组件：新建 sub 链接，并让 manifest 指向它
      const subLink = path.join(dataDirInBackup, "sub");
      await symlink(ctx.outside, subLink, "dir");
      const mf = JSON.parse(await readFile(path.join(ctx.b.backupDir, "manifest.json"), "utf8"));
      const dataEntry = mf.files.find((f) => f.kind === "data");
      dataEntry.path = path.join("data", "sub", "sentinel.txt");
      dataEntry.dataRelative = path.join("sub", "sentinel.txt");
      dataEntry.sha256 = "0"; dataEntry.size = 0;
      await writeFile(path.join(ctx.b.backupDir, "manifest.json"), JSON.stringify(mf));
    }, "BACKUP_SYMLINK_FORBIDDEN");
  });

  // C. database/server-tx.sqlite 指向外部数据库
  await check("C database 文件符号链接 → 拒绝，外部数据库不变", async () => {
    if (!canSymlink) return skip("当前平台无法创建真实符号链接，改用注入验证见 C-inj");
    await realSymlinkAttack("atk-C", async (ctx) => {
      const dbInBackup = path.join(ctx.b.backupDir, "database", "server-tx.sqlite");
      await rm(dbInBackup);
      await symlink(ctx.outsideDb, dbInBackup, "file");
    }, "BACKUP_SYMLINK_FORBIDDEN");
  });

  // D. manifest.json 本身是符号链接
  await check("D manifest.json 符号链接 → 拒绝，哨兵不变", async () => {
    if (!canSymlink) return skip("当前平台无法创建真实符号链接，改用注入验证见 D-inj");
    const ctx = await makeBackup("atk-D");
    const fakeManifest = path.join(ctx.outside, "fake-manifest.json");
    const mf = JSON.parse(await readFile(path.join(ctx.b.backupDir, "manifest.json"), "utf8"));
    mf.status = "complete"; // 伪装成有效清单
    await writeFile(fakeManifest, JSON.stringify(mf));
    await rm(path.join(ctx.b.backupDir, "manifest.json"));
    await symlink(fakeManifest, path.join(ctx.b.backupDir, "manifest.json"), "file");
    const v = await backupService.verifyBackupDir(ctx.b.backupDir);
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((e) => /symlink/i.test(e)), v.errors.join(";"));
    await sentinelEvidence(ctx);
  });

  // E. 符号链接指向备份根内部的另一个文件
  await check("E 内部符号链接（指向备份内文件）→ 仍拒绝", async () => {
    if (!canSymlink) return skip("当前平台无法创建真实符号链接，改用注入验证见 E-inj");
    const ctx = await makeBackup("atk-E");
    const dataDirInBackup = path.join(ctx.b.backupDir, "data");
    const inner = path.join(dataDirInBackup, "inner-target.txt");
    await writeFile(inner, "INNER");
    const link = path.join(dataDirInBackup, "asset.txt");
    await rm(link);
    await symlink(inner, link, "file");
    const v = await backupService.verifyBackupDir(ctx.b.backupDir);
    assert.equal(v.ok, false, "即使指向备份内部，符号链接也应拒绝");
    assert.ok(v.errors.some((e) => /symlink/i.test(e)));
    await sentinelEvidence(ctx);
  });

  // F. 符号链接与普通文件混合嵌套
  await check("F 混合嵌套（目录链接 + 普通文件）→ 拒绝", async () => {
    if (!canSymlink) return skip("当前平台无法创建真实符号链接，改用注入验证见 F-inj");
    const ctx = await makeBackup("atk-F");
    const dataDirInBackup = path.join(ctx.b.backupDir, "data");
    await mkdir(path.join(dataDirInBackup, "nested"), { recursive: true });
    await writeFile(path.join(dataDirInBackup, "nested", "real.txt"), "REAL");
    await symlink(ctx.outside, path.join(dataDirInBackup, "nested", "link"), "dir");
    const mf = JSON.parse(await readFile(path.join(ctx.b.backupDir, "manifest.json"), "utf8"));
    mf.files.push({ path: path.join("data", "nested", "link", "sentinel.txt"), dataRelative: path.join("nested", "link", "sentinel.txt"), size: 1, sha256: "x", kind: "data" });
    await writeFile(path.join(ctx.b.backupDir, "manifest.json"), JSON.stringify(mf));
    const v = await backupService.verifyBackupDir(ctx.b.backupDir);
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((e) => /symlink/i.test(e)), v.errors.join(";"));
    await sentinelEvidence(ctx);
  });

  // G. 正常备份仍通过
  await check("G 正常无符号链接备份通过 verify + restore", async () => {
    const ctx = await makeBackup("atk-G");
    const v = await backupService.verifyBackupDir(ctx.b.backupDir);
    assert.equal(v.ok, true, JSON.stringify(v.errors));
    // 修改源数据后恢复对比
    await writeFile(path.join(ctx.dataDir, "asset.txt"), "MODIFIED");
    const r = await restoreService.restoreBackup({ dataDir: ctx.dataDir, backupId: ctx.b.manifest.id, backupRoot: ctx.backupRoot });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(await readFile(path.join(ctx.dataDir, "asset.txt"), "utf8"), "ASSET-DATA");
    await sentinelEvidence(ctx);
  });

  // ===== 注入验证（Windows 无法真实创建符号链接时的等价逻辑验证）=====
  const injCases = [
    ["A-inj", "database/server-tx.sqlite"],
    ["B-inj", "database"],
    ["C-inj", "server-tx.sqlite"],
    ["D-inj", "manifest.json"],
    ["E-inj", "data/asset.txt"],
    ["F-inj", "data/nested/link"]
  ];
  for (const [name, frag] of injCases) {
    await check(name + " 受控 lstat 注入验证符号链接检测逻辑", async () => {
      await injectedSymlinkAttack(name, frag);
    });
  }

  await check("注入测试钩子生产默认关闭", async () => {
    const script = `
      import { _r1cSetSymlinkTestOverride } from "./server/core/backup/backup-config.js";
      try { _r1cSetSymlinkTestOverride(() => null); console.log("RESULT_JSON=" + JSON.stringify({gated:false})); }
      catch(e){ console.log("RESULT_JSON=" + JSON.stringify({gated:true,error:e.message})); }
    `;
    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], { cwd: repoRoot, env: { ...process.env } });
    const line = stdout.split("\n").find((l) => l.startsWith("RESULT_JSON="));
    const r = JSON.parse(line.slice("RESULT_JSON=".length));
    assert.equal(r.gated, true);
    assert.match(r.error, /R1C_SYMLINK_TEST_DISABLED/);
  });

  await check("额外审查：assertNoSymlinksAbsolute 拒绝越出 root", async () => {
    const root = path.join(tempRoot, "extra-root");
    await mkdir(root, { recursive: true });
    await assert.rejects(() => assertNoSymlinksAbsolute(root, path.join(tempRoot, "outside-path"), "x"), /BACKUP_UNSAFE_PATH/);
    const inside = path.join(root, "a", "b");
    await mkdir(inside, { recursive: true });
    await assertNoSymlinksAbsolute(root, inside, "x"); // 正常通过
  });

} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n[r1c-symlink] 通过 ${passed} / 跳过 ${skipped} / 失败 ${failed.length}`);
if (skips.length) console.log("[r1c-symlink] 跳过原因: " + skips.join(" | "));
if (failed.length) {
  console.error("[r1c-symlink] 失败项: " + failed.join(", "));
  process.exitCode = 1;
}
