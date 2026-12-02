// 本地安装身份提供者（SERVER-TX-R1B-LOCAL-IDENTITY / LOCK-LIFECYCLE-SAFETY-FIX）。
//
// 职责：为「一个 dataDir = 一个本地安装实例」提供稳定 installationId 与派生 ownerId。
// 边界：
// - 这是安装身份，不是操作人认证；不得当作权限凭据（任务 §一.10）。
// - 不使用机器硬件指纹，只生成随机 UUID v4（任务 §一.4）。
// - 文件持久化在 dataDir，不写源码目录 / 临时构建目录（任务 §一.5/§五）。
// - 未来云端身份由另一个 provider 实现同一接口（initialize/getIdentity），
//   业务侧只调用 getCurrentOwnerId()，不直接读取本文件（任务 §一.8/§二.B）。
//
// ============ 锁协议 v3：Epoch 不可变锁（为什么旧协议不安全）============
//
// 旧协议的两个竞争窗口（都已用具体的事件顺序证明）：
//
// 窗口1「陈旧检查 → rename 认领」：
//   A1. 进程 A stat(lock) 看到 mtime 超 30s，判定陈旧；
//   B1. 旧持有者 B 正常释放，unlink(lock)；
//   C1. 进程 C open(lock,'wx') 创建活跃新锁（mtime=现在）；
//   A2. A 执行 rename(lock, claim) —— rename 按「路径」操作，搬走的是 C 的新锁！
//   后果：A 把刚创建的活跃锁当成陈旧锁搬走，违反「不得回收新锁」。
//   根因：stat 与 rename 之间没有任何原子性，stat→rename 不是 CAS。
//
// 窗口2「读 token → unlink 释放」：
//   A1. 持有者 C 读 lock 内容，确认 token 是自己的；
//   B1. 进程 B 判陈旧后 rename(lock, claim) 搬走 C 的锁；
//   C1. 进程 D wx 创建新锁（token=T_D）；
//   A2. C 执行 unlink(lock) —— 删掉的是 D 刚创建的新锁！
//   后果：D 在不知情下丢失锁，可能与其它进程同时进入临界区。
//   根因：read 与 unlink 之间没有任何原子性，read→unlink 不是 CAS。
//
// 以及「仅凭 mtime 判陈旧」：持有者执行超过 STALE_LOCK_MS 时是活跃锁，
// 却被当作陈旧锁回收 —— mtime 无法区分「崩溃锁」与「慢活跃锁」。
//
// ============ 新协议如何严格消除上述窗口 ============
//
// 数据结构（epoch 单调递增，永不复用）：
//   - installation.json                 身份真相源（不可变，一旦创建不改写）
//   - .installation.json.lock.<E>        第 E 代锁文件，内容 {epoch,token,pid,createdAt}
//                                       一旦创建「内容永不修改」
//   - .installation.json.done.<E>        第 E 代的墓碑（释放时由 lock.<E> 原子改名而来）
//   - .installation.json.cand.<E>.<tok>  私有候选（完整写入+fsync 后 link 成锁）
//
// 关键不变量与证明：
//   I1. 占位用 link(cand, lock.<E>)：link 是 create-if-absent 原子操作，
//       同一 epoch 只有一个进程能成功（其余 EEXIST/EPERM）。没有 stat→rename 窗口。
//   I2. epoch = 扫描到的 max(lock.*, done.*)+1，单调递增且**永不复用**，
//       因为释放留下 done.<E> 墓碑（而非 unlink），maxEpoch 不会回退。
//   I3. 释放 = rename(lock.<E>, done.<E>)（原子），每个进程只释放「自己 epoch 的锁」。
//       epoch 由 I1 唯一分配 ⇒ 物理上不可能删/改别人的锁。窗口2 消失：
//       即使旧持有者「复活」执行释放，它只会把早已结束的 lock.<E> 再改一次名，
//       不会触碰 E+1 的新锁（不同文件名）。
//   I4. 回收 = 在更高 epoch 上 link 一个新锁，而**不是删除旧锁**。
//       窗口1 消失：A 判陈旧后并不操作 lock.<maxEpoch>，而是 link(lock.<E+1>)；
//       即便期间 C 新建了锁，它也只能是 lock.<E+1>（A 会 EEXIST 失败），
//       A 绝不可能搬走或删除 C 的锁。
//   I5. 判活用 process.kill(pid,0)（ESRCH=死亡，其它一律保守视为存活）。
//       PID 存活 ⇒ 即使超过 STALE_LOCK_MS 也绝不回收，只会等待至超时明确失败。
//       满足「不能仅凭 mtime 误回收活跃锁」；「宁可明确失败也不破坏锁状态」。
//   I6. 身份文件用 link(tmp, installation.json) create-if-absent 发布：
//       即使锁因极端情况失效，两个候选也只有一个能成为 installation.json，
//       另一个 EEXIST 后读回并复用 —— 绝不会把身份覆盖成另一个不同 ID。
//   I7. 崩溃点：
//       (a) 写 cand 途中崩溃 → cand 不完整但未被 link 成 lock，不被识别为锁；
//       (b) link 成 lock 后、写身份前崩溃 → PID 死亡 ⇒ 他进程判陈旧 ⇒ 推进 epoch；
//       (c) 身份 tmp rename/link 途中崩溃 → installation.json 要么不存在要么完整；
//       (d) 释放途中崩溃 → lock.<E> 残留但 PID 死亡 ⇒ 推进 epoch 恢复。
//   局限：PID 被 OS 复用（他人进程重用同一 pid）⇒ 误判存活 ⇒ 等待至超时明确失败，
//         不会误删/误回收（安全侧），记录为已知风险。

import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink, mkdir, link, readdir } from "node:fs/promises";
import path from "node:path";
import { dataDir } from "../app-paths.js";
import { deriveLocalOwnerId, isUuidV4, isValidOwnerId } from "./owner-id.js";

export const IDENTITY_FILENAME = "installation.json";
export const IDENTITY_SCHEMA_VERSION = 1;
export const DEFAULT_INIT_TIMEOUT_MS = 10000;
// 仅作为观测/诊断阈值与测试夹具参考；v3 协议判活以 PID 为准，绝不单凭 mtime 回收。
export const STALE_LOCK_MS = 30000;
const POLL_INTERVAL_MS = 25;
const LOCK_DOC_VERSION = 2;
const LOCK_PREFIX = ".installation.json.lock.";
const DONE_PREFIX = ".installation.json.done.";
const CAND_PREFIX = ".installation.json.cand.";
// link 在 Windows 并发/目标存在时可能抛这些 code，统一视为「本轮没抢到」。
const CONTENTION_CODES = new Set(["EEXIST", "EPERM", "EBUSY", "EACCES"]);

function resolveIdentityPaths(dataDirOverride) {
  const root = dataDirOverride ? path.resolve(dataDirOverride) : dataDir;
  return { root, file: path.join(root, IDENTITY_FILENAME) };
}

function lockPathForEpoch(root, epoch) {
  return path.join(root, LOCK_PREFIX + epoch);
}
function donePathForEpoch(root, epoch) {
  return path.join(root, DONE_PREFIX + epoch);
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

// I6：先写完整 tmp 并 fsync，再用 link（create-if-absent）原子发布身份。
// 返回 true=我发布成功；false=已存在有效身份（读回复用）；抛错=真正系统错误。
async function atomicWriteIdentityIfAbsent(file, candidate) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${IDENTITY_FILENAME}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(candidate, null, 2) + "\n", "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temporary, file); // 原子 create-if-absent：只有第一个成功
    await unlink(temporary).catch(() => {});
    return true;
  } catch (error) {
    await unlink(temporary).catch(() => {});
    if (CONTENTION_CODES.has(error?.code)) return false; // 别人已创建
    throw error;
  }
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readLockDocument(lockPath) {
  let text;
  try {
    text = await readFile(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const doc = JSON.parse(text);
    if (!doc || typeof doc !== "object" || typeof doc.token !== "string" || !doc.token) return null;
    return doc;
  } catch {
    return null; // 锁内容损坏：视为不可信
  }
}

// I5：PID 判活。ESRCH=明确死亡；其它（含 EPERM 与未知错误）一律保守视为存活，
// 宁可等待至超时明确失败，也绝不误回收一个可能仍活跃的锁。
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    return true;
  }
}

// 陈旧 = PID 已死亡（不单凭 mtime）。内容不可解析的锁视为「无主」，可被推进 epoch 绕过。
export function isLockStale(doc) {
  if (!doc) return true;
  return !isPidAlive(doc.pid);
}

// 扫描所有 epoch（lock.* 与 done.* 取并集），保证 epoch 永不回退复用（I2）。
async function listLockEpochs(root) {
  let entries;
  try {
    entries = await readdir(root);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const epochs = new Set();
  for (const name of entries) {
    for (const prefix of [LOCK_PREFIX, DONE_PREFIX]) {
      if (!name.startsWith(prefix)) continue;
      const suffix = name.slice(prefix.length);
      if (/^\d+$/.test(suffix)) epochs.add(Number(suffix));
    }
  }
  return [...epochs].sort((a, b) => a - b);
}

// I1：完整写私有候选 → link 原子占位。成功返回持有信息，竞争失败返回 null。
async function tryOccupyEpoch(root, epoch) {
  const token = randomUUID();
  const candidatePath = path.join(root, `${CAND_PREFIX}${epoch}.${token}`);
  const lockPath = lockPathForEpoch(root, epoch);
  const doc = { version: LOCK_DOC_VERSION, epoch, token, pid: process.pid, createdAt: Date.now() };
  const handle = await open(candidatePath, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(doc) + "\n", "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(candidatePath, lockPath); // 原子：同 epoch 只有一个赢家
    return { epoch, token, lockPath, candidatePath };
  } catch (error) {
    await unlink(candidatePath).catch(() => {});
    if (CONTENTION_CODES.has(error?.code)) return null;
    throw error;
  }
}

// I3：释放 = 把「自己 epoch 的锁」原子改名为墓碑，并清理私有候选。
// 只碰自己的 lock.<E>；即使已失去所有权也不会影响更高 epoch 的新锁。
async function releaseEpoch(held) {
  const doc = await readLockDocument(held.lockPath);
  if (doc && doc.token === held.token) {
    try {
      await rename(held.lockPath, donePathForEpoch(held.root || path.dirname(held.lockPath), held.epoch));
    } catch (error) {
      if (!CONTENTION_CODES.has(error?.code)) throw error;
    }
  }
  await unlink(held.candidatePath).catch(() => {});
}

// 初始化安装身份：同一 dataDir 的多个进程/Worker 最终必须收敛到同一 installationId。
export async function initializeInstallationIdentity({ dataDir: dataDirOverride, timeoutMs } = {}) {
  const { root, file } = resolveIdentityPaths(dataDirOverride);
  const deadline = Date.now() + Number(timeoutMs || DEFAULT_INIT_TIMEOUT_MS);

  // 快路径：已有有效身份直接复用（I：已有身份永远优先）。
  const existing = await readExisting(file);
  if (existing) return existing;

  await mkdir(root, { recursive: true });

  for (;;) {
    if (Date.now() > deadline) throw new Error("INSTALLATION_IDENTITY_INIT_TIMEOUT");

    // 二次检查（含循环内，防止等待期间他人已创建）。
    const again = await readExisting(file);
    if (again) return again;

    const epochs = await listLockEpochs(root);
    const maxEpoch = epochs.length ? epochs[epochs.length - 1] : 0;

    if (maxEpoch > 0) {
      const doc = await readLockDocument(lockPathForEpoch(root, maxEpoch));
      if (doc && !isLockStale(doc)) {
        // 活跃锁（PID 存活）⇒ 即使超过 STALE_LOCK_MS 也绝不回收，继续等待。
        await sleep(POLL_INTERVAL_MS);
        continue;
      }
      // 陈旧/损坏锁 ⇒ 不删除它，只在更高 epoch 抢占（I4：不碰旧锁）。
    }

    const targetEpoch = maxEpoch + 1;
    const held = await tryOccupyEpoch(root, targetEpoch);
    if (!held) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    try {
      const finalCheck = await readExisting(file);
      if (finalCheck) return finalCheck;
      const candidate = buildCandidate();
      const published = await atomicWriteIdentityIfAbsent(file, candidate);
      if (published) return candidate;
      const winner = await readExisting(file);
      if (winner) return winner;
      throw new Error("INSTALLATION_IDENTITY_WRITE_LOST");
    } finally {
      await releaseEpoch({ ...held, root }).catch(() => {});
    }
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
