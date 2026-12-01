/* global File, FormData */
import { postForm, postJson } from "../../api/client.js";
import { fetchImageBlob } from "../../api/assets.js";
import { readJsonStorage, writeJsonStorage } from "../../lib/storage/json-storage.js";
import { imageFilesFromList } from "../../shared/image-input.js";
import { normalizeScreenReference, compileScreenReferencePrompt, stripScreenReferenceGuidance } from "./detail-screen-reference.mjs";
const STORAGE_PREFIX = import.meta.env?.VITE_JINGYIN_STORAGE_PREFIX || "jingyin-internal";
const DETAIL_DRAFT_ASSETS_KEY = STORAGE_PREFIX + "-detail-draft-assets-v1";
export const MAX_DETAIL_FILES = 6;

function sanitizeDraftAssetRef(asset) {
  if (!asset || typeof asset !== "object" || !String(asset.assetId || "")) return null;
  return {
    assetId: String(asset.assetId),
    role: String(asset.role || ""),
    scope: String(asset.scope || "draft"),
    groupId: asset.groupId ? String(asset.groupId) : null,
    screenId: asset.screenId ?? null,
    mimeType: String(asset.mimeType || ""),
    size: Math.max(0, Number(asset.size) || 0),
    createdAt: Number(asset.createdAt) || 0,
    name: String(asset.name || "detail-asset")
  };
}

function loadDraftAssets() {
  const stored = readJsonStorage(DETAIL_DRAFT_ASSETS_KEY, {});
  const clean = (items) => (Array.isArray(items) ? items : []).map(sanitizeDraftAssetRef).filter(Boolean);
  return { product: clean(stored?.product), reference: clean(stored?.reference) };
}

function persistDraftAssets(state, update) {
  const next = typeof update === "function" ? update(state.draftAssets) : update;
  state.draftAssets = next;
  if (!writeJsonStorage(DETAIL_DRAFT_ASSETS_KEY, next)) {
    state.error = "当前素材引用未能写入本地存储，请检查浏览器存储空间";
  }
}

function uploadAssets(files, options = {}) {
  const form = new FormData();
  form.set("role", String(options.role || ""));
  form.set("scope", String(options.scope || "draft"));
  if (options.groupId) form.set("groupId", String(options.groupId));
  if (options.screenId !== undefined && options.screenId !== null) form.set("screenId", String(options.screenId));
  (files || []).forEach((file) => form.append("file", file, file.name || "detail-asset"));
  return postForm("/api/detail-assets", form, "详情素材上传失败");
}

function releaseAssets(assetIds, options = {}) {
  return postJson("/api/detail-assets/release", {
    assetIds: Array.isArray(assetIds) ? assetIds : [],
    scope: options.scope,
    ...(options.groupId ? { groupId: String(options.groupId) } : {}),
    ...(options.screenId !== undefined && options.screenId !== null ? { screenId: options.screenId } : {})
  }, "详情素材引用释放失败");
}

export async function restoreDetailAssetFile(asset) {
  if (!asset?.assetId) throw new Error("详情素材 ID 缺失");
  const identityQuery = asset.role === "screen-reference"
    ? "?groupId=" + encodeURIComponent(String(asset.groupId || ""))
      + "&screenId=" + encodeURIComponent(String(asset.screenId ?? ""))
    : "";
  const blob = await fetchImageBlob("/api/detail-assets/" + encodeURIComponent(String(asset.assetId)) + identityQuery, "详情素材读取失败");
  return new File([blob], asset.name || ("detail-asset-" + asset.assetId), {
    type: asset.mimeType || blob.type || "image/png",
    lastModified: Number(asset.createdAt) || Date.now()
  });
}

export function createDetailAssetState(refContainer, groups = []) {
  if (refContainer.detailAssetState) return refContainer.detailAssetState;
  const draftAssets = loadDraftAssets();
  const hasPersistedAssets = [...draftAssets.product, ...draftAssets.reference].length > 0
    || groups.some((group) => (group.assetRefs?.product || []).length + (group.assetRefs?.reference || []).length > 0
      || [...(group.prompts || []), ...(group.parkedPrompts || [])].some((prompt) => (prompt.screenReference?.assetRefs || []).length > 0));
  const state = {
    draftAssets,
    error: "",
    restored: !hasPersistedAssets,
    productFiles: [],
    referenceFiles: [],
    groupsRef: null,
    setProductFiles: null,
    setReferenceFiles: null,
    setGroups: null,
    addEvent: null
  };
  refContainer.detailAssetState = state;
  return state;
}

export function createDetailAssetActions(refContainer, state, options) {
  if (refContainer.detailAssetActions) return refContainer.detailAssetActions;
  state.setProductFiles = options.setProductFiles;
  state.setReferenceFiles = options.setReferenceFiles;
  state.setGroups = options.setGroups;
  state.groupsRef = options.groupsRef;
  state.addEvent = options.addEvent;

  const actions = {
    async addDetailFiles(role, fileList) {
      if (!state.restored) {
        state.addEvent("一键详情", "素材正在恢复，请稍后再上传");
        return;
      }
      const picked = imageFilesFromList(fileList);
      if (picked.length === 0) return;
      const currentFiles = role === "product" ? state.productFiles : state.referenceFiles;
      const remaining = MAX_DETAIL_FILES - currentFiles.length;
      if (remaining <= 0) {
        state.addEvent("一键详情", (role === "product" ? "产品图" : "参考图") + "最多 " + MAX_DETAIL_FILES + " 张");
        return;
      }
      const accepted = picked.slice(0, remaining);
      try {
        const payload = await uploadAssets(accepted, {
          role: role === "product" ? "product" : "global-reference",
          scope: "draft"
        });
        if (!Array.isArray(payload.assets) || payload.assets.length !== accepted.length) {
          throw new Error("服务端返回的素材资产数量不匹配");
        }
        const nextFiles = [...currentFiles, ...accepted];
        if (role === "product") {
          state.productFiles = nextFiles;
          state.setProductFiles(nextFiles);
        } else {
          state.referenceFiles = nextFiles;
          state.setReferenceFiles(nextFiles);
        }
        persistDraftAssets(state, (current) => ({
          ...current,
          [role]: [...(current[role] || []), ...payload.assets.map(sanitizeDraftAssetRef).filter(Boolean)]
        }));
        state.addEvent("一键详情", "已添加并持久化 " + accepted.length + " 张" + (role === "product" ? "产品图" : "参考图"));
      } catch (error) {
        state.addEvent("一键详情上传失败", error instanceof Error ? error.message : String(error));
      }
    },

    removeDetailFile(role, index) {
      const asset = (state.draftAssets[role] || [])[index];
      const nextProductFiles = role === "product" ? state.productFiles.filter((_, itemIndex) => itemIndex !== index) : state.productFiles;
      const nextReferenceFiles = role === "reference" ? state.referenceFiles.filter((_, itemIndex) => itemIndex !== index) : state.referenceFiles;
      state.productFiles = nextProductFiles;
      state.referenceFiles = nextReferenceFiles;
      state.setProductFiles(nextProductFiles);
      state.setReferenceFiles(nextReferenceFiles);
      state.error = [...nextProductFiles, ...nextReferenceFiles].some((file) => file?.detailAssetMissing)
        ? "部分素材缺失，请重新上传" : "";
      persistDraftAssets(state, (current) => ({
        ...current,
        [role]: (current[role] || []).filter((_, itemIndex) => itemIndex !== index)
      }));
      if (asset?.assetId) {
        void releaseAssets([asset.assetId], { scope: "draft" }).catch((error) => {
          state.addEvent("素材引用释放失败", error instanceof Error ? error.message : String(error));
        });
      }
    },

    clearDetailFiles(role) {
      const assets = state.draftAssets[role] || [];
      const nextProductFiles = role === "product" ? [] : state.productFiles;
      const nextReferenceFiles = role === "reference" ? [] : state.referenceFiles;
      state.productFiles = nextProductFiles;
      state.referenceFiles = nextReferenceFiles;
      state.setProductFiles(nextProductFiles);
      state.setReferenceFiles(nextReferenceFiles);
      state.error = [...nextProductFiles, ...nextReferenceFiles].some((file) => file?.detailAssetMissing)
        ? "部分素材缺失，请重新上传" : "";
      persistDraftAssets(state, (current) => ({ ...current, [role]: [] }));
      if (assets.length) {
        void releaseAssets(assets.map((asset) => asset.assetId), { scope: "draft" }).catch((error) => {
          state.addEvent("素材引用释放失败", error instanceof Error ? error.message : String(error));
        });
      }
    },

    async restore(isCancelled = () => false) {
      const restoreList = async (assets) => {
        const results = await Promise.all((assets || []).map(async (asset) => {
          try {
            return { file: await restoreDetailAssetFile(asset), error: "" };
          } catch (error) {
            return {
              file: Object.assign(
                new File([], asset?.name || "missing-detail-asset", { type: asset?.mimeType || "image/png" }),
                { detailAssetMissing: true }
              ),
              error: error instanceof Error ? error.message : String(error)
            };
          }
        }));
        return { files: results.map((item) => item.file), error: results.find((item) => item.error)?.error || "" };
      };

      try {
        const [draftProduct, draftReference] = await Promise.all([
          restoreList(state.draftAssets.product),
          restoreList(state.draftAssets.reference)
        ]);
        const initialGroups = state.groupsRef.current.filter((group) => group?.assetRefs
          || [...(group.prompts || []), ...(group.parkedPrompts || [])].some((prompt) => prompt?.screenReference?.assetRefs?.length));
        const restoredGroups = await Promise.all(initialGroups.map(async (group) => {
          const refs = group.assetRefs || {};
          const [product, reference] = await Promise.all([restoreList(refs.product), restoreList(refs.reference)]);
          const restoreScreenList = async (list) => Promise.all((list || []).map(async (prompt) => {
            const screenReference = normalizeScreenReference(prompt.screenReference);
            const restored = await restoreList(screenReference.assetRefs);
            const nextReference = { ...screenReference, ...(restored.files[0] ? { file: restored.files[0] } : {}) };
            const baseText = typeof nextReference.baseText === "string" ? nextReference.baseText : stripScreenReferenceGuidance(prompt.text);
            const screenReferenceError = screenReference.assetRefs.length > 1
              ? "当前屏保存了多张单屏参考图，第一版只支持一张；请删除后重新上传"
              : restored.error;
            return {
              ...prompt,
              text: screenReference.assetRefs.length ? compileScreenReferencePrompt(baseText, nextReference) : prompt.text,
              screenReference: nextReference,
              screenReferenceRestoreError: screenReferenceError
            };
          }));
          const prompts = await restoreScreenList(group.prompts);
          const parkedPrompts = await restoreScreenList(group.parkedPrompts);
          return {
            id: group.id, productFiles: product.files, referenceFiles: reference.files, prompts, parkedPrompts,
            assetRestoreError: product.error || reference.error || ""
          };
        }));
        if (isCancelled()) return;
        state.productFiles = draftProduct.files;
        state.referenceFiles = draftReference.files;
        state.setProductFiles(draftProduct.files);
        state.setReferenceFiles(draftReference.files);
        state.error = draftProduct.error || draftReference.error;
        state.setGroups((current) => {
          const byId = new Map(restoredGroups.map((item) => [item.id, item]));
          return current.map((group) => {
            const restored = byId.get(group.id);
            return restored ? {
              ...group,
              productFiles: restored.productFiles,
              referenceFiles: restored.referenceFiles,
              prompts: restored.prompts,
              parkedPrompts: restored.parkedPrompts,
              assetRestoreError: restored.assetRestoreError
            } : group;
          });
        });
        const missingCount = [draftProduct.error, draftReference.error, ...restoredGroups.map((item) => item.assetRestoreError)].filter(Boolean).length;
        state.restored = true;
        if (missingCount) state.addEvent("一键详情", "部分历史素材无法从服务端恢复，相关生成已保护性阻止；请重新上传素材");
      } catch (error) {
        if (isCancelled()) return;
        state.error = error instanceof Error ? error.message : String(error);
        state.restored = true;
        state.addEvent("一键详情", "素材恢复失败，请检查服务端素材存储");
      }
    }
  };
  refContainer.detailAssetActions = actions;
  return actions;
}

export function canCreateDetailPromptPlan(state, addEvent) {
  if (!state.restored) {
    addEvent("一键详情", "素材正在恢复，请稍后再生成分段提示词");
    return false;
  }
  if (state.error) {
    addEvent("一键详情", "当前产品图或参考图未能恢复，请清除缺失素材并重新上传");
    return false;
  }
  return true;
}

export function createDetailGroupAssetSnapshot(group, productFiles, referenceFiles) {
  return {
    ...group,
    productFiles: [...productFiles],
    referenceFiles: [...referenceFiles],
    assetRefs: group?.assetRefs || { product: [], reference: [] }
  };
}

export async function releaseEvictedDetailGroupAssets(previousGroups, nextGroups, addEvent) {
  const retainedIds = new Set(nextGroups.map((group) => group.id));
  await Promise.all(previousGroups.filter((group) => !retainedIds.has(group.id)).map((group) => releaseDetailGroupAssets(group, addEvent)));
}

export async function releaseDetailGroupAssets(group, addEvent) {
  if (!group) return;
  const ids = [
    ...(group?.assetRefs?.product || []),
    ...(group?.assetRefs?.reference || [])
  ].map((asset) => asset.assetId).filter(Boolean);
  const tasks = [];
  if (ids.length) tasks.push(releaseAssets(ids, { scope: "group", groupId: group.id }).catch((error) => {
    addEvent("素材清理失败", error instanceof Error ? error.message : String(error));
  }));
  for (const prompt of [...(group?.prompts || []), ...(group?.parkedPrompts || [])]) {
    const assetIds = (prompt?.screenReference?.assetRefs || []).map((asset) => asset.assetId).filter(Boolean);
    if (!assetIds.length) continue;
    tasks.push(releaseAssets(assetIds, { scope: "screen", groupId: group.id, screenId: prompt.screen }).catch((error) => {
      addEvent("单屏参考图清理失败", error instanceof Error ? error.message : String(error));
    }));
  }
  await Promise.all(tasks);
}

export async function releaseDetailScreenReference(groupId, prompt, addEvent) {
  const assetIds = (prompt?.screenReference?.assetRefs || []).map((asset) => asset.assetId).filter(Boolean);
  if (!assetIds.length) return;
  try {
    await releaseAssets(assetIds, { scope: "screen", groupId, screenId: prompt.screen });
  } catch (error) {
    addEvent("单屏参考图清理失败", error instanceof Error ? error.message : String(error));
  }
}

export function canGenerateDetailPrompt(group, state, prompt, addEvent, updateDetailPrompt) {
  if (!state.restored) {
    addEvent("一键详情", "素材正在恢复，请稍后再生成");
    return false;
  }
  if (group?.assetRestoreError || prompt?.screenReferenceRestoreError || (group?.kind === "manual" && state.error)) {
    const message = "详情素材无法恢复，请重新上传缺失素材后再生成";
    updateDetailPrompt(group.id, prompt.screen, { status: "failed", error: message, generationMs: null });
    addEvent("一键详情", message);
    return false;
  }
  return true;
}

/** Automatic-detail only: screen-reference integrity failures reject this screen task. */
export function canGenerateDetailPromptWithScreenReference(group, state, prompt, addEvent, updateDetailPrompt) {
  if (group?.kind === "manual") return canGenerateDetailPrompt(group, state, prompt, addEvent, updateDetailPrompt);
  if (!state.restored) {
    addEvent("一键详情", "素材正在恢复，请稍后再生成");
    return false;
  }
  const assets = prompt?.screenReference?.assetRefs || [];
  const referenceError = prompt?.screenReferenceRestoreError
    ? "详情素材无法恢复，请重新上传缺失素材后再生成"
    : assets.length > 1
      ? "当前屏保存了多张单屏参考图，当前版本只支持一张；请删除后重新上传"
      : assets.length && !prompt?.screenReference?.file
        ? "当前屏参考图未能恢复，请重新上传后再生成；系统已阻止发送缺少参考附件的请求"
        : "";
  if (referenceError) {
    updateDetailPrompt(group.id, prompt.screen, { status: "failed", error: referenceError, generationMs: null });
    addEvent("一键详情", referenceError);
    throw new Error(referenceError);
  }
  if (group?.assetRestoreError) {
    const message = "详情素材无法恢复，请重新上传缺失素材后再生成";
    updateDetailPrompt(group.id, prompt.screen, { status: "failed", error: message, generationMs: null });
    addEvent("一键详情", message);
    return false;
  }
  return true;
}

export function canGenerateDetailGroup(group, state, addEvent) {
  if (!state.restored) {
    addEvent("一键详情", "素材正在恢复，请稍后再批量生成");
    return false;
  }
  if (group?.assetRestoreError || (group?.kind === "manual" && state.error)) {
    addEvent("一键详情", "详情素材无法恢复，请重新上传缺失素材后再批量生成");
    return false;
  }
  return true;
}


/** Durable-before-visible replacement transaction for one screen reference. */
export async function replaceDetailScreenReferenceTransaction({
  upload, createSnapshot, persistSnapshot, commitSnapshot, releaseOld, releaseNew
}) {
  let asset;
  try { asset = await upload(); }
  catch (error) { return { ok: false, stage: "upload", error }; }
  if (!asset?.assetId) return { ok: false, stage: "upload", error: new Error("单屏参考图资产 ID 缺失") };
  let nextSnapshot;
  try { nextSnapshot = createSnapshot(asset); }
  catch (error) {
    let cleanupError = null;
    try { await releaseNew(asset); } catch (cleanup) { cleanupError = cleanup; }
    return { ok: false, stage: "snapshot", error, cleanupError };
  }
  let persisted;
  try { persisted = await persistSnapshot(nextSnapshot); }
  catch (error) { persisted = { ok: false, error }; }
  if (!(persisted === true || persisted?.ok === true)) {
    let cleanupError = null;
    try { await releaseNew(asset); } catch (cleanup) { cleanupError = cleanup; }
    return { ok: false, stage: "persist", error: persisted?.error || new Error("详情分组本地持久化失败"), cleanupError };
  }
  // Once local storage points at the new asset, never release it as rollback.
  commitSnapshot(nextSnapshot);
  let releaseError = null;
  try { await releaseOld(); } catch (error) { releaseError = error; }
  return { ok: true, asset, nextSnapshot, releaseError };
}

/** Persist a screen-reference removal before publishing it or releasing old bytes. */
export async function removeDetailScreenReferenceTransaction({
  nextSnapshot, persistSnapshot, commitSnapshot, releaseOld
}) {
  let persisted;
  try { persisted = await persistSnapshot(nextSnapshot); }
  catch (error) { persisted = { ok: false, error }; }
  if (!(persisted === true || persisted?.ok === true)) {
    return { ok: false, stage: "persist", error: persisted?.error || new Error("详情分组本地持久化失败") };
  }
  commitSnapshot(nextSnapshot);
  let releaseError = null;
  try { await releaseOld(); } catch (error) { releaseError = error; }
  return { ok: true, nextSnapshot, releaseError };
}


/** Summarize independent per-screen outcomes without treating resolved [] as success. */
export function summarizeDetailBatchSettled(settled = []) {
  const failed = settled.filter((item) => item?.status === "rejected").length;
  const succeeded = settled.length - failed;
  return {
    failed,
    succeeded,
    groupStatus: failed === 0 ? "success" : failed === settled.length ? "failed" : "partial"
  };
}
