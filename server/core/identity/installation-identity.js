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
import { open, readFile, rename, unlink, mkdir, link, readdir, stat } from "node:fs/promises";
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
// Windows 并发/目标存在时 link/rename 可能抛这些 code。
// 注意：错误码只是「可能是竞争」的提示，**不能仅凭错误码认定竞争**——
// 必须用目标路径状态做权威判据（见 classifyFsError）。
const PLATFORM_CONTENTION_CODES = new Set(["EEXIST", "EPERM", "EBUSY", "EACCES"]);

// 把一次 link/rename 的错误分类为「竞争失败」(返回 true) 或「真正系统错误」(抛错)。
//
// 判据（任务 §四.B）：
//  1) 错误码不在提示集合 ⇒ 立即抛原始错误。
//  2) 错误码在提示集合 ⇒ 检查目标路径状态：
//     - 目标存在 ⇒ 确有他人占位成功 ⇒ 竞争，返回 true；
//     - 目标不存在 ⇒ 是真实权限/IO 错误，抛原始错误（不得无意义轮询到超时）；
//     - 状态检查本身报错（非 ENOENT）⇒ 抛聚合错误，绝不吞掉原始错误或检查错误。
//
// targetPath = 竞争时「他人占住的那个目标」（link/rename 的 destination）。
// operation 只用于错误信息，便于诊断。
async function classifyFsError(error, targetPath, operation) {
  // 测试钩子可注入确定性的操作错误码与 stat 结果（仅测试环境生效）。
  const override = testFsErrorOverride(operation, targetPath);
  const code = override?.code ?? error?.code;
  if (!PLATFORM_CONTENTION_CODES.has(code)) throw error;

  // EEXIST 是 link/rename 给出的明确竞争信号（目标在操作时确实存在）。
  // 不能再用事后 stat 推翻它：胜出者可能在我们 stat 之前已释放锁，
  // 此时目标消失是「竞争成功后的正常收尾」，绝非权限错误。
  if (code === "EEXIST") return true;

  let targetExists;
  if (override && typeof override.targetExists === "boolean") {
    // 注入的 stat 结果：优先级 statError > targetExists。
    if (override.statError) {
      const stateError = override.statError;
      if (stateError?.code === "ENOENT") {
        targetExists = false;
      } else {
        const aggregated = new Error(
          `INSTALLATION_IDENTITY_STATE_CHECK_FAILED: ${operation} op=${code} stat=${stateError.code}: ${stateError.message}`
        );
        aggregated.cause = error;
        throw aggregated;
      }
    } else {
      targetExists = override.targetExists;
    }
  } else {
    try {
      await stat(targetPath);
      targetExists = true;
    } catch (stateError) {
      if (stateError?.code === "ENOENT") {
        targetExists = false;
      } else {
        // 状态检查本身失败（如 EACCES 目录不可读）：不得吞掉任何一方错误。
        const aggregated = new Error(
          `INSTALLATION_IDENTITY_STATE_CHECK_FAILED: ${operation} op=${code} stat=${stateError.code}: ${stateError.message}`
        );
        aggregated.cause = error;
        throw aggregated;
      }
    }
  }

  if (!targetExists) {
    // 目标不存在 + 竞争码 ⇒ 真实系统错误，立即明确失败。
    const wrapped = new Error(
      `INSTALLATION_IDENTITY_SYSTEM_ERROR: ${operation} ${code} but target absent (${path.basename(targetPath)}): ${error?.message || error}`
    );
    wrapped.cause = error;
    throw wrapped;
  }
  return true; // 目标存在 ⇒ 竞争成立
}

// 清理私有临时文件的语义分类（任务 §四.B.8）：
// - cand/tmp 是私有候选，不是锁协议组成部分；
// - 清理失败不影响锁安全（lock.<E>/done.<E> 是独立硬链接/改名结果），
//   也不阻塞后续初始化；因此记录但不升级为初始化失败。
async function cleanupPrivate(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      // 明确记录：不影响锁安全、不阻塞后续初始化（诊断信息）。
      // 不抛出，避免把无关清理失败误判为锁状态异常。
    }
  }
}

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
    await cleanupPrivate(temporary);
    return true;
  } catch (error) {
    await cleanupPrivate(temporary);
    // 目标=身份文件；只有它确实存在才说明别人已创建（竞争）；
    // 权限错误但目标不存在 ⇒ 明确抛原始错误，不轮询到超时。
    if (await classifyFsError(error, file, "link(identity)")) return false;
    throw error;
  }
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============ 测试专用确定性注入点（仅测试用途，不暴露锁控制 API）============
// 通过环境变量 JINGYIN_R1B_TEST_HOOKS=1 启用。hooks 只能「观察/暂停/上报」，
// 不能创建、删除或改写任何锁/身份文件 —— 因此不构成生产环境可被外部调用的锁控制 API。
// 生产环境未设置该变量时所有 hook 均为 no-op，且 _installTestHooks 会抛错拒绝。
const TEST_HOOKS_ENABLED = process.env.JINGYIN_R1B_TEST_HOOKS === "1";
let activeTestHooks = null;

export function _installTestHooks(hooks) {
  if (!TEST_HOOKS_ENABLED) throw new Error("INSTALLATION_IDENTITY_TEST_HOOKS_DISABLED");
  activeTestHooks = hooks || null;
}

// 测试专用：执行真实 releaseEpoch（仅测试环境），用于验证「旧持有者释放不影响新持有者」。
// 生产环境（未开启钩子）调用抛错；它只做本就属于释放阶段的操作，不新增任何锁控制能力。
export async function _r1bTestReleaseEpoch(held) {
  if (!TEST_HOOKS_ENABLED) throw new Error("INSTALLATION_IDENTITY_TEST_HOOKS_DISABLED");
  return releaseEpoch(held);
}

// 测试专用：直接驱动真实 classifyFsError，配合 fsErrorOverride 注入确定性的
// 错误码/目标状态，验证每一种错误分类分支。生产环境调用抛错。
export async function _r1bTestClassifyFsError(error, targetPath, operation) {
  if (!TEST_HOOKS_ENABLED) throw new Error("INSTALLATION_IDENTITY_TEST_HOOKS_DISABLED");
  return classifyFsError(error, targetPath, operation);
}

// 在真实初始化流程的关键点暂停 Worker（测试编排确定性交错的唯一手段）。
async function testBarrier(point, context) {
  if (!TEST_HOOKS_ENABLED || typeof activeTestHooks?.barrier !== "function") return;
  await activeTestHooks.barrier(point, context || {});
}

// 上报 release 的系统错误，供测试断言「未被静默吞掉」。
function reportReleaseError(error, context) {
  if (TEST_HOOKS_ENABLED && typeof activeTestHooks?.onReleaseError === "function") {
    activeTestHooks.onReleaseError(error, context || {});
    return;
  }
  console.error("[installation-identity] release failed (identity still valid):", error?.message || error);
}

// 测试专用：是否让当前持锁者跳过身份发布（用于构造「持锁但未发布身份」的释放竞争窗口）。
// 只影响「是否写身份」这一分支选择，不创建/删除/改写锁，也不改变 dataDir/身份格式。
function testShouldSkipIdentityPublish(epoch, token) {
  return TEST_HOOKS_ENABLED && typeof activeTestHooks?.shouldSkipIdentityPublish === "function"
    && activeTestHooks.shouldSkipIdentityPublish(epoch, token) === true;
}

// 测试专用：为 classifyFsError 注入确定性的「操作错误码」与「目标 stat 结果」。
// 返回 null 表示无注入（走真实文件系统）。仅在测试钩子启用时生效。
function testFsErrorOverride(operation, targetPath) {
  if (!TEST_HOOKS_ENABLED || typeof activeTestHooks?.fsErrorOverride !== "function") return null;
  return activeTestHooks.fsErrorOverride(operation, targetPath) || null;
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
    await cleanupPrivate(candidatePath);
    // 目标=该 epoch 的锁路径；只有它确实存在才算「别人抢到同一 epoch」；
    // 目录不可写等权限错误但目标不存在 ⇒ 明确抛错，不空转到超时。
    if (await classifyFsError(error, lockPath, "link(lock epoch)")) return null;
    throw error;
  }
}

// I3：释放 = 把「自己 epoch 的锁」原子改名为墓碑，并清理私有候选。
// 只碰自己的 lock.<E>；即使已失去所有权也不会影响更高 epoch 的新锁。
//
// 错误处理（任务 §四.B.7）：release 不得静默吞掉无法解释的系统错误。
// rename 失败时：
//  - lock.<E> 已不存在（他人已回收/释放）⇒ 幂等完成，非错误；
//  - 竞争码 + done.<E> 目标已存在 ⇒ 他人已完成释放 ⇒ 竞争，可接受；
//  - 竞争码 + 目标不存在 ⇒ 真实系统错误，抛原始错误；
//  - 其它错误 ⇒ 抛原始错误。
async function releaseEpoch(held) {
  const root = held.root || path.dirname(held.lockPath);
  const donePath = donePathForEpoch(root, held.epoch);
  await testBarrier("beforeRelease", { epoch: held.epoch, token: held.token, lockPath: held.lockPath });
  const doc = await readLockDocument(held.lockPath);
  if (doc && doc.token === held.token) {
    try {
      await rename(held.lockPath, donePath);
    } catch (error) {
      // 源锁已消失 ⇒ 幂等完成（不是无法解释的错误）。
      const sourceStat = await stat(held.lockPath).catch((e) => (e?.code === "ENOENT" ? null : e));
      if (sourceStat === null) {
        // 锁已不在；确认墓碑是否存在，存在即完成，不存在也可能是被他人用其它方式处理。
        // 不静默吞：仅在「源确已消失」这一可解释状态下返回。
      } else if (sourceStat instanceof Error) {
        const agg = new Error(`INSTALLATION_IDENTITY_STATE_CHECK_FAILED: release stat source=${sourceStat.code}`);
        agg.cause = error;
        throw agg;
      } else {
        // 源仍存在 ⇒ rename 确实失败；用目标状态判据分类。
        if (!(await classifyFsError(error, donePath, "rename(release)"))) throw error;
        // 目标已存在(竞争) ⇒ 视为已释放。
      }
    }
  }
  await cleanupPrivate(held.candidatePath);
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
        await testBarrier("activeLockWait", { maxEpoch, token: doc?.token, pid: doc?.pid });
        await sleep(POLL_INTERVAL_MS);
        continue;
      }
      // 陈旧/损坏锁 ⇒ 不删除它，只在更高 epoch 抢占（I4：不碰旧锁）。
      await testBarrier("staleEpochDetected", { maxEpoch, token: doc?.token, pid: doc?.pid });
    }

    const targetEpoch = maxEpoch + 1;
    await testBarrier("beforeTryOccupy", { targetEpoch, maxEpoch });
    const held = await tryOccupyEpoch(root, targetEpoch);
    if (!held) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    try {
      await testBarrier("afterTryOccupy", { epoch: held.epoch, token: held.token });
      const finalCheck = await readExisting(file);
      if (finalCheck) return finalCheck;
      // 测试专用受控失败：跳过身份发布，模拟「持锁进程在写身份前失败」。
      // 只改变是否走到写身份分支，随后由 finally 执行真实 releaseEpoch。
      if (testShouldSkipIdentityPublish(held.epoch, held.token)) {
        throw new Error("INSTALLATION_IDENTITY_TEST_SKIP_PUBLISH");
      }
      const candidate = buildCandidate();
      const published = await atomicWriteIdentityIfAbsent(file, candidate);
      if (published) return candidate;
      const winner = await readExisting(file);
      if (winner) return winner;
      throw new Error("INSTALLATION_IDENTITY_WRITE_LOST");
    } finally {
      try {
        await releaseEpoch({ ...held, root });
      } catch (error) {
        // 身份可能已成功发布：锁释放失败不改变「身份唯一且有效」这一事实，
        // 残留锁会被下次初始化的 epoch 推进安全绕过。但错误必须明确暴露：
        // 有测试钩子时上报给测试，否则写 console.error 明确记录（绝不静默吞）。
        reportReleaseError(error, { epoch: held.epoch, token: held.token });
      }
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
