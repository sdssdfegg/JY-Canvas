// SERVER-TX-R1C：每日/每周自动备份触发。
//
// 设计原则：
// - 自动备份失败绝不影响应用启动/运行：所有异常被捕获并作为结果返回，不抛出到启动路径。
// - 幂等：同一天最多一份 daily，同一周最多一份 weekly（读状态文件判断，避免重复备份）。
// - 状态文件写在备份根目录（与 dataDir 分离），不污染原始数据。
// - 自动备份同样走 createBackup 的完整校验，绝不生成「表面成功」的残缺备份。

import { readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { dataDir as defaultDataDir } from "../app-paths.js";
import { createBackup } from "./backup-service.js";
import { resolveBackupRoot } from "./backup-config.js";

const STATE_FILENAME = ".auto-backup-state.json";

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
function weekKey(ts) {
  const d = new Date(ts);
  const day = (d.getUTCDay() + 6) % 7; // 周一=0
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  return dayKey(monday.getTime());
}

async function readState(statePath) {
  try { return JSON.parse(await readFile(statePath, "utf8")); }
  catch (error) { if (error?.code === "ENOENT") return {}; return {}; } // 状态损坏时视为无记录（最多多备一份，安全）
}

async function writeStateAtomic(statePath, state) {
  const tmp = statePath + ".tmp-" + Math.random().toString(16).slice(2);
  await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  await rename(tmp, statePath);
}

// 执行一次自动备份检查。返回 { ran, results, errors }，永不抛出到调用方。
export async function maybeAutoBackup({
  // 生产默认：app-paths 真实 dataDir；databasePath 不传时由 resolveDatabasePath 落到 dataDir。
  dataDir = defaultDataDir,
  backupRoot: backupRootOverride,
  databasePath,
  now = Date.now(),
  force = false
} = {}) {
  const out = { ran: [], errors: [] };
  try {
    const backupRoot = resolveBackupRoot(backupRootOverride, dataDir);
    const statePath = path.join(backupRoot, STATE_FILENAME);
    const state = await readState(statePath);
    const dKey = dayKey(now);
    const wKey = weekKey(now);

    const plan = [];
    if (force || state.lastDailyDay !== dKey) plan.push("daily");
    if (force || state.lastWeeklyWeek !== wKey) plan.push("weekly");

    for (const kind of plan) {
      try {
        const result = await createBackup({ dataDir, backupRoot, databasePath, kind, now, runRetention: true });
        out.ran.push({ kind, backupDir: result.backupDir, ok: true });
        if (kind === "daily") state.lastDailyDay = dKey;
        if (kind === "weekly") state.lastWeeklyWeek = wKey;
        state.lastSuccessAt = now;
      } catch (error) {
        // 备份失败不影响应用：记录错误，继续（原有有效备份保留）。
        out.errors.push({ kind, error: String(error?.message || error) });
      }
    }
    await writeStateAtomic(statePath, state);
  } catch (error) {
    out.errors.push({ kind: "auto-backup", error: String(error?.message || error) });
  }
  return out;
}
