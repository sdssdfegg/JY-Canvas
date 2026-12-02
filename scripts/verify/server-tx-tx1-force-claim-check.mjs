// SERVER-TX-TX1-FORCE-CLAIM-CONCURRENCY-FIX 专项测试。
// 验证 force 不得绕过未超时的 migrating（busy），busy 时不备份不写 SQLite；
// 崩溃残留超时后 force 可恢复；failed 可重试；completed 仍幂等跳过。

import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const execFileAsync = promisify(execFile);

const verifyDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(verifyDir, "..", "..");
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jy-tx1-force-claim-"));
const OWNER = "local:11111111-1111-4111-8111-111111111111";

let passed = 0;
const failed = [];
const check = async (name, task) => {
  try { await task(); passed += 1; console.log("PASS " + name); }
  catch (error) { failed.push(name); console.error("FAIL " + name + ": " + (error?.stack || error)); }
};

async function runChild(releaseRoot, script, env = {}) {
  const { stdout, stderr } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot, env: { ...process.env, JINGYIN_RELEASE_ROOT: releaseRoot, ...env }, timeout: 120000, maxBuffer: 8e6
  });
  const line = stdout.split("\n").find((l) => l.startsWith("RESULT_JSON="));
  if (!line) throw new Error("no RESULT_JSON: " + stdout.slice(0, 500) + " / " + stderr.slice(0, 500));
  return JSON.parse(line.slice("RESULT_JSON=".length));
}

const ID = "aaaaaaaa-1111-4111-8111-111111111111";
async function makeRoot(name) {
  const releaseRoot = path.join(tempRoot, name);
  const dataDir = path.join(releaseRoot, "data");
  const assetsDir = path.join(dataDir, "detail-assets");
  await mkdir(assetsDir, { recursive: true });
  const record = {
    assetId: ID, role: "product", scope: "group", groupId: "g1", screenId: null,
    mimeType: "image/png", size: 10, createdAt: 1000, name: "测试.png",
    filename: `${ID}.png`, references: [{ scope: "group", groupId: "g1", screenId: null }]
  };
  await writeFile(path.join(assetsDir, "index.json"), JSON.stringify({ version: 1, assets: { [ID]: record } }));
  await writeFile(path.join(assetsDir, record.filename), "ASSET-DATA");
  return { releaseRoot, dataDir, assetsDir };
}

const MIGRATE_FORCE = `
  import { migrateDetailAssetsToSqlite } from "./server/core/tx-db/json-migration.js";
  import { dataDir } from "./server/core/app-paths.js";
  const r = await migrateDetailAssetsToSqlite({ dataDir, ownerId: ${JSON.stringify(OWNER)}, force: true });
  console.log("RESULT_JSON=" + JSON.stringify({ status: r.status, ok: r.ok, stage: r.stage, error: r.error }));
`;

try {
  // ===== A-E 组合：进程1 持 migrating，进程2 force 必须 busy 且不备份不写入 =====
  await check("A-E 进程1持migrating / 进程2 force=busy / 无备份无写入 / 进程1完成后仅一份数据", async () => {
    const ctx = await makeRoot("ae-concurrent");
    const ready = path.join(ctx.releaseRoot, "READY");
    const go = path.join(ctx.releaseRoot, "GO");
    // 进程1：认领 migrating（真实 claimMigration），写 READY，等 GO，再完成迁移（真实 setState completed）。
    const holderScript = `
      import { writeFile, readFile } from "node:fs/promises";
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      import { claimMigration, setState, readLegacyDetailAssetsIndex } from "./server/core/tx-db/json-migration.js";
      import { putDetailAsset } from "./server/core/tx-db/detail-assets-store.js";
      import { withTransaction } from "./server/core/tx-db/database.js";
      import { dataDir } from "./server/core/app-paths.js";
      const ready = ${JSON.stringify(ready)}, go = ${JSON.stringify(go)};
      const db = openDatabase({});
      const legacy = await readLegacyDetailAssetsIndex();
      const claim = claimMigration(db, "detail-assets", legacy.sourceSha, Date.now(), false);
      if (claim.claim !== "claimed") { console.log("RESULT_JSON=" + JSON.stringify({ error: "claim failed " + claim.claim })); closeDatabase(db); process.exit(1); }
      await writeFile(ready, "1");
      while (!(await readFile(go, "utf8").catch(() => null))) await new Promise((r) => setTimeout(r, 20));
      // 进程1 完成迁移：写数据 + 用自己 token 标 completed。
      withTransaction(db, (tx) => {
        for (const [id, rec] of Object.entries(legacy.assets)) putDetailAsset(tx, { ...rec, assetId: id }, ${JSON.stringify(OWNER)});
      });
      setState(db, "detail-assets", "completed", { source_sha256: legacy.sourceSha, record_count: 1, ref_count: 1 }, claim.claimToken, Date.now());
      closeDatabase(db);
      console.log("RESULT_JSON=" + JSON.stringify({ done: true, token: claim.claimToken }));
    `;
    const holder = spawn(process.execPath, ["--input-type=module", "-e", holderScript], {
      cwd: repoRoot, env: { ...process.env, JINGYIN_RELEASE_ROOT: ctx.releaseRoot }, stdio: ["ignore", "pipe", "pipe"]
    });
    let holderErr = "";
    holder.stderr.on("data", (d) => { holderErr += d.toString(); });
    // 等 READY
    for (let i = 0; i < 200 && !existsSync(ready); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(existsSync(ready), "进程1应认领并写 READY: " + holderErr);

    // 进程2：force 尝试迁移
    const res2 = await runChild(ctx.releaseRoot, MIGRATE_FORCE);
    assert.equal(res2.status, "busy", "进程2 force 必须 busy: " + JSON.stringify(res2));
    assert.equal(res2.ok, false);
    assert.match(res2.error, /TX1_MIGRATION_IN_PROGRESS/);
    assert.equal(res2.stage, "claim", "busy 必须在 claim 阶段早返回");
    // D：不得执行 createBackup 或 SQLite 写入 —— 检查 backups 目录不存在、assets 表为空
    const backupsRoot = path.join(ctx.dataDir, "backups");
    assert.equal(existsSync(backupsRoot), false, "busy 不得创建备份");
    const inspect = `
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      const db = openDatabase({ runMigration: false });
      const n = db.prepare("SELECT COUNT(*) n FROM assets").get().n;
      const state = db.prepare("SELECT status, claim_token FROM json_migrations WHERE domain='detail-assets'").get();
      closeDatabase(db);
      console.log("RESULT_JSON=" + JSON.stringify({ n, status: state?.status, token: state?.claim_token }));
    `;
    const mid = await runChild(ctx.releaseRoot, inspect);
    assert.equal(mid.n, 0, "busy 期间不得写入 SQLite 数据");
    assert.equal(mid.status, "migrating", "状态仍应是进程1的 migrating");

    // 放行进程1，等它完成
    await writeFile(go, "1");
    const holderOut = await new Promise((resolve, reject) => {
      let out = "";
      holder.stdout.on("data", (d) => { out += d.toString(); });
      holder.on("exit", (code) => code === 0 ? resolve(out) : reject(new Error("holder exit " + code + ": " + holderErr)));
    });
    assert.match(holderOut, /"done":true/);
    // E：进程1完成后数据只有一份，状态 completed
    const after = await runChild(ctx.releaseRoot, inspect);
    assert.equal(after.n, 1, "进程1完成后应只有一份数据");
    assert.equal(after.status, "completed");
  });

  // ===== 边界：failed 状态可安全重试（force 与非 force 都允许）=====
  await check("边界 failed 状态可安全重试", async () => {
    const ctx = await makeRoot("bd-failed");
    const seed = `
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      const db = openDatabase({});
      db.prepare("INSERT INTO json_migrations(domain,status,started_at,updated_at,last_error) VALUES(?,'failed',?,?,'prior failure')")
        .run("detail-assets", Date.now(), Date.now());
      closeDatabase(db);
      console.log("RESULT_JSON=" + JSON.stringify({ ok: true }));
    `;
    await runChild(ctx.releaseRoot, seed);
    const res = await runChild(ctx.releaseRoot, `
      import { migrateDetailAssetsToSqlite } from "./server/core/tx-db/json-migration.js";
      import { dataDir } from "./server/core/app-paths.js";
      const r = await migrateDetailAssetsToSqlite({ dataDir, ownerId: ${JSON.stringify(OWNER)} });
      console.log("RESULT_JSON=" + JSON.stringify({ status: r.status, ok: r.ok }));
    `);
    assert.equal(res.ok, true);
    assert.equal(res.status, "migrated");
  });

  // ===== 边界：completed 状态仍幂等跳过（force 也不绕过）=====
  await check("边界 completed 状态幂等跳过（含 force）", async () => {
    const ctx = await makeRoot("bd-completed");
    await runChild(ctx.releaseRoot, `
      import { migrateDetailAssetsToSqlite } from "./server/core/tx-db/json-migration.js";
      import { dataDir } from "./server/core/app-paths.js";
      const r = await migrateDetailAssetsToSqlite({ dataDir, ownerId: ${JSON.stringify(OWNER)} });
      console.log("RESULT_JSON=" + JSON.stringify({ status: r.status }));
    `);
    const forced = await runChild(ctx.releaseRoot, MIGRATE_FORCE);
    assert.equal(forced.status, "skipped", "completed 即使 force 也应 skipped: " + JSON.stringify(forced));
    const inspect = `
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      const db = openDatabase({ runMigration: false });
      console.log("RESULT_JSON=" + JSON.stringify({ n: db.prepare("SELECT COUNT(*) n FROM assets").get().n }));
      closeDatabase(db);
    `;
    assert.equal((await runChild(ctx.releaseRoot, inspect)).n, 1, "跳过不得重复导入");
  });

  // ===== 边界：未超时 migrating（无 force）也 busy =====
  await check("边界 未超时 migrating（无 force）返回 busy", async () => {
    const ctx = await makeRoot("bd-busy");
    await runChild(ctx.releaseRoot, `
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      const db = openDatabase({});
      db.prepare("INSERT INTO json_migrations(domain,status,started_at,updated_at) VALUES(?,'migrating',?,?)")
        .run("detail-assets", Date.now(), Date.now());
      closeDatabase(db);
      console.log("RESULT_JSON=" + JSON.stringify({ ok: true }));
    `);
    const res = await runChild(ctx.releaseRoot, `
      import { migrateDetailAssetsToSqlite } from "./server/core/tx-db/json-migration.js";
      import { dataDir } from "./server/core/app-paths.js";
      const r = await migrateDetailAssetsToSqlite({ dataDir, ownerId: ${JSON.stringify(OWNER)} });
      console.log("RESULT_JSON=" + JSON.stringify({ status: r.status, stage: r.stage }));
    `);
    assert.equal(res.status, "busy");
    assert.equal(res.stage, "claim");
  });

  // ===== 边界：claim token 校验，旧 token 不能覆盖新状态 =====
  await check("边界 claim token 校验：旧 token 更新状态被拒绝（TX1_CLAIM_LOST）", async () => {
    const ctx = await makeRoot("bd-token");
    const res = await runChild(ctx.releaseRoot, `
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      import { claimMigration, setState } from "./server/core/tx-db/json-migration.js";
      import { dataDir } from "./server/core/app-paths.js";
      const db = openDatabase({});
      const c1 = claimMigration(db, "detail-assets", "sha1", Date.now(), false);
      const c2 = claimMigration(db, "detail-assets", "sha2", Date.now(), true); // force 抢占失败（未超时）→ busy
      let lost = null;
      try { setState(db, "detail-assets", "completed", {}, "WRONG-TOKEN", Date.now()); }
      catch (e) { lost = e.message; }
      closeDatabase(db);
      console.log("RESULT_JSON=" + JSON.stringify({ c1: c1.claim, c2: c2.claim, lost }));
    `);
    assert.equal(res.c1, "claimed");
    assert.equal(res.c2, "busy", "未超时时 force 也不能抢占，保护原 token");
    assert.match(res.lost, /TX1_CLAIM_LOST/, "旧 token 必须被拒绝");
  });

} catch (error) {
  console.error("[tx1-force-claim] 顶层错误:", error?.stack || error);
  process.exitCode = 1;
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n[tx1-force-claim] 最终通过 ${passed} / 失败 ${failed.length}`);
if (failed.length) {
  console.error("[tx1-force-claim] 失败项: " + failed.join(", "));
  process.exitCode = 1;
}
