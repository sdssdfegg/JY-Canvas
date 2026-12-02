// SERVER-TX-R1C：备份路径与策略配置。
//
// 边界：本模块只解析/校验路径与保留策略常量，不做任何文件 IO 之外的副作用，
// 不接触安装身份逻辑，也不修改任何业务 API。
//
// 默认备份根目录与 dataDir **分离**（rootDir/backups，而 dataDir=rootDir/data）。
// 允许通过环境变量 JINGYIN_BACKUP_ROOT 或显式参数覆盖，但必须经过安全校验，
// 防止误指向原始数据目录 / 危险目录。

import path from "node:path";
import { lstat } from "node:fs/promises";
import { rootDir, dataDir } from "../app-paths.js";

export const BACKUP_SCHEMA_VERSION = 1;
export const DEFAULT_DAILY_KEEP = 7;
export const DEFAULT_WEEKLY_KEEP = 4;
export const MANIFEST_FILENAME = "manifest.json";
export const DATABASE_SUBDIR = "database";
export const DATA_SUBDIR = "data";
export const KINDS = Object.freeze(["manual", "daily", "weekly"]);

// 危险目标：文件系统根、Windows 系统目录、node 模块目录等。
function isDangerousRoot(target) {
  const normalized = path.resolve(target);
  const windowsRoot = path.parse(normalized).root; // 例如 C:\ 或 /
  if (normalized === windowsRoot) return true;
  const lower = normalized.replace(/\\/g, "/").toLowerCase();
  const dangerous = [
    "/windows", "/system32", "/program files", "/program files (x86)",
    "/usr", "/etc", "/bin", "/sbin", "/var", "/proc", "/sys", "/dev",
    "/node_modules"
  ];
  return dangerous.some((d) => lower === d || lower.startsWith(d + "/"));
}

// 两个路径是否存在包含关系（a 是 b 的祖先，或 b 是 a 的祖先，或相等）。
function isPathOverlap(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (ra === rb) return true;
  // a 包含 b：relative(a,b) 不以 .. 开头且非绝对路径。
  const relAB = path.relative(ra, rb);
  const aContainsB = relAB !== "" && !relAB.startsWith("..") && !path.isAbsolute(relAB);
  if (aContainsB) return true;
  // b 包含 a。
  const relBA = path.relative(rb, ra);
  return relBA !== "" && !relBA.startsWith("..") && !path.isAbsolute(relBA);
}

// 解析并校验备份根目录。返回 path.resolve 后的绝对路径；不合法则抛错。
// effectiveDataDir：本次备份实际使用的 dataDir（生产=app-paths.dataDir，测试=临时目录）。
// 必须针对「实际 dataDir」校验重叠，否则定制部署/测试时校验会被绕过。
export function resolveBackupRoot(backupRootOverride, effectiveDataDir = dataDir) {
  const configured = backupRootOverride || process.env.JINGYIN_BACKUP_ROOT || path.join(rootDir, "backups");
  const resolved = path.resolve(configured);

  if (isDangerousRoot(resolved)) {
    throw new Error("BACKUP_ROOT_DANGEROUS: " + resolved);
  }
  // 备份根不得与本次实际 dataDir 重叠（不能等于、不能在其内部、也不能包含它）。
  if (isPathOverlap(resolved, path.resolve(effectiveDataDir))) {
    throw new Error("BACKUP_ROOT_OVERLAPS_DATA_DIR: " + resolved);
  }
  // 备份根不得位于源码目录内的 node_modules 等位置（由 isDangerousRoot 兜底）。
  return resolved;
}

// ============ manifest 路径安全（P0-2）============
// 严格校验一个「相对路径」是否安全可解析到 baseDir 内。
// 拒绝：空、绝对路径、盘符、UNC、.. 越界、混合分隔符、NUL、非法段。
// 返回 path.resolve(baseDir, relative)；任何违规抛 BACKUP_UNSAFE_PATH。
export function assertSafeRelativePath(relative, baseDir, label = "path") {
  if (typeof relative !== "string" || relative.length === 0) {
    throw new Error(`BACKUP_UNSAFE_PATH: ${label} empty`);
  }
  if (relative.includes("\0")) throw new Error(`BACKUP_UNSAFE_PATH: ${label} NUL`);
  // 绝对路径 / 盘符路径 / UNC 路径（含混合分隔符的 UNC）。
  if (path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative) || /^[/\\]{2}/.test(relative)) {
    throw new Error(`BACKUP_UNSAFE_PATH: ${label} absolute/drive/UNC: ${relative}`);
  }
  // 统一分隔符后逐段检查：不得有 .. / . / 空段。
  const segments = relative.replace(/\\/g, "/").split("/");
  for (const seg of segments) {
    if (seg === ".." || seg === "." || seg === "") {
      throw new Error(`BACKUP_UNSAFE_PATH: ${label} illegal segment: ${relative}`);
    }
  }
  // 最终路径必须在 baseDir 内（path.relative 双向检查，考虑大小写/分隔符）。
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, relative);
  const rel = path.relative(base, resolved);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`BACKUP_UNSAFE_PATH: ${label} escapes base: ${relative}`);
  }
  return resolved;
}

// ============ 符号链接安全（最后一轮补强）============
// 词法路径合法 ≠ 文件系统目标安全。逐组件用 lstat 检查从 root 到 target
// 的每一段（含中间目录与最终文件），任意符号链接（Windows junction 也返回
// isSymbolicLink）立即拒绝。ENOENT 交由调用方的 stat/readFile 处理。
//
// root 参数必须是已经词法校验过的基准目录。relative 必须是安全相对路径
// （先经 assertSafeRelativePath），不接受 .. / 绝对路径。
export async function assertNoSymlinksInPath(root, relative, label = "path") {
  const rootResolved = path.resolve(root);
  // P0-1：必须先用 lstat 检查 root 本身。词法上 root 是基准，但它自身也可能是
  // 指向外部目录的符号链接；不检查就会沿链接进入备份目录之外（独立审查发现）。
  // root 不存在时沿用原有约定：直接返回，交给调用方的 stat/readFile 明确失败。
  let rootStat;
  try {
    rootStat = await safeLstat(rootResolved);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error(`BACKUP_SYMLINK_FORBIDDEN: ${label} root is symlink: ${rootResolved}`);
  }

  const segments = String(relative).replace(/\\/g, "/").split("/").filter((s) => s && s !== ".");
  let current = rootResolved;
  for (const seg of segments) {
    current = path.join(current, seg);
    let st;
    try {
      st = await safeLstat(current); // 不跟随符号链接（测试可注入判定）
    } catch (error) {
      if (error?.code === "ENOENT") return; // 目标不存在，交给后续校验
      throw error;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`BACKUP_SYMLINK_FORBIDDEN: ${label} component is symlink: ${relative}`);
    }
  }
}

// 检查一个绝对目录路径（如 backupDir）从 root 到自身的每一个组件是否含符号链接。
export async function assertNoSymlinksAbsolute(root, absolutePath, label = "path") {
  const rel = path.relative(path.resolve(root), path.resolve(absolutePath));
  if (rel === "" ) {
    // 目标就是 root：检查 root 本身
    let st;
    try { st = await safeLstat(path.resolve(root)); } catch (e) { if (e?.code === "ENOENT") return; throw e; }
    if (st.isSymbolicLink()) throw new Error(`BACKUP_SYMLINK_FORBIDDEN: ${label} root is symlink`);
    return;
  }
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`BACKUP_UNSAFE_PATH: ${label} outside root: ${absolutePath}`);
  }
  await assertNoSymlinksInPath(root, rel, label);
}

// 测试专用：注入一个 lstat 判定函数以在无法创建真实符号链接的平台
// （如无开发者模式的 Windows）验证检测逻辑。仅测试环境生效，生产无此变量。
const SYMLINK_TEST_ENABLED = process.env.JINGYIN_R1C_SYMLINK_TEST === "1";
let symlinkTestOverride = null;
export function _r1cSetSymlinkTestOverride(fn) {
  if (!SYMLINK_TEST_ENABLED) throw new Error("R1C_SYMLINK_TEST_DISABLED");
  symlinkTestOverride = typeof fn === "function" ? fn : null;
}
async function safeLstat(target) {
  if (SYMLINK_TEST_ENABLED && typeof symlinkTestOverride === "function") {
    const override = await symlinkTestOverride(target);
    if (override) return override; // { isSymbolicLink: () => true/false }
  }
  return lstat(target);
}

// 生成备份 id：时间戳 + 随机后缀，保证多任务并发不重名。
export function generateBackupId(kind, now = Date.now(), random = Math.random().toString(16).slice(2, 10)) {
  if (!KINDS.includes(kind)) throw new Error("BACKUP_KIND_INVALID: " + kind);
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-"); // 文件系统安全
  return `${kind}-${stamp}-${random}`;
}

// 保留策略：返回应保留的备份 id 列表（按 createdAt 倒序取前 N）。
// 传入 entries = [{ id, createdAt }]，返回 { keepIds, removeIds }。
export function applyRetention(entries, { dailyKeep = DEFAULT_DAILY_KEEP, weeklyKeep = DEFAULT_WEEKLY_KEEP } = {}) {
  const sorted = [...entries].sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0) || String(b.id).localeCompare(String(a.id)));
  const keepIds = new Set();
  for (const [kind, limit] of [["daily", dailyKeep], ["weekly", weeklyKeep]]) {
    sorted.filter((e) => e.kind === kind).slice(0, limit).forEach((e) => keepIds.add(e.id));
  }
  // manual 备份不受自动保留清理（用户显式保留）。
  sorted.filter((e) => e.kind === "manual").forEach((e) => keepIds.add(e.id));
  const keep = sorted.filter((e) => keepIds.has(e.id)).map((e) => e.id);
  const remove = sorted.filter((e) => !keepIds.has(e.id)).map((e) => e.id);
  return { keepIds: keep, removeIds: remove };
}
