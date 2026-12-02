// SERVER-TX-R1C：备份/恢复任务锁。
//
// 保证同一时刻只有一个备份或恢复任务在运行：
// - wx 独占创建锁文件（原子）；已存在则拒绝（明确失败，不排队覆盖）。
// - 锁文件记录 owner/token/pid/createdAt，释放时用 token 校验，避免误删他人锁。
// - 锁在备份根目录下，不污染 dataDir。

import { randomUUID } from "node:crypto";
import { open, readFile, unlink, mkdir } from "node:fs/promises";
import path from "node:path";

const LOCK_FILENAME = ".backup-task.lock";

async function readLock(lockPath) {
  let text;
  try {
    text = await readFile(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try { return JSON.parse(text); } catch { return null; }
}

// 尝试获取任务锁；成功返回 { release() }，失败（已有任务）抛 BACKUP_BUSY。
export async function acquireBackupLock(backupRoot) {
  await mkdir(backupRoot, { recursive: true });
  const lockPath = path.join(backupRoot, LOCK_FILENAME);
  const token = randomUUID();
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") {
      const doc = await readLock(lockPath);
      throw new Error("BACKUP_BUSY: another backup/restore task holds the lock (" + (doc?.token || "unknown") + ")");
    }
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify({ token, pid: process.pid, createdAt: Date.now() }) + "\n", "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  let released = false;
  return {
    token,
    lockPath,
    async release() {
      if (released) return;
      released = true;
      const doc = await readLock(lockPath);
      if (doc && doc.token === token) {
        await unlink(lockPath).catch((error) => { if (error?.code !== "ENOENT") throw error; });
      }
    }
  };
}
