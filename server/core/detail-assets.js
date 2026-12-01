import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, unlink, stat } from "node:fs/promises";
import path from "node:path";
import { detailAssetDir, detailAssetIndexFile } from "./app-paths.js";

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
let indexLock = Promise.resolve();

function withIndexLock(task) {
  const previous = indexLock;
  let release;
  indexLock = new Promise((resolve) => { release = resolve; });
  return previous.then(task).finally(release);
}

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

async function readIndex() {
  try {
    const parsed = JSON.parse(await readFile(detailAssetIndexFile, "utf8"));
    if (!parsed || parsed.version !== 1 || !parsed.assets || typeof parsed.assets !== "object" || Array.isArray(parsed.assets)) {
      throw new Error("invalid_detail_asset_index");
    }
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") return { version: 1, assets: {} };
    throw error;
  }
}

async function writeIndex(index) {
  await mkdir(detailAssetDir, { recursive: true });
  const temporary = path.join(detailAssetDir, `.index-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(index, null, 2), { flag: "wx" });
    await rename(temporary, detailAssetIndexFile);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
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

  await mkdir(detailAssetDir, { recursive: true });
  await writeFile(target, buffer, { flag: "wx" });
  try {
    await withIndexLock(async () => {
      const index = await readIndex();
      index.assets[assetId] = record;
      await writeIndex(index);
    });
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
  return withIndexLock(async () => {
    const index = await readIndex();
    const records = ids.map((id) => {
      const record = index.assets[id];
      if (!record) throw new Error("detail_asset_not_found");
      return record;
    });
    for (const record of records) {
      if (record.role === "screen-reference") {
        if (scope !== "screen" || record.scope !== "screen"
          || String(record.groupId || "") !== String(options.groupId || "")
          || String(record.screenId ?? "") !== String(options.screenId ?? "")) {
          throw new Error("screen_reference_identity_mismatch");
        }
      } else if (scope === "screen" || record.scope === "screen") {
        throw new Error("screen_scope_requires_screen_reference_role");
      }
      await stat(assetFilePath(record.assetId, record.filename));
    }
    for (const record of records) {
      const reference = {
        scope,
        groupId: options.groupId ? String(options.groupId) : null,
        screenId: options.screenId ?? null
      };
      const exists = record.references.some((item) => (
        item.scope === reference.scope
        && item.groupId === reference.groupId
        && String(item.screenId ?? "") === String(reference.screenId ?? "")
      ));
      if (!exists) record.references.push(reference);
    }
    await writeIndex(index);
    return records.map(publicAsset);
  });
}

export async function releaseDetailAssets(assetIds, options = {}) {
  const ids = Array.isArray(assetIds) ? [...new Set(assetIds.map(validateAssetId))] : [];
  const scope = String(options.scope || "");
  if (!["draft", "group", "screen"].includes(scope)) throw new Error("invalid_detail_asset_scope");
  if (scope !== "draft" && !String(options.groupId || "").trim()) throw new Error("detail_asset_group_id_required");
  if (scope === "screen" && (options.screenId === undefined || options.screenId === null || String(options.screenId).trim() === "")) {
    throw new Error("detail_asset_screen_id_required");
  }
  const removed = [];
  const retained = [];
  await withIndexLock(async () => {
    const index = await readIndex();
    const records = ids.map((id) => {
      const record = index.assets[id];
      if (!record) throw new Error("detail_asset_not_found");
      if (record.role === "screen-reference") {
        if (scope !== "screen" || String(record.groupId || "") !== String(options.groupId || "")
          || String(record.screenId ?? "") !== String(options.screenId ?? "")) throw new Error("screen_reference_identity_mismatch");
      } else if (scope === "screen") throw new Error("screen_scope_requires_screen_reference_role");
      return record;
    });
    for (const record of records) {
      const id = record.assetId;
      record.references = record.references.filter((item) => !(
        item.scope === scope
        && item.groupId === (options.groupId ? String(options.groupId) : null)
        && String(item.screenId ?? "") === String(options.screenId ?? "")
      ));
      if (record.references.length === 0) {
        delete index.assets[id];
        removed.push(record);
      } else {
        retained.push(publicAsset(record));
      }
    }
    await writeIndex(index);
  });
  const cleanupErrors = [];
  for (const record of removed) {
    try {
      await unlink(assetFilePath(record.assetId, record.filename));
    } catch (error) {
      if (error?.code !== "ENOENT") cleanupErrors.push(error);
    }
  }
  if (cleanupErrors.length) throw new Error("detail_asset_file_cleanup_failed");
  return { deleted: removed.map((record) => record.assetId), retained };
}

export async function getDetailAssetRecord(assetId, options = {}) {
  const id = validateAssetId(assetId);
  const index = await readIndex();
  const record = index.assets[id];
  if (!record) throw new Error("detail_asset_not_found");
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

