// SERVER-TX-TX1：detail-assets 业务域的 SQLite 数据访问层。
//
// 只负责 assets + asset_references 两张表上与 detail-assets 域相关的读写，
// 不接触素材文件（图片仍留在 detailAssetDir，DB 只存 storage_key 引用）。
// 事务边界由调用方用 withTransaction 明确；本模块的所有函数接收 db 连接。
//
// 字段映射（旧 index.json record → SQLite）：
//   assetId       → assets.asset_id（保持稳定，不重新生成）
//   role          → assets.role
//   filename      → assets.storage_key = "detail-assets/<filename>"（指向原文件，不搬动）
//   mimeType      → assets.mime_type
//   size          → assets.size_bytes
//   createdAt     → assets.created_at
//   name/scope/groupId/screenId/filename → assets.metadata_json（不静默丢弃未知字段）
//   references[]  → asset_references 多行（reference_type=scope, group_id, screen_id）

import { randomUUID } from "node:crypto";
import { getAsset, insertAsset, insertReference, listAssetReferences } from "./repository.js";

export const DETAIL_ASSETS_STORAGE_PREFIX = "detail-assets/";
export const DETAIL_ASSETS_DOMAIN = "detail-assets";

function serializeMetadata(record) {
  // 保留旧记录的全部已知字段 + 未知扩展字段（除 references 单独入库）。
  const { references, ...rest } = record;
  return JSON.stringify(rest);
}

function parseMetadata(metadataJson) {
  try {
    const parsed = JSON.parse(String(metadataJson || "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// 由 assetId + scope + groupId + screenId 派生稳定 reference_id（同一引用重复迁移不产生新 id）。
export function deriveReferenceId(assetId, scope, groupId, screenId) {
  const key = [assetId, scope, String(groupId || ""), String(screenId ?? "")].join("|");
  // 稳定 UUID v5 风格：用 key 的确定性哈希拼成合法 UUID 文本（仅作主键，不作安全用途）。
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (Math.imul(31, h) + key.charCodeAt(i)) | 0;
  const hex = (h >>> 0).toString(16).padStart(8, "0");
  return `ref-${hex}-${Buffer.from(key).toString("base64url").slice(0, 24)}`;
}

// 从 assets + asset_references 重建一条 detail-assets 记录（与旧 record 同构）。
export function rowToRecord(assetRow, referenceRows) {
  const meta = parseMetadata(assetRow.metadata_json);
  const references = (referenceRows || [])
    .filter((r) => r.state === "active")
    .map((r) => ({
      scope: r.reference_type,
      groupId: r.group_id || null,
      screenId: r.screen_id || null
    }));
  return {
    assetId: assetRow.asset_id,
    role: assetRow.role,
    scope: meta.scope ?? "draft",
    groupId: meta.groupId ?? null,
    screenId: meta.screenId ?? null,
    mimeType: assetRow.mime_type,
    size: Number(assetRow.size_bytes),
    createdAt: Number(assetRow.created_at),
    name: meta.name ?? "",
    filename: meta.filename ?? String(assetRow.storage_key).slice(DETAIL_ASSETS_STORAGE_PREFIX.length),
    references
  };
}

// 写入一条记录（迁移/新增共用）。db 连接由调用方持有，事务由调用方控制。
export function putDetailAsset(db, record, ownerId) {
  const storageKey = DETAIL_ASSETS_STORAGE_PREFIX + String(record.filename);
  const existing = getAsset(db, record.assetId);
  if (!existing) {
    insertAsset(db, {
      assetId: record.assetId,
      ownerId,
      role: record.role,
      storageKey,
      mimeType: record.mimeType,
      sizeBytes: record.size,
      createdAt: record.createdAt,
      state: "active",
      fileState: "present",
      metadataJson: serializeMetadata(record)
    });
  }
  // references：只插入尚不存在的（按稳定 reference_id 去重，幂等）。
  const present = new Set(
    listAssetReferences(db, record.assetId)
      .filter((r) => r.state === "active")
      .map((r) => r.reference_id)
  );
  for (const ref of record.references || []) {
    const referenceId = deriveReferenceId(record.assetId, ref.scope, ref.groupId, ref.screenId);
    if (present.has(referenceId)) continue;
    insertReference(db, {
      referenceId,
      assetId: record.assetId,
      ownerId,
      referenceType: String(ref.scope),
      groupId: ref.groupId || "",
      screenId: ref.screenId ?? "",
      state: "active",
      createdAt: record.createdAt
    });
  }
  return getAsset(db, record.assetId);
}

// 读取全部 detail-assets 记录（列表/迁移校验用）。只取本域 storage_key 前缀的资产。
export function listDetailAssetRecords(db) {
  const rows = db.prepare(
    "SELECT * FROM assets WHERE storage_key LIKE ? AND deleted_at IS NULL AND state='active' ORDER BY created_at, asset_id"
  ).all(DETAIL_ASSETS_STORAGE_PREFIX + "%");
  return rows.map((row) => rowToRecord(row, listAssetReferences(db, row.asset_id)));
}

// 读取单条记录（含活跃引用）；不存在返回 null。
export function getDetailAssetRow(db, assetId) {
  const row = getAsset(db, String(assetId));
  if (!row || row.state !== "active" || !String(row.storage_key).startsWith(DETAIL_ASSETS_STORAGE_PREFIX)) return null;
  return { row, references: listAssetReferences(db, row.asset_id), record: rowToRecord(row, listAssetReferences(db, row.asset_id)) };
}

// 更新引用：删除指定 scope/group/screen 的活跃引用；若某资产再无活跃引用则删除资产行。
// 返回 { deletedAssetIds: [], retainedRecords: [] }。物理文件删除由调用方在事务后处理。
export function releaseDetailAssetReferences(db, assetIds, { scope, groupId, screenId }) {
  const deletedAssetIds = [];
  const deletedRecords = [];
  const retainedRecords = [];
  for (const assetId of assetIds) {
    const found = getDetailAssetRow(db, assetId);
    if (!found) throw new Error("detail_asset_not_found");
    const { row, references, record } = found;
    const targetIds = references
      .filter((r) => r.state === "active" && r.reference_type === scope
        && String(r.group_id || "") === String(groupId || "")
        && String(r.screen_id ?? "") === String(screenId ?? ""))
      .map((r) => r.reference_id);
    const now = Date.now();
    for (const referenceId of targetIds) {
      db.prepare("UPDATE asset_references SET state='released', released_at=? WHERE reference_id=? AND state='active'")
        .run(now, referenceId);
    }
    const remaining = listAssetReferences(db, row.asset_id).filter((r) => r.state === "active");
    if (remaining.length === 0) {
      db.prepare("UPDATE assets SET state='released', file_state='absent', revision=revision+1, updated_at=? WHERE asset_id=?")
        .run(now, row.asset_id);
      deletedAssetIds.push(row.asset_id);
      deletedRecords.push(record); // 供调用方在事务后按 filename 删除物理文件
    } else {
      retainedRecords.push(rowToRecord(row, remaining));
    }
  }
  return { deletedAssetIds, deletedRecords, retainedRecords };
}

// 追加引用（attach）：对每条资产插入新引用（幂等去重）。
export function attachDetailAssetReferences(db, assetIds, { scope, groupId, screenId }, ownerId) {
  const records = [];
  for (const assetId of assetIds) {
    const found = getDetailAssetRow(db, assetId);
    if (!found) throw new Error("detail_asset_not_found");
    const { row, references } = found;
    const referenceId = deriveReferenceId(row.asset_id, scope, groupId, screenId);
    if (!references.some((r) => r.reference_id === referenceId && r.state === "active")) {
      insertReference(db, {
        referenceId,
        assetId: row.asset_id,
        ownerId,
        referenceType: String(scope),
        groupId: groupId || "",
        screenId: screenId ?? "",
        state: "active",
        createdAt: Date.now()
      });
    }
    records.push(rowToRecord(getAsset(db, row.asset_id), listAssetReferences(db, row.asset_id)));
  }
  return records;
}

// 惰性创建本域所需索引（在确认 assets 表存在后调用，避免破坏 R1A G3 残缺库场景）。
export function ensureDetailAssetsIndexes(db) {
  db.exec("CREATE INDEX IF NOT EXISTS idx_assets_owner_role_created ON assets(owner_id, role, created_at)");
}

export { randomUUID };
