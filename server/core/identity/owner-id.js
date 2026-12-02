// ownerId 命名空间与校验规则（SERVER-TX-R1B-LOCAL-IDENTITY）。
//
// 设计约束（任务 §一）：
// - 本地安装身份不等于操作人认证：ownerId 只表示「哪个本地安装实例」，
//   不提供多操作系统用户之间的权限隔离，也不得被当作认证凭据。
// - 不允许固定默认值，尤其是历史遗留的 "installation-local"。
// - 命名空间让未来 CloudIdentityProvider 可以提供 `cloud:<accountId>`，
//   而不需要修改业务层或读取安装身份文件。

export const LOCAL_OWNER_PREFIX = "local:";
export const LEGACY_DEFAULT_OWNER = "installation-local";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// namespace:identifier —— namespace 小写字母开头，identifier 允许 UUID / 账号 ID 等。
const OWNER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}:[A-Za-z0-9_-]{1,128}$/;

export function isUuidV4(value) {
  return UUID_V4.test(String(value || ""));
}

// 从 installationId 派生本地 ownerId。installationId 非法时明确报错，不回退。
export function deriveLocalOwnerId(installationId) {
  if (!isUuidV4(installationId)) throw new Error("invalid_installation_id");
  return LOCAL_OWNER_PREFIX + String(installationId).toLowerCase();
}

export function isValidOwnerId(ownerId) {
  const value = typeof ownerId === "string" ? ownerId : "";
  if (!value || value.trim() !== value) return false;
  if (value === LEGACY_DEFAULT_OWNER) return false;
  return OWNER_ID_PATTERN.test(value);
}

// 任何生产写入都必须通过这里；缺失或无效一律抛错，禁止静默默认 owner。
export function requireValidOwnerId(ownerId) {
  if (!isValidOwnerId(ownerId)) throw new Error("invalid_owner_id");
  return ownerId;
}
