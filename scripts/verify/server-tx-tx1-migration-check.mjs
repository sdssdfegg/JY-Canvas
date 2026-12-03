// SERVER-TX-TX1：JSON → SQLite 真实迁移专项测试。
// 全部使用独立临时目录（子进程设置 JINGYIN_RELEASE_ROOT），绝不触碰真实 dataDir。
// 覆盖 A-P：全新安装/历史迁移/大量数据/Unicode/异常数据/中断重试/跨进程/完整性/真实读写/素材不变/备份恢复/原JSON保留。

import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const execFileAsync = promisify(execFile);

const verifyDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(verifyDir, "..", "..");
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jy-tx1-migration-"));

let passed = 0;
const failed = [];
const check = async (name, task) => {
  try { await task(); passed += 1; console.log("PASS " + name); }
  catch (error) { failed.push(name); console.error("FAIL " + name + ": " + (error?.stack || error)); }
};

const OWNER = "local:11111111-1111-4111-8111-111111111111";

// 子进程执行一段 ESM 脚本（注入 releaseRoot），返回 RESULT_JSON= 行。
async function runChild(releaseRoot, script, extraEnv = {}) {
  const { stdout, stderr } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot, env: { ...process.env, JINGYIN_RELEASE_ROOT: releaseRoot, ...extraEnv }, timeout: 120000, maxBuffer: 8 * 1024 * 1024
  });
  const line = stdout.split("\n").find((l) => l.startsWith("RESULT_JSON="));
  if (!line) throw new Error("no RESULT_JSON: stdout=" + stdout.slice(0, 800) + " stderr=" + stderr.slice(0, 800));
  return JSON.parse(line.slice("RESULT_JSON=".length));
}

// 构造一个 releaseRoot：可选写入旧 index.json 与素材文件。
async function makeReleaseRoot(name, { records = null, writeIndex = true, files = [] } = {}) {
  const releaseRoot = path.join(tempRoot, name);
  const dataDir = path.join(releaseRoot, "data");
  const assetsDir = path.join(dataDir, "detail-assets");
  await mkdir(assetsDir, { recursive: true });
  const indexFile = path.join(assetsDir, "index.json");
  if (writeIndex) {
    const assets = {};
    for (const r of records || []) assets[r.assetId] = r;
    await writeFile(indexFile, JSON.stringify({ version: 1, assets }, null, 2));
  }
  for (const f of files) {
    await writeFile(path.join(assetsDir, f.filename), f.content ?? Buffer.from("ASSET-" + f.filename));
  }
  return { releaseRoot, dataDir, assetsDir, indexFile };
}

function makeRecord(assetId, { role = "product", scope = "group", groupId = "g1", screenId = null, name = "图.png", ext = "png", refs = null } = {}) {
  const mimeType = ext === "jpg" ? "image/jpeg" : "image/png";
  return {
    assetId, role, scope, groupId, screenId, mimeType, size: 100, createdAt: 1000, name,
    filename: `${assetId}.${ext}`,
    references: refs || [{ scope, groupId, screenId }]
  };
}
const uuid = (n) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;

// 通用迁移脚本（子进程）：调用 migrateDetailAssetsToSqlite，返回状态与完整性报告。
const MIGRATE_SCRIPT = `
  import { migrateDetailAssetsToSqlite, getMigrationState } from "./server/core/tx-db/json-migration.js";
  import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
  import { dataDir } from "./server/core/app-paths.js";
  const r = await migrateDetailAssetsToSqlite({ dataDir, backupRoot: undefined, ownerId: ${JSON.stringify(OWNER)} });
  const db = openDatabase({ runMigration: false });
  const state = getMigrationState(db);
  const assets = db.prepare("SELECT asset_id, role, storage_key FROM assets ORDER BY asset_id").all();
  const refs = db.prepare("SELECT reference_id, asset_id, reference_type, group_id, screen_id, state FROM asset_references ORDER BY reference_id").all();
  closeDatabase(db);
  console.log("RESULT_JSON=" + JSON.stringify({ status: r.status, ok: r.ok, stage: r.stage, error: r.error, backupDir: r.backupDir, integrity: r.integrity, state, assets, refs }));
`;

try {
  // ===== A 全新安装，无旧 JSON =====
  await check("A 全新安装（无旧 JSON）迁移成功，0 记录，可继续业务写入", async () => {
    const ctx = await makeReleaseRoot("a-fresh", { writeIndex: false });
    const res = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, "migrated");
    assert.equal(res.integrity.recordCountAfter, 0);
    assert.equal(res.backupDir, null, "全新安装无旧数据必须跳过备份（避免新建库文件锁导致 rename EPERM）");
    assert.equal(await readFile(ctx.indexFile, "utf8").catch(() => null), null, "不得凭空创建旧 JSON");
  });

  // ===== B 完整历史 JSON 首次迁移 =====
  await check("B 完整历史 JSON 首次迁移：数量/主键/字段/引用一致", async () => {
    const r1 = makeRecord(uuid(1), { name: "商品主图.png" });
    const r2 = makeRecord(uuid(2), { role: "screen-reference", scope: "screen", groupId: "g1", screenId: "s1", name: "屏参考.jpg", ext: "jpg" });
    const ctx = await makeReleaseRoot("b-history", { records: [r1, r2], files: [r1, r2] });
    const before = await readFile(ctx.indexFile, "utf8");
    const res = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(res.backupDir, "有旧数据必须先备份（迁移前保护红线不变）");
    assert.equal(res.integrity.recordCountBefore, 2);
    assert.equal(res.integrity.recordCountAfter, 2);
    assert.equal(res.integrity.refCountBefore, 2);
    assert.equal(res.integrity.refCountAfter, 2);
    assert.equal(res.integrity.primaryKeySetEqual, true);
    assert.equal(res.integrity.fieldMismatches.length, 0, JSON.stringify(res.integrity.fieldMismatches));
    assert.equal(await readFile(ctx.indexFile, "utf8"), before, "原 JSON 不得被改写");
    assert.equal(res.assets.length, 2);
    assert.equal(res.refs.length, 2);
  });

  // ===== C 大量数据迁移 =====
  await check("C 大量数据（200 条）迁移：数量与主键集合全等", async () => {
    const records = [], files = [];
    for (let i = 1; i <= 200; i++) {
      const r = makeRecord(uuid(i), { name: "图" + i + ".png" });
      records.push(r); files.push(r);
    }
    const ctx = await makeReleaseRoot("c-bulk", { records, files });
    const res = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res.ok, true, JSON.stringify(res).slice(0, 300));
    assert.equal(res.integrity.recordCountAfter, 200);
    assert.equal(res.integrity.primaryKeySetEqual, true);
    assert.equal(res.integrity.fieldMismatches.length, 0);
  });

  // ===== D 特殊字符 / 中文 / Unicode / 空值 / 可选字段 =====
  await check("D 中文路径/Unicode/空可选字段迁移保留原值", async () => {
    const r = makeRecord(uuid(1), { name: "商品_测试🚀_特殊<>&\"'.png", groupId: "组-甲", screenId: null });
    r.metadataExtra = "保留未知字段"; // 未知字段不应静默丢失
    const ctx = await makeReleaseRoot("d-unicode", { records: [r], files: [r] });
    const res = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.integrity.fieldMismatches.length, 0, JSON.stringify(res.integrity.fieldMismatches));
    // 未知字段保留在 metadata_json
    const script = `
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      const db = openDatabase({ runMigration: false });
      const row = db.prepare("SELECT metadata_json FROM assets LIMIT 1").get();
      closeDatabase(db);
      console.log("RESULT_JSON=" + JSON.stringify({ metadata: JSON.parse(row.metadata_json) }));
    `;
    const meta = await runChild(ctx.releaseRoot, script);
    assert.equal(meta.metadata.metadataExtra, "保留未知字段", "未知字段不得静默丢弃");
    assert.equal(meta.metadata.name, r.name);
  });

  // ===== E 重复 ID / 异常引用 =====
  await check("E 异常 JSON（version 错误/无效引用）明确失败，不写不完整数据", async () => {
    const ctx = await makeReleaseRoot("e-invalid", { writeIndex: false });
    // version 错误
    await writeFile(ctx.indexFile, JSON.stringify({ version: 99, assets: {} }));
    const res = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res.ok, false);
    assert.match(res.error, /TX1_LEGACY_INDEX_INVALID_STRUCTURE/);
    assert.match(res.stage, /read-legacy/);
    // 无效引用 scope
    const r = makeRecord(uuid(1));
    r.references = [{ scope: "bogus" }];
    await writeFile(ctx.indexFile, JSON.stringify({ version: 1, assets: { [r.assetId]: r } }));
    const res2 = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res2.ok, false);
    assert.match(res2.error, /TX1_LEGACY_INDEX_INVALID_REFERENCE_SCOPE/);
  });

  // ===== F JSON 缺失 / 损坏 =====
  await check("F JSON 损坏（非 JSON）明确失败，原文件保留", async () => {
    const ctx = await makeReleaseRoot("f-corrupt", { writeIndex: false });
    await writeFile(ctx.indexFile, "{not json");
    const before = await readFile(ctx.indexFile, "utf8");
    const res = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res.ok, false);
    assert.match(res.error, /TX1_LEGACY_INDEX_INVALID_JSON/);
    assert.equal(await readFile(ctx.indexFile, "utf8"), before, "损坏原文件也不得被删除/覆盖");
  });

  // ===== G 迁移中途失败后重新启动 =====
  await check("G 迁移中途失败（素材缺失）→ 状态 failed → 补齐素材后重试成功", async () => {
    const r = makeRecord(uuid(1));
    const ctx = await makeReleaseRoot("g-retry", { records: [r] }); // 故意不写素材文件
    const res1 = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res1.ok, false, "素材缺失应失败");
    assert.match(res1.error, /TX1_ASSET_FILES_MISSING/);
    // 状态应为 failed
    const stateScript = `
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      import { getMigrationState } from "./server/core/tx-db/json-migration.js";
      const db = openDatabase({ runMigration: false });
      console.log("RESULT_JSON=" + JSON.stringify(getMigrationState(db)));
      closeDatabase(db);
    `;
    const st = await runChild(ctx.releaseRoot, stateScript);
    assert.equal(st.status, "failed");
    // 补齐素材后重试
    await writeFile(path.join(ctx.assetsDir, r.filename), "NOW-PRESENT");
    const res2 = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res2.ok, true, "重试应成功: " + JSON.stringify(res2));
    assert.equal(res2.status, "migrated");
    assert.equal(res2.integrity.recordCountAfter, 1);
  });

  // ===== H SQLite 事务中断（模拟进程在迁移中途退出）=====
  await check("H 崩溃残留：未超时 force 仍 busy；超时后 force 可恢复", async () => {
    const r = makeRecord(uuid(1));
    const ctx = await makeReleaseRoot("h-interrupt", { records: [r], files: [r] });
    const forcedScript = MIGRATE_SCRIPT.replace("ownerId:", "force: true, ownerId:");
    // 子进程：写入「未超时」的 migrating 崩溃残留（模拟迁移中崩溃），不写数据、不标 completed。
    const crashScript = (startedAt) => `
      import { openDatabase, closeDatabase, withTransaction } from "./server/core/tx-db/database.js";
      import { DETAIL_ASSETS_DOMAIN } from "./server/core/tx-db/detail-assets-store.js";
      const db = openDatabase({});
      withTransaction(db, (tx) => {
        tx.prepare("INSERT INTO json_migrations(domain,status,started_at,updated_at) VALUES(?,'migrating',?,?)")
          .run(DETAIL_ASSETS_DOMAIN, ${startedAt}, ${startedAt});
      });
      closeDatabase(db);
      console.log("RESULT_JSON=" + JSON.stringify({ crashed: true }));
    `;
    // 阶段1：未超时 migrating + force → 必须 busy（force 不得绕过）。
    await runChild(ctx.releaseRoot, crashScript(Date.now()));
    const busy = await runChild(ctx.releaseRoot, forcedScript);
    assert.equal(busy.ok, false, "未超时 migrating 即使 force 也应 busy");
    assert.equal(busy.status, "busy");
    assert.match(busy.error, /TX1_MIGRATION_IN_PROGRESS/);
    assert.equal(busy.stage, "claim", "busy 必须在 claim 阶段早返回，不得进入 backup/write");
    // 阶段2：把 started_at 改成超时前 → force 可恢复。
    const staleScript = `
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      const db = openDatabase({});
      db.prepare("UPDATE json_migrations SET started_at=? WHERE domain='detail-assets'").run(Date.now() - 11 * 60 * 1000);
      closeDatabase(db);
      console.log("RESULT_JSON=" + JSON.stringify({ stale: true }));
    `;
    await runChild(ctx.releaseRoot, staleScript);
    const res = await runChild(ctx.releaseRoot, forcedScript);
    assert.equal(res.ok, true, "超时后 force 重试应成功: " + JSON.stringify(res));
    assert.equal(res.integrity.recordCountAfter, 1);
  });

  // ===== I 两进程同时迁移 =====
  await check("I 两进程同时迁移：只有一个执行，另一个 busy/skipped，数据不重复", async () => {
    const r = makeRecord(uuid(1));
    const ctx = await makeReleaseRoot("i-concurrent", { records: [r], files: [r] });
    // 用 Promise.all 并发跑两个子进程（共享同一 releaseRoot / DB）。
    const [a, b] = await Promise.all([
      runChild(ctx.releaseRoot, MIGRATE_SCRIPT),
      runChild(ctx.releaseRoot, MIGRATE_SCRIPT)
    ]);
    const statuses = [a.status, b.status];
    assert.ok(statuses.includes("migrated") || statuses.includes("skipped"), "至少一个成功: " + JSON.stringify(statuses));
    assert.equal(a.integrity?.recordCountAfter ?? b.integrity?.recordCountAfter, 1);
    // DB 中只有一条记录，无重复
    const countScript = `
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      const db = openDatabase({ runMigration: false });
      const n = db.prepare("SELECT COUNT(*) n FROM assets").get().n;
      closeDatabase(db);
      console.log("RESULT_JSON=" + JSON.stringify({ n }));
    `;
    const c = await runChild(ctx.releaseRoot, countScript);
    assert.equal(c.n, 1, "并发迁移不得产生重复记录");
  });

  // ===== J 已迁移用户重复启动 =====
  await check("J 已迁移用户再次启动：skipped，不重复导入", async () => {
    const r = makeRecord(uuid(1));
    const ctx = await makeReleaseRoot("j-repeat", { records: [r], files: [r] });
    await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    const res2 = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res2.status, "skipped", "应跳过: " + JSON.stringify(res2));
    const countScript = `
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      const db = openDatabase({ runMigration: false });
      console.log("RESULT_JSON=" + JSON.stringify({ n: db.prepare("SELECT COUNT(*) n FROM assets").get().n, refs: db.prepare("SELECT COUNT(*) n FROM asset_references").get().n }));
      closeDatabase(db);
    `;
    const c = await runChild(ctx.releaseRoot, countScript);
    assert.equal(c.n, 1);
    assert.equal(c.refs, 1);
  });

  // ===== K 迁移前后完整性对照（checksum + 报告字段）=====
  await check("K 完整性对照报告含数量/主键/字段/引用/checksum，全部可核对", async () => {
    const r1 = makeRecord(uuid(1), { name: "A.png" });
    const r2 = makeRecord(uuid(2), { name: "B.png", groupId: "g2" });
    const ctx = await makeReleaseRoot("k-integrity", { records: [r1, r2], files: [r1, r2] });
    const res = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res.ok, true);
    const i = res.integrity;
    for (const key of ["recordCountBefore", "recordCountAfter", "refCountBefore", "refCountAfter", "primaryKeySetEqual", "missingIds", "extraIds", "fieldMismatches"]) {
      assert.ok(key in i, "完整性报告应含 " + key);
    }
    assert.ok(res.state.checksum_json && res.state.checksum_json.length > 0, "迁移状态应含 checksum");
    assert.equal(res.state.record_count, 2);
    assert.equal(res.state.ref_count, 2);
  });

  // ===== L 迁移后真实业务新增/读取/更新(attach)/删除(release) =====
  await check("L 迁移后真实业务 CRUD：全部落 SQLite，返回结构兼容", async () => {
    const hist = makeRecord(uuid(1), { name: "历史.png" });
    const ctx = await makeReleaseRoot("l-crud", { records: [hist], files: [hist] });
    const script = `
      import { initializeInstallationIdentityCached } from "./server/core/identity/installation-identity.js";
      await initializeInstallationIdentityCached();
      import { createDetailAsset, attachDetailAssets, releaseDetailAssets, getDetailAssetRecord, ensureDetailAssetsMigrated } from "./server/core/detail-assets.js";
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      await ensureDetailAssetsMigrated();
      const mkFile = (mime, bytes) => ({ mimetype: mime, buffer: Buffer.from(bytes), originalname: "new.png" });
      // 新增
      const created = await createDetailAsset(mkFile("image/png", "NEWBYTES"), { role: "product", scope: "draft" });
      // 读取
      const got = await getDetailAssetRecord(created.assetId);
      // attach（更新引用）
      const attached = await attachDetailAssets([created.assetId], { scope: "group", groupId: "g-new" });
      // release draft 引用（资产仍有 group 引用，应保留）
      const relDraft = await releaseDetailAssets([created.assetId], { scope: "draft" });
      // release group 引用（最后一个，应删除）
      const relGroup = await releaseDetailAssets([created.assetId], { scope: "group", groupId: "g-new" });
      const db = openDatabase({ runMigration: false });
      const histCount = db.prepare("SELECT COUNT(*) n FROM assets WHERE asset_id=?").get(${JSON.stringify(hist.assetId)}).n;
      const newRow = db.prepare("SELECT state FROM assets WHERE asset_id=?").get(created.assetId);
      closeDatabase(db);
      console.log("RESULT_JSON=" + JSON.stringify({
        created: { assetId: created.assetId, url: created.url, scope: created.scope },
        got: { assetId: got.asset.assetId, size: got.asset.size },
        attachedCount: attached.length, attachedScope: attached[0]?.scope,
        retained: relDraft.retained.length, deleted: relGroup.deleted,
        newState: newRow?.state, histCount
      }));
    `;
    const res = await runChild(ctx.releaseRoot, script);
    assert.match(res.created.assetId, /^[0-9a-f]{8}-/);
    assert.equal(res.created.url, `/api/detail-assets/${res.created.assetId}`);
    assert.equal(res.got.assetId, res.created.assetId);
    assert.equal(res.attachedScope, "group");
    assert.equal(res.retained, 1, "释放 draft 后仍应保留 group 引用");
    assert.deepEqual(res.deleted, [res.created.assetId], "释放最后引用应删除资产");
    assert.equal(res.newState, "released");
    assert.equal(res.histCount, 1, "历史资产不应被 CRUD 影响");
  });

  // ===== M 素材文件不变（路径/内容/数量）=====
  await check("M 迁移后素材文件不移动、不改名、内容不变", async () => {
    const r1 = makeRecord(uuid(1), { name: "原图.png" });
    const r2 = makeRecord(uuid(2), { name: "参考.jpg", ext: "jpg" });
    const ctx = await makeReleaseRoot("m-files", { records: [r1, r2], files: [r1, r2] });
    const before1 = await readFile(path.join(ctx.assetsDir, r1.filename));
    const before2 = await readFile(path.join(ctx.assetsDir, r2.filename));
    const beforeList = (await readdir(ctx.assetsDir)).sort();
    await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.deepEqual(await readFile(path.join(ctx.assetsDir, r1.filename)), before1, "r1 内容不变");
    assert.deepEqual(await readFile(path.join(ctx.assetsDir, r2.filename)), before2, "r2 内容不变");
    assert.deepEqual((await readdir(ctx.assetsDir)).sort(), beforeList, "素材目录文件名集合不变");
  });

  // ===== N 备份/恢复后 SQLite 与素材引用仍完整 =====
  await check("N R1C 备份→破坏→恢复后 SQLite 数据与素材引用完整", async () => {
    const r = makeRecord(uuid(1), { name: "备份验证.png" });
    const ctx = await makeReleaseRoot("n-backup", { records: [r], files: [r] });
    const script = `
      import { migrateDetailAssetsToSqlite } from "./server/core/tx-db/json-migration.js";
      import { createBackup } from "./server/core/backup/backup-service.js";
      import { restoreBackup } from "./server/core/backup/restore-service.js";
      import { openDatabase, closeDatabase } from "./server/core/tx-db/database.js";
      import { dataDir } from "./server/core/app-paths.js";
      const mig = await migrateDetailAssetsToSqlite({ dataDir, ownerId: ${JSON.stringify(OWNER)} });
      const b = await createBackup({ dataDir, kind: "manual" });
      // 破坏：删 DB 记录（先删引用满足外键）并改素材
      let db = openDatabase({});
      db.exec("DELETE FROM asset_references; DELETE FROM assets;");
      closeDatabase(db);
      const restore = await restoreBackup({ dataDir, backupId: b.manifest.id });
      db = openDatabase({ runMigration: false });
      const n = db.prepare("SELECT COUNT(*) n FROM assets WHERE storage_key LIKE 'detail-assets/%' AND state='active'").get().n;
      const state = db.prepare("SELECT status FROM json_migrations WHERE domain='detail-assets'").get();
      closeDatabase(db);
      console.log("RESULT_JSON=" + JSON.stringify({ migOk: mig.ok, restoreOk: restore.ok, n, state: state?.status }));
    `;
    const res = await runChild(ctx.releaseRoot, script);
    assert.equal(res.migOk, true);
    assert.equal(res.restoreOk, true, "恢复应成功: " + JSON.stringify(res));
    assert.equal(res.n, 1, "恢复后资产记录应回到 1");
    assert.equal(res.state, "completed", "恢复后迁移状态应为 completed");
    assert.deepEqual(await readFile(path.join(ctx.assetsDir, r.filename)), Buffer.from("ASSET-" + r.filename), "素材内容应恢复");
  });

  // ===== O 迁移期间原 JSON 未删除/未覆盖 =====
  await check("O 迁移后原 JSON 完整保留（字节一致）", async () => {
    const r1 = makeRecord(uuid(1));
    const r2 = makeRecord(uuid(2), { groupId: "g2" });
    const ctx = await makeReleaseRoot("o-preserve", { records: [r1, r2], files: [r1, r2] });
    const before = await readFile(ctx.indexFile);
    await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.deepEqual(await readFile(ctx.indexFile), before, "原 index.json 字节必须完全一致");
  });

  // ===== P 迁移失败后旧业务数据仍可恢复 =====
  await check("P 迁移失败后旧 JSON 仍可读回（业务可回退到历史来源）", async () => {
    const r = makeRecord(uuid(1), { name: "回退.png" });
    const ctx = await makeReleaseRoot("p-fallback", { records: [r] }); // 缺素材 → 迁移失败
    const res = await runChild(ctx.releaseRoot, MIGRATE_SCRIPT);
    assert.equal(res.ok, false);
    // 旧 JSON 仍完整可读，且 readLegacyDetailAssetsIndex 能解析出记录（恢复材料可用）。
    const script = `
      import { readLegacyDetailAssetsIndex } from "./server/core/tx-db/json-migration.js";
      const legacy = await readLegacyDetailAssetsIndex();
      console.log("RESULT_JSON=" + JSON.stringify({ count: Object.keys(legacy.assets).length, assetId: Object.keys(legacy.assets)[0], name: Object.values(legacy.assets)[0]?.name }));
    `;
    const back = await runChild(ctx.releaseRoot, script);
    assert.equal(back.count, 1);
    assert.equal(back.assetId, r.assetId);
    assert.equal(back.name, "回退.png");
  });

  console.log(`\n[tx1-migration] 阶段1 通过 ${passed} / 失败 ${failed.length}`);
} catch (error) {
  console.error("[tx1-migration] 顶层错误:", error?.stack || error);
  process.exitCode = 1;
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n[tx1-migration] 最终通过 ${passed} / 失败 ${failed.length}`);
if (failed.length) {
  console.error("[tx1-migration] 失败项: " + failed.join(", "));
  process.exitCode = 1;
}
