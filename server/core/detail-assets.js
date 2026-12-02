// 一键详情素材持久化（SERVER-TX-TX1：权威存储已切换到 SQLite）。
//
// TX-1 之前：读写 data/detail-assets/index.json（进程内 Promise 锁）。
// TX-1 之后：权威存储是 server-tx.sqlite 的 assets + asset_references 表；
//   旧 index.json 保留为只读历史来源/恢复材料，业务代码不再写入它。
//   素材文件（图片）仍在 detailAssetDir，不搬动、不重命名、不重新编码。
//
// 读写入口保持不变（createDetailAsset / attachDetailAssets / releaseDetailAssets /
// getDetailAssetRecord / readDetailAsset），返回结构与旧版完全一致，API 无感知。
// 跨进程互斥由 SQLite BEGIN IMMEDIATE 事务提供，取代旧的进程内 indexLock。

import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, unlink, stat } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { detailAssetDir, dataDir } from "./app-paths.js";
import { openDatabase, closeDatabase, withTransaction } from "./tx-db/database.js";
import {
  putDetailAsset,
  getDetailAssetRow,
  attachDetailAssetReferences,
  releaseDetailAssetReferences,
  ensureDetailAssetsIndexes
} from "./tx-db/detail-assets-store.js";
import {
  migrateDetailAssetsToSqlite,
  isDetailAssetsMigrated,
  readLegacyDetailAssetsIndex
} from "./tx-db/json-migration.js";
import { getCurrentOwnerId, initializeInstallationIdentityCached } from "./identity/installation-identity.js";

const MIME_EXTENSIONS = Object.freeze({
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/avif": "avif"
});
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const ASSET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[4][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateAssetId(assetId) {
  const value = String(assetId || "");
  if (!ASSET_ID_PATTERN.test(value)) throw new Error("invalid_detail_asset_id");
  return value;
}

function validateScope(scope, groupId, screenId) {
  const value = String(scope || "draft");
  if (!["draft", "group", "screen"].includes(value)) throw new Error("invalid_detail_asset_scope");
  if (value !== "draft" && !String(groupId || "").trim()) throw new Error("detail_asset_group_id_required");
  if (value === "screen" && (screenId === undefined || screenId === null || String(screenId).trim() === "")) {
    throw new Error("detail_asset_screen_id_required");
  }
  return value;
}

function assetFilePath(assetId, filename) {
  const id = validateAssetId(assetId);
  const safeFilename = path.basename(String(filename || ""));
  const extension = path.extname(safeFilename).slice(1).toLowerCase();
  if (!Object.values(MIME_EXTENSIONS).includes(extension) || safeFilename !== id + "." + extension) {
    throw new Error("invalid_detail_asset_filename");
  }
  const root = path.resolve(detailAssetDir);
  const target = path.resolve(root, safeFilename);
  if (!target.startsWith(root + path.sep)) throw new Error("invalid_detail_asset_path");
  return target;
}

function publicAsset(record) {
  const reference = (record.role === "screen-reference"
    ? record.references?.find((item) => item.scope === "screen" && item.groupId === record.groupId
      && String(item.screenId ?? "") === String(record.screenId ?? ""))
    : record.references?.find((item) => item.scope === "group")
      || record.references?.find((item) => item.scope !== "screen")
      || record.references?.[0])
    || { scope: record.scope, groupId: record.groupId || null, screenId: record.screenId ?? null };
  return {
    assetId: record.assetId,
    role: record.role,
    scope: reference.scope,
    groupId: reference.groupId || null,
    screenId: reference.screenId ?? null,
    mimeType: record.mimeType,
    size: record.size,
    createdAt: record.createdAt,
    name: record.name,
    url: `/api/detail-assets/${record.assetId}`
  };
}

// ============ SQLite 上下文（操作级连接 + 惰性启动迁移）============
// 每次业务操作 open→close，避免长期持有连接（Windows 上会锁住临时目录/数据库文件）。
let migrationPromise = null;

function withStoreDb(fn) {
  // SQLite 需要 dataDir 父目录存在（全新安装首次调用业务 API 时可能尚未创建）。
  mkdirSync(dataDir, { recursive: true });
  const db = openDatabase({});
  try {
    ensureDetailAssetsIndexes(db);
    return fn(db);
  } finally {
    closeDatabase(db);
  }
}

// 确保迁移完成：首次业务读写前调用。多次并发调用共享同一个 Promise。
// 迁移失败时抛错——绝不让业务静默读写一份不完整的 SQLite。
export async function ensureDetailAssetsMigrated() {
  if (!migrationPromise) {
    migrationPromise = (async () => {
      // 已标记 completed 则跳过（旧 JSON 是只读历史，允许其保留原样）。
      const already = withStoreDb((db) => isDetailAssetsMigrated(db));
      if (already) return;
      const result = await migrateDetailAssetsToSqlite({
        databasePath: undefined, // 走 app-paths dataDir 默认路径
        dataDir,
        ownerId: await requireOwner()
      });
      if (!result.ok && result.status !== "skipped") {
        throw new Error("TX1_MIGRATION_REQUIRED: " + result.error + " (stage=" + result.stage + ")");
      }
    })().catch((error) => {
      migrationPromise = null; // 允许下次重试
      throw error;
    });
  }
  return migrationPromise;
}

// 仅供测试：重置迁移 Promise（连接本就操作级，无需关闭）。
export function _resetDetailAssetsForTest() {
  migrationPromise = null;
}

// 身份自愈：正常启动时 server/index.js 已初始化；但独立测试/工具直接调用本模块时
// 可能尚未初始化。惰性初始化是幂等的（进程内缓存 + 跨进程 epoch 锁），不改变身份语义。
async function requireOwner() {
  let ownerId = null;
  try { ownerId = getCurrentOwnerId(); } catch { /* 未初始化 */ }
  if (!ownerId) {
    await initializeInstallationIdentityCached();
    ownerId = getCurrentOwnerId();
  }
  if (!ownerId) throw new Error("TX1_OWNER_ID_REQUIRED");
  return ownerId;
}

// ============ 业务 CRUD（全部走 SQLite）============

export async function createDetailAsset(file, options = {}) {
  const role = String(options.role || "");
  if (!["product", "global-reference", "screen-reference"].includes(role)) throw new Error("invalid_detail_asset_role");
  const scope = validateScope(options.scope, options.groupId, options.screenId);
  if (role === "screen-reference" && scope !== "screen") throw new Error("screen_reference_requires_screen_scope");
  if (role !== "screen-reference" && scope === "screen") throw new Error("screen_scope_requires_screen_reference_role");
  const mimeType = String(file?.mimetype || file?.type || "").toLowerCase().split(";")[0].trim();
  const extension = MIME_EXTENSIONS[mimeType];
  if (!extension) throw new Error("unsupported_detail_asset_mime_type");
  const buffer = file?.buffer;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error("empty_detail_asset");
  if (buffer.length > MAX_ASSET_BYTES) throw new Error("detail_asset_too_large");

  await ensureDetailAssetsMigrated();
  const assetId = randomUUID();
  const filename = `${assetId}.${extension}`;
  const target = assetFilePath(assetId, filename);
  const createdAt = Date.now();
  const record = {
    assetId,
    role,
    scope,
    groupId: options.groupId ? String(options.groupId) : null,
    screenId: options.screenId ?? null,
    mimeType,
    size: buffer.length,
    createdAt,
    name: String(file.originalname || file.name || ("detail-asset." + extension)).replaceAll("/", "_").replaceAll("\\", "_").replace(/[\u0000-\u001f]/g, "_").slice(0, 180),
    filename,
    references: [{ scope, groupId: options.groupId ? String(options.groupId) : null, screenId: options.screenId ?? null }]
  };

  // 先写素材文件（磁盘），再写 DB 事务；DB 失败则回滚文件。
  await mkdir(detailAssetDir, { recursive: true });
  await writeFile(target, buffer, { flag: "wx" });
  try {
    const ownerId = await requireOwner();
    withStoreDb((db) => withTransaction(db, (tx) => putDetailAsset(tx, record, ownerId)));
  } catch (error) {
    await unlink(target).catch(() => {});
    throw error;
  }
  return publicAsset(record);
}

export async function attachDetailAssets(assetIds, options = {}) {
  const ids = Array.isArray(assetIds) ? [...new Set(assetIds.map(validateAssetId))] : [];
  const scope = validateScope(options.scope || "group", options.groupId, options.screenId);
  if (ids.length === 0) return [];
  await ensureDetailAssetsMigrated();
  const ownerId = await requireOwner();
  return withStoreDb((db) => withTransaction(db, (tx) => {
    // 屏幕引用身份校验（旧语义）。
    for (const id of ids) {
      const found = getDetailAssetRow(tx, id);
      if (!found) throw new Error("detail_asset_not_found");
      const record = found.record;
      if (record.role === "screen-reference") {
        if (scope !== "screen" || record.scope !== "screen"
          || String(record.groupId || "") !== String(options.groupId || "")
          || String(record.screenId ?? "") !== String(options.screenId ?? "")) {
          throw new Error("screen_reference_identity_mismatch");
        }
      } else if (scope === "screen" || record.scope === "screen") {
        throw new Error("screen_scope_requires_screen_reference_role");
      }
    }
    const records = attachDetailAssetReferences(tx, ids, {
      scope, groupId: options.groupId, screenId: options.screenId
    }, ownerId);
    return records.map(publicAsset);
  }));
}

export async function releaseDetailAssets(assetIds, options = {}) {
  const ids = Array.isArray(assetIds) ? [...new Set(assetIds.map(validateAssetId))] : [];
  const scope = String(options.scope || "");
  if (!["draft", "group", "screen"].includes(scope)) throw new Error("invalid_detail_asset_scope");
  if (scope !== "draft" && !String(options.groupId || "").trim()) throw new Error("detail_asset_group_id_required");
  if (scope === "screen" && (options.screenId === undefined || options.screenId === null || String(options.screenId).trim() === "")) {
    throw new Error("detail_asset_screen_id_required");
  }
  await ensureDetailAssetsMigrated();
  const result = withStoreDb((db) => withTransaction(db, (tx) => {
    // 身份校验。
    for (const id of ids) {
      const found = getDetailAssetRow(tx, id);
      if (!found) throw new Error("detail_asset_not_found");
      const record = found.record;
      if (record.role === "screen-reference") {
        if (scope !== "screen" || String(record.groupId || "") !== String(options.groupId || "")
          || String(record.screenId ?? "") !== String(options.screenId ?? "")) throw new Error("screen_reference_identity_mismatch");
      } else if (scope === "screen") throw new Error("screen_scope_requires_screen_reference_role");
    }
    return releaseDetailAssetReferences(tx, ids, {
      scope, groupId: options.groupId, screenId: options.screenId
    });
  }));

  // 引用归零的资产：事务后删除物理文件（旧语义，失败明确报错）。
  // store 返回 deletedRecords（含 filename），不搬动其它素材。
  const cleanupErrors = [];
  for (const record of (result.deletedRecords || [])) {
    try {
      await unlink(assetFilePath(record.assetId, record.filename));
    } catch (error) {
      if (error?.code !== "ENOENT") cleanupErrors.push(error);
    }
  }
  if (cleanupErrors.length) throw new Error("detail_asset_file_cleanup_failed");
  return {
    deleted: result.deletedAssetIds,
    retained: (result.retainedRecords || []).map(publicAsset)
  };
}

export async function getDetailAssetRecord(assetId, options = {}) {
  const id = validateAssetId(assetId);
  await ensureDetailAssetsMigrated();
  const found = withStoreDb((db) => getDetailAssetRow(db, id));
  if (!found) throw new Error("detail_asset_not_found");
  const record = found.record;
  if (record.role === "screen-reference"
    && (String(options.groupId || "") !== String(record.groupId || "")
      || String(options.screenId ?? "") !== String(record.screenId ?? ""))) {
    throw new Error("detail_asset_reference_mismatch");
  }
  const filePath = assetFilePath(record.assetId, record.filename);
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) throw new Error("detail_asset_file_missing");
  return { asset: publicAsset(record), filePath };
}

export async function readDetailAsset(assetId, options = {}) {
  const { asset, filePath } = await getDetailAssetRecord(assetId, options);
  const buffer = await readFile(filePath);
  return { asset, buffer };
}

// 只读历史来源查询（诊断/兼容用）：不参与业务写入。
export async function readLegacyIndexForDiagnostics() {
  return readLegacyDetailAssetsIndex();
}
