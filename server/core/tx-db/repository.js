// 服务端资产事务基础设施 —— 基础 repository。
//
// 只提供表级读写原语，不构成业务接口；现有 /api/detail-assets 等路由不调用本模块。
// 所有写操作都接收 db 连接，由调用方用 withTransaction 明确事务边界。

import { requireValidOwnerId } from "../identity/owner-id.js";

// SERVER-TX-R1B：不再有 "installation-local" 默认回退。
// 生产写入必须显式提供有效 ownerId（由服务端身份模块 getCurrentOwnerId() 提供），
// 缺失/无效一律抛错，避免静默把所有资产归到同一个伪身份。
function normalizeOwner(ownerId) {
  return requireValidOwnerId(ownerId);
}

// ---------- assets ----------

export function insertAsset(db, asset) {
  const now = Number(asset.createdAt || Date.now());
  db.prepare(`INSERT INTO assets
    (asset_id, owner_id, role, storage_key, mime_type, size_bytes, sha256, state,
     file_state, revision, metadata_json, created_at, updated_at, expires_at, deleted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      String(asset.assetId),
      normalizeOwner(asset.ownerId),
      String(asset.role || "unknown"),
      String(asset.storageKey),
      String(asset.mimeType || ""),
      Number(asset.sizeBytes || 0),
      String(asset.sha256 || ""),
      String(asset.state || "staging"),
      String(asset.fileState || "absent"),
      Number(asset.revision || 1),
      String(asset.metadataJson || "{}"),
      now,
      Number(asset.updatedAt || now),
      asset.expiresAt == null ? null : Number(asset.expiresAt),
      asset.deletedAt == null ? null : Number(asset.deletedAt)
    );
  return getAsset(db, asset.assetId);
}

export function getAsset(db, assetId) {
  return db.prepare("SELECT * FROM assets WHERE asset_id = ?").get(String(assetId)) || null;
}

export function updateAssetState(db, assetId, state, { expectedRevision, fileState, updatedAt } = {}) {
  if (expectedRevision != null) {
    const info = db.prepare(`UPDATE assets SET state = ?, file_state = COALESCE(?, file_state),
      revision = revision + 1, updated_at = ? WHERE asset_id = ? AND revision = ?`)
      .run(String(state), fileState == null ? null : String(fileState), Number(updatedAt || Date.now()),
        String(assetId), Number(expectedRevision));
    if (Number(info.changes) !== 1) throw new Error("SERVER_TX_REVISION_CONFLICT");
    return getAsset(db, assetId);
  }
  db.prepare(`UPDATE assets SET state = ?, file_state = COALESCE(?, file_state),
    revision = revision + 1, updated_at = ? WHERE asset_id = ?`)
    .run(String(state), fileState == null ? null : String(fileState), Number(updatedAt || Date.now()), String(assetId));
  return getAsset(db, assetId);
}

// ---------- operations ----------

export function insertOperation(db, operation) {
  const now = Number(operation.createdAt || Date.now());
  // idempotencyKey 缺省转空串表示「本次操作未提供幂等键」（正当业务语义，非伪造键）。
  // 唯一性由 schema 的部分唯一索引保证：WHERE idempotency_key <> '' 排除空串，
  // 因此同一 owner+type 可创建多条无键操作；有键时同一 owner+type+key 仍被拒绝。
  db.prepare(`INSERT INTO operations
    (operation_id, owner_id, operation_type, status, idempotency_key, request_hash,
     asset_ids_json, result_json, error_code, error_detail, attempt, lease_owner,
     lease_until, created_at, updated_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      String(operation.operationId),
      normalizeOwner(operation.ownerId),
      String(operation.operationType),
      String(operation.status || "received"),
      String(operation.idempotencyKey || ""),
      String(operation.requestHash || ""),
      String(operation.assetIdsJson || "[]"),
      String(operation.resultJson || ""),
      String(operation.errorCode || ""),
      String(operation.errorDetail || ""),
      Number(operation.attempt || 0),
      String(operation.leaseOwner || ""),
      Number(operation.leaseUntil || 0),
      now,
      Number(operation.updatedAt || now),
      operation.completedAt == null ? null : Number(operation.completedAt)
    );
  return getOperation(db, operation.operationId);
}

export function getOperation(db, operationId) {
  return db.prepare("SELECT * FROM operations WHERE operation_id = ?").get(String(operationId)) || null;
}

export function appendOperationEvent(db, event) {
  const maxRow = db.prepare("SELECT MAX(seq) AS seq FROM operation_events WHERE operation_id = ?")
    .get(String(event.operationId));
  const seq = Number(event.seq || ((maxRow?.seq || 0) + 1));
  db.prepare(`INSERT INTO operation_events
    (operation_id, seq, from_status, to_status, event, detail_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(String(event.operationId), seq, String(event.fromStatus || ""), String(event.toStatus),
      String(event.event), String(event.detailJson || "{}"), Number(event.createdAt || Date.now()));
  return seq;
}

export function listOperationEvents(db, operationId) {
  return db.prepare("SELECT * FROM operation_events WHERE operation_id = ? ORDER BY seq")
    .all(String(operationId));
}

// ---------- asset_references ----------

export function insertReference(db, ref) {
  db.prepare(`INSERT INTO asset_references
    (reference_id, asset_id, owner_id, reference_type, group_id, screen_id,
     business_revision, operation_id, state, created_at, released_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      String(ref.referenceId),
      String(ref.assetId),
      normalizeOwner(ref.ownerId),
      String(ref.referenceType),
      String(ref.groupId || ""),
      String(ref.screenId || ""),
      Number(ref.businessRevision || 0),
      String(ref.operationId || ""),
      String(ref.state || "active"),
      Number(ref.createdAt || Date.now()),
      ref.releasedAt == null ? null : Number(ref.releasedAt)
    );
  return listAssetReferences(db, ref.assetId);
}

export function listAssetReferences(db, assetId) {
  return db.prepare("SELECT * FROM asset_references WHERE asset_id = ? ORDER BY created_at, reference_id")
    .all(String(assetId));
}

export function releaseReference(db, referenceId, releasedAt) {
  const info = db.prepare(`UPDATE asset_references SET state = 'released', released_at = ?
    WHERE reference_id = ? AND state = 'active'`)
    .run(Number(releasedAt || Date.now()), String(referenceId));
  return Number(info.changes) === 1;
}

// ---------- cleanup_jobs ----------

export function insertCleanupJob(db, job) {
  const now = Number(job.createdAt || Date.now());
  db.prepare(`INSERT INTO cleanup_jobs
    (job_id, asset_id, operation_id, storage_key, status, attempt_count, next_retry_at,
     lease_owner, lease_until, last_error_code, last_error_detail, quarantine_key,
     created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      String(job.jobId),
      String(job.assetId),
      String(job.operationId || ""),
      String(job.storageKey),
      String(job.status || "pending"),
      Number(job.attemptCount || 0),
      Number(job.nextRetryAt || 0),
      String(job.leaseOwner || ""),
      Number(job.leaseUntil || 0),
      String(job.lastErrorCode || ""),
      String(job.lastErrorDetail || ""),
      String(job.quarantineKey || ""),
      now,
      Number(job.updatedAt || now)
    );
  return getCleanupJob(db, job.jobId);
}

export function getCleanupJob(db, jobId) {
  return db.prepare("SELECT * FROM cleanup_jobs WHERE job_id = ?").get(String(jobId)) || null;
}

// 原子领取：只有 pending/retry_wait 且 lease 过期才能领取，更新行数必须为 1。
export function claimCleanupJob(db, { jobId, leaseOwner, leaseUntil, now }) {
  const info = db.prepare(`UPDATE cleanup_jobs SET status = 'running', lease_owner = ?,
    lease_until = ?, attempt_count = attempt_count + 1, updated_at = ?
    WHERE job_id = ? AND status IN ('pending','retry_wait') AND lease_until <= ?`)
    .run(String(leaseOwner), Number(leaseUntil), Number(now || Date.now()), String(jobId), Number(now || Date.now()));
  return Number(info.changes) === 1;
}
