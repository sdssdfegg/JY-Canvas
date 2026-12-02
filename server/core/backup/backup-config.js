// SERVER-TX-R1C：备份路径与策略配置。
//
// 边界：本模块只解析/校验路径与保留策略常量，不做任何文件 IO 之外的副作用，
// 不接触安装身份逻辑，也不修改任何业务 API。
//
// 默认备份根目录与 dataDir **分离**（rootDir/backups，而 dataDir=rootDir/data）。
// 允许通过环境变量 JINGYIN_BACKUP_ROOT 或显式参数覆盖，但必须经过安全校验，
// 防止误指向原始数据目录 / 危险目录。

import path from "node:path";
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
