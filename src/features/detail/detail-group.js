import { canvasToBlob } from "../../shared/canvas-blob.js";
import { DETAIL_GROUPS_KEY, DETAIL_PRESETS_KEY, detailDefaults, referenceDefaults } from "../../shared/app-defaults.js";
import { readJsonStorage } from "../../lib/storage/json-storage.js";
import { sanitizeStoredImage } from "../storage/storage-store.js";
import { sanitizeScreenReferenceForStorage } from "./detail-screen-reference.mjs";

// 详情页分组 / 拼图域工厂 —— 全部函数体从 src/main.jsx 逐字抽出，未改一行逻辑。
// 形态同 RF-066~070：普通工厂（不 import React、无 useState/useCallback/useMemo）。
// deps 解构保持同名 ⇒ main.jsx 调用点零改动；函数体内部互相调用直接引用闭包局部函数 ⇒ 不改签名。
// bitmapFromBlob / orderedPromptsForGroup 只在工厂内部被调用，故不进返回值。

// V217 S1-c：分组顶层持久化白名单。未知键（含 V2 中间态 planning / planningContext /
// 规划 Skill marker）一律在写 DETAIL_GROUPS_KEY 前剥离，防扩散到预设 / 分组 / 发布种子。
// 下列均为既有键：id/label/name/createdAt/status 为分组身份，params/prompts 为业务主体，
// stylePack 供详情头部展示，productFiles/referenceFiles 写盘清空，results 为旧数据兼容槽位。
const DETAIL_GROUP_STORAGE_KEYS = [
  "id", "label", "name", "createdAt", "status", "params", "prompts",
  "stylePack", "productFiles", "referenceFiles", "assetRefs", "results",
  // V2-COUNT-MODE：规划冲突提示需跨刷新保留。
  "planningConflict",
  // P1 数量联动：组类型（manual/ai，明确标记不用 prompt.source 推断）+ 数量缩减时的可恢复暂存区。
  "kind", "parkedPrompts"
];

// V218 P1：prompt 层持久化白名单。键集实测自 server/detail-middleware.js 的 prompt 构造体
// 与前端运行期补丁（updateDetailPrompt 的 status/error/generationMs/results/text）两处，
// 共 19 个既有键，全部保留；未知键（含 V2 规划中间态 / 规划 Skill marker）写盘前一律剥离。
const DETAIL_PROMPT_STORAGE_KEYS = [
  "screen", "title", "summary", "intervention", "referenceStrategy",
  "productFileIndexes", "referenceFileIndexes", "imageSlots",
  "moduleKey", "moduleName", "qualityChecklist", "aiScreen", "analysisMode",
  "text", "enabled", "status", "error", "generationMs", "results",
  // V2-COUNT-MODE：空屏标记需持久化，刷新后前端仍能跳过。
  "shouldGenerate", "isEmptyScreen",
  // 手动分屏：source 字段值为 manual 时标记用户自主新增（不来自 AI 策划）；screen 是稳定唯一 ID（组内不复用）。
  "source", "screenReference"
];

export function createDetailGroup(deps) {
  const {
    blobFromImageItem,
    detailForwardSort,
    setDetailInfoSelection,
    detailDragScreen,
    setDetailDragScreen,
    setDetailGroups,
    setStitchPreview,
    setStitchZoom,
    setStitchPan,
    stitchPan,
    setStitchContextMenu,
    stitchDragRef,
    detailSettings,
    setDetailSettings,
    setDetailPresets,
    setIsDetailPresetOpen,
    addEvent,
    makeResultId,
    normalizeDetailSettings
  } = deps;

  async function bitmapFromBlob(blob) {
    if (window.createImageBitmap) {
      return window.createImageBitmap(blob);
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("长图素材读取失败"));
      };
      img.src = url;
    });
  }

  async function stitchDetailGroupBlob(group) {
    const items = detailResultItemsForGroup(group);
    if (items.length === 0) throw new Error("暂无可拼接的分屏图片");
    const bitmaps = [];
    try {
      for (const { result } of items) {
        const blob = await blobFromImageItem(result);
        bitmaps.push(await bitmapFromBlob(blob));
      }
      const maxSourceWidth = Math.max(...bitmaps.map((bitmap) => bitmap.width || bitmap.naturalWidth || 1));
      const sourceHeights = bitmaps.map((bitmap) => bitmap.height || bitmap.naturalHeight || 1);
      let targetWidth = Math.min(1600, maxSourceWidth);
      let targetHeights = bitmaps.map((bitmap, index) => {
        const width = bitmap.width || bitmap.naturalWidth || targetWidth;
        return Math.max(1, Math.round(sourceHeights[index] * (targetWidth / width)));
      });
      let totalHeight = targetHeights.reduce((sum, height) => sum + height, 0);
      if (totalHeight > 30000) {
        targetWidth = Math.max(720, Math.round(targetWidth * (30000 / totalHeight)));
        targetHeights = bitmaps.map((bitmap, index) => {
          const width = bitmap.width || bitmap.naturalWidth || targetWidth;
          return Math.max(1, Math.round(sourceHeights[index] * (targetWidth / width)));
        });
        totalHeight = targetHeights.reduce((sum, height) => sum + height, 0);
      }
      const canvas = document.createElement("canvas");
      canvas.width = targetWidth;
      canvas.height = totalHeight;
      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) throw new Error("长图画布创建失败");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      let y = 0;
      bitmaps.forEach((bitmap, index) => {
        ctx.drawImage(bitmap, 0, y, targetWidth, targetHeights[index]);
        y += targetHeights[index];
      });
      return await canvasToBlob(canvas, "image/jpeg", 0.92);
    } finally {
      bitmaps.forEach((bitmap) => bitmap.close?.());
    }
  }

  function orderedPromptsForGroup(group) {
    if (!group?.prompts) return [];
    return detailForwardSort ? group.prompts : [...group.prompts].reverse();
  }

  function detailResultItemsForGroup(group) {
    return orderedPromptsForGroup(group).flatMap((prompt) => (
      (prompt.results || []).map((result) => ({ group, prompt, result }))
    ));
  }

  function selectDetailResult(group, prompt, result) {
    setDetailInfoSelection({ groupId: group.id, promptScreen: prompt.screen, resultId: result.id });
  }

  function beginDetailScreenDrag(event, groupId, screen) {
    setDetailDragScreen({ groupId, screen });
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", JSON.stringify({ groupId, screen }));
  }

  function endDetailScreenDrag() {
    setDetailDragScreen(null);
  }

  function dropDetailScreen(event, groupId, targetScreen) {
    event.preventDefault();
    const source = detailDragScreen || (() => {
      try {
        return JSON.parse(event.dataTransfer.getData("text/plain") || "null");
      } catch {
        return null;
      }
    })();
    if (!source || source.groupId !== groupId || source.screen === targetScreen) {
      setDetailDragScreen(null);
      return;
    }

    setDetailGroups((current) => current.map((group) => {
      if (group.id !== groupId) return group;
      const displayOrder = detailForwardSort ? [...group.prompts] : [...group.prompts].reverse();
      const fromIndex = displayOrder.findIndex((prompt) => prompt.screen === source.screen);
      const toIndex = displayOrder.findIndex((prompt) => prompt.screen === targetScreen);
      if (fromIndex < 0 || toIndex < 0) return group;
      const [moved] = displayOrder.splice(fromIndex, 1);
      displayOrder.splice(toIndex, 0, moved);
      return {
        ...group,
        prompts: detailForwardSort ? displayOrder : [...displayOrder].reverse()
      };
    }));
    setDetailDragScreen(null);
    addEvent("一键详情", "分屏顺序已更新");
  }

  function openStitchPreview(group) {
    const items = detailResultItemsForGroup(group);
    if (items.length === 0) {
      addEvent("拼图预览", "请先生成至少一张分屏图片");
      return;
    }
    setStitchPreview({ groupId: group.id });
    setStitchZoom(1);
    setStitchPan({ x: 0, y: 0 });
  }

  function closeStitchPreview() {
    setStitchPreview(null);
    setStitchContextMenu(null);
    setStitchZoom(1);
    setStitchPan({ x: 0, y: 0 });
    stitchDragRef.current = null;
  }

  function handleStitchWheel(event) {
    event.preventDefault();
    const direction = event.deltaY < 0 ? 1 : -1;
    setStitchZoom((current) => {
      const next = current + direction * 0.1;
      return Math.max(0.25, Math.min(4, Number(next.toFixed(2))));
    });
  }

  function beginStitchDrag(event) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    stitchDragRef.current = {
      active: true,
      startX: event.clientX,
      startY: event.clientY,
      startPan: stitchPan
    };
  }

  function moveStitchDrag(event) {
    const drag = stitchDragRef.current;
    if (!drag?.active) return;
    setStitchPan({
      x: drag.startPan.x + event.clientX - drag.startX,
      y: drag.startPan.y + event.clientY - drag.startY
    });
  }

  function endStitchDrag(event) {
    const drag = stitchDragRef.current;
    if (!drag?.active) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    stitchDragRef.current = null;
  }

  function updateDetailPrompt(groupId, screen, patch) {
    setDetailGroups((current) => current.map((group) => {
      if (group.id !== groupId) return group;
      // 异步回写按稳定 ID 定位：活动列表或暂存区都能命中（暂存屏不 retire、结果不丢）。
      const apply = (list) => (list || []).map((prompt) => (
        prompt.screen === screen ? { ...prompt, ...patch } : prompt
      ));
      return { ...group, prompts: apply(group.prompts), parkedPrompts: apply(group.parkedPrompts) };
    }));
  }

  function saveDetailPreset() {
    const name = detailSettings.productName.trim()
      || detailSettings.userInstruction.trim().slice(0, 18)
      || new Date().toLocaleString("zh-CN", { hour12: false });
    const preset = {
      id: makeResultId(),
      name,
      createdAt: Date.now(),
      settings: { ...detailSettings }
    };
    setDetailPresets((current) => [preset, ...current.filter((item) => item.name !== name)].slice(0, 30));
    addEvent("一键详情", `已保存预设「${name}」`);
  }

  function loadDetailPreset(preset) {
    setDetailSettings(normalizeDetailSettings(preset.settings));
    setIsDetailPresetOpen(false);
    addEvent("一键详情", `已加载预设「${preset.name}」`);
  }

  function deleteDetailPreset(id) {
    setDetailPresets((current) => current.filter((preset) => preset.id !== id));
    addEvent("一键详情", "已删除预设");
  }

  return {
    stitchDetailGroupBlob,
    detailResultItemsForGroup,
    selectDetailResult,
    beginDetailScreenDrag,
    endDetailScreenDrag,
    dropDetailScreen,
    openStitchPreview,
    closeStitchPreview,
    handleStitchWheel,
    beginStitchDrag,
    moveStitchDrag,
    endStitchDrag,
    updateDetailPrompt,
    saveDetailPreset,
    loadDetailPreset,
    deleteDetailPreset
  };
}


export function normalizeDetailSettings(settings = {}) {
  // V217 S1-c：以 detailDefaults 键集为白名单过滤未知顶层键（V2 中间态不得透传进预设）。
  const source = settings || {};
  const next = { ...detailDefaults };
  Object.keys(detailDefaults).forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(source, key)) next[key] = source[key];
  });
  next.analysisMode = "ai";
  if (next.copywriting === "light") next.copywriting = "blank";
  if (next.copywriting === "none") next.copywriting = "poster";
  next.count = clampDetailCount(next.count);
  next.modelUsage = clampDetailModelUsage(next.modelUsage);
  next.reverseScreens = clampReverseScreens(next.reverseScreens);
  next.detailSkillVersion = next.detailSkillVersion === "v2" ? "v2" : "v1";
  next.stylePackId = next.stylePackId === "off" || /^S[1-8]$/.test(next.stylePackId) ? next.stylePackId : "auto";
  return next;
}

export function loadDetailPresets() {
  const stored = readJsonStorage(DETAIL_PRESETS_KEY, []);
  if (!Array.isArray(stored)) return [];
  return stored
    .map((preset, index) => ({
      id: String(preset?.id || `detail_preset_${index}`),
      name: String(preset?.name || "未命名预设").trim() || "未命名预设",
      createdAt: Number(preset?.createdAt || Date.now()),
      settings: normalizeDetailSettings(preset?.settings)
    }))
    .slice(0, 30);
}

export function sanitizeDetailResultForStorage(result) {
  return {
    ...result,
    image: sanitizeStoredImage(result?.image)
  };
}

function sanitizeDetailAssetRef(asset) {
  if (!asset || typeof asset !== "object" || !String(asset.assetId || "")) return null;
  return {
    assetId: String(asset.assetId),
    role: String(asset.role || ""),
    scope: String(asset.scope || "group"),
    groupId: asset.groupId ? String(asset.groupId) : null,
    screenId: asset.screenId ?? null,
    mimeType: String(asset.mimeType || ""),
    size: Math.max(0, Number(asset.size) || 0),
    createdAt: Number(asset.createdAt) || 0,
    name: String(asset.name || "detail-asset")
  };
}

function sanitizeDetailAssetRefs(value) {
  if (!value || typeof value !== "object") return { product: [], reference: [] };
  const clean = (items) => (Array.isArray(items) ? items : [])
    .map(sanitizeDetailAssetRef)
    .filter(Boolean);
  return {
    product: clean(value.product),
    reference: clean(value.reference)
  };
}

export function sanitizeDetailGroupsForStorage(groups) {
  return (Array.isArray(groups) ? groups : []).map((group) => {
    const source = group || {};
    const next = {};
    DETAIL_GROUP_STORAGE_KEYS.forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(source, key)) next[key] = source[key];
    });
    if (Object.prototype.hasOwnProperty.call(source, "assetRefs")) next.assetRefs = sanitizeDetailAssetRefs(source.assetRefs);
    return {
      ...next,
      productFiles: [],
      referenceFiles: [],
      prompts: (source.prompts || []).map((prompt) => {
        const sourcePrompt = prompt || {};
        const nextPrompt = {};
        DETAIL_PROMPT_STORAGE_KEYS.forEach((key) => {
          if (Object.prototype.hasOwnProperty.call(sourcePrompt, key)) nextPrompt[key] = sourcePrompt[key];
        });
        return {
          ...nextPrompt,
          results: (sourcePrompt.results || []).map(sanitizeDetailResultForStorage),
          ...(sourcePrompt.screenReference ? { screenReference: sanitizeScreenReferenceForStorage(sourcePrompt.screenReference) } : {})
        };
      }),
      ...(Array.isArray(source.parkedPrompts) ? { parkedPrompts: source.parkedPrompts.map((prompt) => {
        const sourcePrompt = prompt || {};
        const nextPrompt = {};
        DETAIL_PROMPT_STORAGE_KEYS.forEach((key) => {
          if (Object.prototype.hasOwnProperty.call(sourcePrompt, key)) nextPrompt[key] = sourcePrompt[key];
        });
        return {
          ...nextPrompt,
          results: (sourcePrompt.results || []).map(sanitizeDetailResultForStorage),
          ...(sourcePrompt.screenReference ? { screenReference: sanitizeScreenReferenceForStorage(sourcePrompt.screenReference) } : {})
        };
      }) } : {})
    };
  }).slice(0, 20);
}

export function loadDetailGroups() {
  const stored = readJsonStorage(DETAIL_GROUPS_KEY, []);
  if (!Array.isArray(stored)) return [];
  return stored.map((group, groupIndex) => ({
    ...group,
    id: String(group?.id || `detail_group_${Date.now()}_${groupIndex}`),
    label: String(group?.label || "详情记录"),
    createdAt: Number(group?.createdAt || Date.now()),
    status: group?.status || "success",
    productFiles: [],
    referenceFiles: [],
    ...(group?.assetRefs ? { assetRefs: sanitizeDetailAssetRefs(group.assetRefs) } : {}),
    params: normalizeDetailSettings(group?.params || {}),
    prompts: (group?.prompts || []).map((prompt, promptIndex) => ({
      ...prompt,
      screen: Number(prompt?.screen || promptIndex + 1),
      ...(prompt?.screenReference ? { screenReference: sanitizeScreenReferenceForStorage(prompt.screenReference) } : {}),
      enabled: prompt?.enabled !== false,
      status: prompt?.status === "running" ? "idle" : (prompt?.status || "idle"),
      results: (prompt?.results || []).map((result, resultIndex) => ({
        ...result,
        id: String(result?.id || `stored_detail_${groupIndex}_${promptIndex}_${resultIndex}`),
        image: sanitizeStoredImage(result?.image),
        source: "detail-main"
      }))
    })),
    ...(Array.isArray(group?.parkedPrompts) ? { parkedPrompts: group.parkedPrompts.map((prompt, promptIndex) => ({
      ...prompt,
      ...(prompt?.screenReference ? { screenReference: sanitizeScreenReferenceForStorage(prompt.screenReference) } : {}),
      results: (prompt?.results || []).map((result, resultIndex) => ({
        ...result,
        id: String(result?.id || `stored_detail_${groupIndex}_parked_${promptIndex}_${resultIndex}`),
        image: sanitizeStoredImage(result?.image),
        source: "detail-main"
      }))
    })) } : {})
  })).filter((group) => group.prompts.length > 0).slice(0, 20);
}

export function hydrateDetailGroupsWithHistory(groups, historyResults) {
  if (!Array.isArray(groups) || groups.length === 0 || !Array.isArray(historyResults) || historyResults.length === 0) {
    return groups;
  }
  const historyById = new Map(historyResults.map((item) => [item.id, item]));
  return groups.map((group) => ({
    ...group,
    prompts: (group.prompts || []).map((prompt) => ({
      ...prompt,
      results: (prompt.results || []).map((result) => {
        const match = historyById.get(result.id);
        if (!match) return result;
        return {
          ...result,
          ...match,
          prompt: result.prompt || match.prompt || prompt.text,
          source: "detail-main"
        };
      })
    }))
  }));
}

export function clampDetailCount(value) {
  return Math.max(1, Math.min(12, Number.parseInt(value, 10) || detailDefaults.count));
}

export function clampDetailModelUsage(value) {
  return Math.max(1, Math.min(12, Number.parseInt(value, 10) || detailDefaults.modelUsage));
}

export function clampReverseScreens(value) {
  return Math.max(0, Math.min(4, Number.parseInt(value, 10) || 0));
}

export function clampReferenceStrength(value) {
  const parsed = Number.parseInt(value, 10);
  const rounded = Math.round((Number.isFinite(parsed) ? parsed : referenceDefaults.strength) / 10) * 10;
  return Math.max(30, Math.min(100, rounded));
}
