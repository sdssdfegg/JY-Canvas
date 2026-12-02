// SERVER-TX-TX1：正式可运行的 JSON → SQLite 迁移 CLI（运维入口）。
//
// 用法：
//   node scripts/migrate-json-to-sqlite.mjs
//   node scripts/migrate-json-to-sqlite.mjs --force   # 重置失败/崩溃残留状态后重试
//
// 行为：
//   - 初始化本地安装身份（提供 ownerId）。
//   - 调用 migrateDetailAssetsToSqlite（备份→读旧 JSON→写 SQLite→验证→状态）。
//   - 打印迁移阶段、状态、完整性报告；失败时设置非零退出码并说明原因。
//   - 绝不删除/覆盖旧 JSON；幂等（已迁移则跳过）。
//
// 本脚本使用 app-paths 解析的真实 dataDir（生产路径）。测试请使用
// scripts/verify/server-tx-tx1-migration-check.mjs（独立临时目录）。

import { dataDir } from "../server/core/app-paths.js";
import { initializeInstallationIdentityCached, getCurrentOwnerId } from "../server/core/identity/installation-identity.js";
import { migrateDetailAssetsToSqlite } from "../server/core/tx-db/json-migration.js";

const force = process.argv.includes("--force");

async function main() {
  console.log("[tx1-migrate] start dataDir=" + dataDir + (force ? " (force)" : ""));
  await initializeInstallationIdentityCached();
  const ownerId = getCurrentOwnerId();
  const result = await migrateDetailAssetsToSqlite({ dataDir, ownerId, force });

  if (result.status === "skipped") {
    console.log("[tx1-migrate] SKIPPED: 该业务域已迁移完成且源数据未变化。");
    return;
  }
  if (result.ok) {
    console.log("[tx1-migrate] OK: 迁移完成");
    console.log("[tx1-migrate] integrity=" + JSON.stringify(result.integrity));
    console.log("[tx1-migrate] backup=" + result.backupDir);
    return;
  }
  // 失败：明确报告阶段与原因，旧 JSON 保留，可重试。
  console.error("[tx1-migrate] FAILED stage=" + result.stage + " status=" + result.status);
  console.error("[tx1-migrate] error=" + result.error);
  console.error("[tx1-migrate] 原 JSON 未删除/未覆盖；修复后可重新运行本脚本重试（必要时 --force）。");
  process.exitCode = 1;
}

main().catch((error) => {
  console.error("[tx1-migrate] FATAL:", error?.stack || error);
  process.exitCode = 1;
});
