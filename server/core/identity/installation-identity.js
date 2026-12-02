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
const STALE_LOCK_MS = 30000;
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

// 初始化安装身份：同一 dataDir 的多个进程/Worker 最终必须收敛到同一 installationId。
// 并发策略：.lock 文件 wx 独占抢锁；抢到者二次检查后原子写入；未抢到者轮询等锁后读取。
export async function initializeInstallationIdentity({ dataDir: dataDirOverride, timeoutMs } = {}) {
  const { root, file, lock } = resolveIdentityPaths(dataDirOverride);
  const deadline = Date.now() + Number(timeoutMs || DEFAULT_INIT_TIMEOUT_MS);

  // 快路径：已有有效身份直接复用（第二进程/第二次启动走这里）。
  const existing = await readExisting(file);
  if (existing) return existing;

  // 目录可能不存在（首次启动）；抢锁前创建。目录不可用（被文件占用/只读）时
  // mkdir 抛 ENOTDIR/EACCES/EEXIST —— 明确失败，不回退、不生成临时身份。
  await mkdir(root, { recursive: true });

  let acquired = false;
  try {
    const handle = await open(lock, "wx");
    await handle.close();
    acquired = true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }

  if (acquired) {
    try {
      // 双重检查：等锁期间其它进程可能已写入，避免重复生成身份。
      const again = await readExisting(file);
      if (again) return again;
      const candidate = buildCandidate();
      await atomicWriteIdentity(file, candidate);
      return candidate;
    } finally {
      await unlink(lock).catch(() => {});
    }
  }

  // 未抢到锁：等待持锁进程完成。超时明确失败，不自行生成新身份。
  for (;;) {
    if (Date.now() > deadline) throw new Error("INSTALLATION_IDENTITY_INIT_TIMEOUT");
    const result = await readExisting(file);
    if (result) return result;
    const lockStat = await stat(lock).catch(() => null);
    // 持锁进程崩溃留下的陈旧锁：超过阈值才清理，避免误删活跃锁。
    if (!lockStat || Date.now() - lockStat.mtimeMs > STALE_LOCK_MS) {
      const handle = await open(lock, "wx").catch((error) => (error?.code === "EEXIST" ? null : Promise.reject(error)));
      if (handle) {
        await handle.close();
        const again = await readExisting(file);
        if (again) { await unlink(lock).catch(() => {}); return again; }
        const candidate = buildCandidate();
        try {
          await atomicWriteIdentity(file, candidate);
        } finally {
          await unlink(lock).catch(() => {});
        }
        return candidate;
      }
    }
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
