// 本地安装身份提供者（SERVER-TX-R1B-LOCAL-IDENTITY）。
//
// 职责：为「一个 dataDir = 一个本地安装实例」提供稳定 installationId 与派生 ownerId。
// 边界：
// - 这是安装身份，不是操作人认证；不得当作权限凭据（任务 §一.10）。
// - 不使用机器硬件指纹，只生成随机 UUID v4（任务 §一.4）。
// - 文件持久化在 dataDir，不写源码目录 / 临时构建目录（任务 §一.5/§五）。
// - 未来云端身份由另一个 provider 实现同一接口（initialize/getIdentity），
//   业务侧只调用 getCurrentOwnerId()，不直接读取本文件（任务 §一.8/§二.B）。

import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink, stat, mkdir } from "node:fs/promises";
import path from "node:path";
import { dataDir } from "../app-paths.js";
import { deriveLocalOwnerId, isUuidV4, isValidOwnerId } from "./owner-id.js";

export const IDENTITY_FILENAME = "installation.json";
export const IDENTITY_SCHEMA_VERSION = 1;
export const DEFAULT_INIT_TIMEOUT_MS = 10000;
export const STALE_LOCK_MS = 30000;
const POLL_INTERVAL_MS = 25;

function resolveIdentityPaths(dataDirOverride) {
  const root = dataDirOverride ? path.resolve(dataDirOverride) : dataDir;
  return {
    root,
    file: path.join(root, IDENTITY_FILENAME),
    lock: path.join(root, "." + IDENTITY_FILENAME + ".lock")
  };
}

// 身份文件校验：任何字段缺失/损坏/不一致都抛 INSTALLATION_IDENTITY_CORRUPT，
// 绝不静默生成新 ID 覆盖（任务 §二.A「损坏时安全失败」）。
export function parseIdentityDocument(text) {
  let doc;
  try {
    doc = JSON.parse(String(text || ""));
  } catch {
    throw new Error("INSTALLATION_IDENTITY_CORRUPT: invalid JSON");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("INSTALLATION_IDENTITY_CORRUPT: not an object");
  }
  if (doc.version !== IDENTITY_SCHEMA_VERSION) {
    throw new Error("INSTALLATION_IDENTITY_CORRUPT: unsupported version");
  }
  if (!isUuidV4(doc.installationId)) {
    throw new Error("INSTALLATION_IDENTITY_CORRUPT: invalid installationId");
  }
  const expectedOwner = deriveLocalOwnerId(doc.installationId);
  if (doc.ownerId !== expectedOwner || !isValidOwnerId(doc.ownerId)) {
    throw new Error("INSTALLATION_IDENTITY_CORRUPT: ownerId mismatch");
  }
  if (!Number.isFinite(doc.createdAt) || doc.createdAt <= 0) {
    throw new Error("INSTALLATION_IDENTITY_CORRUPT: invalid createdAt");
  }
  return Object.freeze({
    version: doc.version,
    installationId: String(doc.installationId),
    ownerId: String(doc.ownerId),
    createdAt: Number(doc.createdAt)
  });
}

async function readExisting(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  // 空文件 = 损坏，不回退、不重建。
  return parseIdentityDocument(text);
}

function buildCandidate() {
  const installationId = randomUUID();
  return Object.freeze({
    version: IDENTITY_SCHEMA_VERSION,
    installationId,
    ownerId: deriveLocalOwnerId(installationId),
    createdAt: Date.now()
  });
}

// 原子写入：先写完整 tmp（wx 独占），再 rename 覆盖目标。
// rename 在同文件系统原子，读方永远看到完整文件，不会出现半截身份。
async function atomicWriteIdentity(file, candidate) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${IDENTITY_FILENAME}.${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(candidate, null, 2) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- 锁文件：带所有者 token ----------
// 锁文件不是空的 wx 标记，而是写入 {token, pid, createdAt}。token 是本次抢锁的唯一凭据，
// 释放/回收时必须比对，避免「误删别人刚拿到的新锁」这个竞争窗口。
const LOCK_VERSION = 1;

function buildLockDocument(token) {
  return { version: LOCK_VERSION, token, pid: process.pid, createdAt: Date.now() };
}

async function readLockDocument(lock) {
  let text;
  try {
    text = await readFile(lock, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const doc = JSON.parse(text);
    if (!doc || typeof doc !== "object" || typeof doc.token !== "string" || !doc.token) return null;
    return doc;
  } catch {
    return null; // 锁文件损坏视为不可信，交给陈旧回收路径
  }
}

// 抢锁：wx 独占创建后立即写入 token 并 sync。返回自己的 token（成功）或 null（被占）。
async function tryAcquireLock(lock) {
  const token = randomUUID();
  let handle;
  try {
    handle = await open(lock, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") return null;
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify(buildLockDocument(token)) + "\n", "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(lock).catch(() => {});
    throw error;
  }
  await handle.close();
  return token;
}

// 释放锁：仅当锁文件里的 token 仍是自己的才删除（CAS 校验）。
// 这样即便持锁进程超时后被别人回收，旧持有者也不会删掉别人刚建立的新锁。
async function releaseLock(lock, token) {
  const doc = await readLockDocument(lock);
  if (!doc || doc.token !== token) return false;
  await unlink(lock).catch((error) => { if (error?.code !== "ENOENT") throw error; });
  return true;
}

// 陈旧锁回收的关键：把「判定陈旧」与「抢占回收权」合并成一个原子操作。
// 用 rename(lock, claimPath) 而非 stat 后 unlink：多个进程竞争同一个 lock 路径时，
// fs.rename 在该路径上只有一个能成功把它改名（其它进程随后 ENOENT 失败），
// 天然保证「只有一个进程拿到回收权」，不存在 stat→unlink 之间的竞争窗口。
// 成功后原锁被移到claimPath，原 lock 路径为空，竞争者可重新 wx 建立新锁。
async function claimStaleLock(lock, token) {
  const claimPath = `${lock}.claimed.${token}`;
  try {
    await rename(lock, claimPath); // 原子：源文件唯一，只有一个竞争者能成功
  } catch (error) {
    // 竞争失败（不是真正的错误）：POSIX 下别人抢先会让源文件消失 → ENOENT；
    // Windows 下多个进程同时 rename 同一文件会抛 EPERM/EBUSY/EACCES。
    // 这些都表示「本轮没抢到回收权」，交给调用方回循环重试，最终收敛或超时明确失败。
    if (["ENOENT", "EPERM", "EBUSY", "EACCES"].includes(error?.code)) return false;
    throw error;
  }
  // 认领成功。清理认领残留（最好努力；失败不影响正确性）。
  await unlink(claimPath).catch(() => {});
  return true;
}

// 初始化安装身份：同一 dataDir 的多个进程/Worker 最终必须收敛到同一 installationId。
//
// 并发安全原理：
//  1) 唯一写入凭据 = 锁文件。wx 创建 + token 校验保证同一时刻只有一个持有者。
//  2) 陈旧回收用 rename 原子转移锁路径：多进程竞争只有一个成功，避免 stat→unlink 窗口。
//  3) 陈旧判据结合 mtime 超阈值 + 二次确认；活跃锁(未超时)绝不会被回收。
//  4) 回收成功后再次读 installation.json（双重检查），杜绝重复建身份。
//  5) 整个流程只有「持锁 + 二次检查确认为空」才 buildCandidate，绝不静默生成第二个 ID。
export async function initializeInstallationIdentity({ dataDir: dataDirOverride, timeoutMs } = {}) {
  const { root, file, lock } = resolveIdentityPaths(dataDirOverride);
  const deadline = Date.now() + Number(timeoutMs || DEFAULT_INIT_TIMEOUT_MS);

  // 快路径：已有有效身份直接复用（第二进程/第二次启动走这里）。
  const existing = await readExisting(file);
  if (existing) return existing;

  // 目录可能不存在（首次启动）；抢锁前创建。目录不可用（被文件占用/只读）时
  // mkdir 抛 ENOTDIR/EACCES/EEXIST —— 明确失败，不回退、不生成临时身份。
  await mkdir(root, { recursive: true });

  // 持锁路径：二次检查 + 原子写身份；finally 用 token 安全释放。
  const writeIfHeld = async (token) => {
    try {
      const again = await readExisting(file);
      if (again) return again;
      const candidate = buildCandidate();
      await atomicWriteIdentity(file, candidate);
      return candidate;
    } finally {
      await releaseLock(lock, token).catch(() => {});
    }
  };

  // 阶段一：尝试抢锁（空锁或陈旧锁被清掉后的空位）。
  const initialToken = await tryAcquireLock(lock);
  if (initialToken) return writeIfHeld(initialToken);

  // 阶段二：锁被占，轮询等待或在确认陈旧后原子回收。
  let lastReclaimError = null;
  for (;;) {
    if (Date.now() > deadline) {
      if (lastReclaimError) throw new Error("INSTALLATION_IDENTITY_LOCK_RECLAIM_FAILED: " + String(lastReclaimError?.message || lastReclaimError));
      throw new Error("INSTALLATION_IDENTITY_INIT_TIMEOUT");
    }
    const result = await readExisting(file);
    if (result) return result;

    const lockStat = await stat(lock).catch(() => null);
    if (!lockStat) {
      // 锁刚被释放，尝试抢占空位。
      const token = await tryAcquireLock(lock);
      if (token) return writeIfHeld(token);
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    // 活跃锁（mtime 未超阈值）绝不回收，继续等。
    if (Date.now() - lockStat.mtimeMs <= STALE_LOCK_MS) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    // 二次确认：再次读取 mtime，仍超阈值才尝试原子回收，缩小误判窗口。
    const recheck = await stat(lock).catch(() => null);
    if (!recheck || Date.now() - recheck.mtimeMs <= STALE_LOCK_MS) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    // 原子回收：rename 唯一源锁路径，多进程只有一个成功。
    const reclaimToken = randomUUID();
    let claimed;
    try {
      claimed = await claimStaleLock(lock, reclaimToken);
    } catch (error) {
      lastReclaimError = error;
      throw new Error("INSTALLATION_IDENTITY_LOCK_RECLAIM_FAILED: " + String(error?.message || error));
    }
    if (!claimed) {
      // 别的进程已抢先回收/释放，下一轮重新检查（可能身份已生成）。
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    // 回收成功：必须再次读取 installation.json（双重检查），避免重复生成身份。
    const afterClaim = await readExisting(file);
    if (afterClaim) return afterClaim;
    // 抢占刚腾空的锁位；若被别的进程先占，回到循环等待。
    const token = await tryAcquireLock(lock);
    if (token) return writeIfHeld(token);
    await sleep(POLL_INTERVAL_MS);
  }
}

// 进程内缓存：服务启动初始化一次，业务侧通过 getter 读取，避免各处重复初始化。
let cachedIdentity = null;

export async function initializeInstallationIdentityCached(options = {}) {
  if (cachedIdentity) return cachedIdentity;
  cachedIdentity = await initializeInstallationIdentity(options);
  return cachedIdentity;
}

export function getInstallationId() {
  if (!cachedIdentity) throw new Error("INSTALLATION_IDENTITY_NOT_INITIALIZED");
  return cachedIdentity.installationId;
}

export function getCurrentOwnerId() {
  if (!cachedIdentity) throw new Error("INSTALLATION_IDENTITY_NOT_INITIALIZED");
  return cachedIdentity.ownerId;
}

export function getIdentitySnapshot() {
  if (!cachedIdentity) throw new Error("INSTALLATION_IDENTITY_NOT_INITIALIZED");
  return cachedIdentity;
}

// 仅测试用：清空进程内缓存（不影响磁盘身份文件）。
export function _resetIdentityCacheForTests() {
  cachedIdentity = null;
}

// 身份提供者接口（未来 CloudIdentityProvider 实现同样的 initialize/getIdentity 即可替换）。
export const localInstallationIdentityProvider = Object.freeze({
  name: "local-installation",
  initialize: initializeInstallationIdentityCached,
  getIdentity: getIdentitySnapshot,
  getInstallationId,
  getOwnerId: getCurrentOwnerId
});
