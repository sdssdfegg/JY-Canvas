import { useState, useRef, useMemo, useEffect } from "react";
import {
  clampDetailCount,
  clampDetailModelUsage,
  clampReverseScreens,
  hydrateDetailGroupsWithHistory,
  loadDetailGroups,
  loadDetailPresets,
  normalizeDetailSettings,
  sanitizeDetailGroupsForStorage,
  createDetailGroup
} from "./detail-group.js";
import {
  detailScreenExists, pruneDeletedScreen, effectiveDetailPrompts, isManualDetailGroup
} from "./detail-screen-id.js";
import { useDetailCountSync } from "./detail-count-sync.js";
import { createManualDetailGroup } from "./detail-manual-group.js";
import { DETAIL_GROUPS_KEY, DETAIL_PRESETS_KEY, defaultState, detailDefaults } from "../../shared/app-defaults.js";
import { writeJsonStorage, writeJsonStorageDetailed } from "../../lib/storage/json-storage.js";
import { prepareImageFilesForChannel, buildDetailImageAttachments } from "../upload/reference-upload.js";
import { generateImages as apiGenerateImages } from "../../api/images.js";
import { saveImageRequest } from "../../api/save.js";
import { createDetailPrompts } from "../../api/prompts.js";
import { isAuthErrorMessage, normalizeApiKeyInput } from "../auth/api-key.js";
import { dataUrlFromBlob } from "../../shared/result-image.js";
import { formatMs } from "../../lib/format/index.js";
import {
  channelForModel,
  channelsForModel,
  modelCapabilities,
  routingFields
} from "../../shared/routing.js";
import { saveHistoryResults } from "../storage/storage-store.js";
import { createDetailAssetState, createDetailAssetActions, canCreateDetailPromptPlan, createDetailGroupAssetSnapshot, releaseEvictedDetailGroupAssets, canGenerateDetailPrompt, canGenerateDetailGroup, releaseDetailGroupAssets, releaseDetailScreenReference, replaceDetailScreenReferenceTransaction, removeDetailScreenReferenceTransaction, summarizeDetailBatchSettled, MAX_DETAIL_FILES } from "./detail-asset-persistence.mjs";
import { normalizeScreenReference, compileScreenReferencePrompt, stripScreenReferenceGuidance } from "./detail-screen-reference.mjs";
// V214 P0：可选详情内容板块（会话态，不持久化、不进 detailSettings / 预设 / 发布种子）。
import { moveItemByDrop } from "../../shared/list-order.js";
import { validateSectionItem, serializeSelectedSections } from "./detail-sections.js";

// 一键详情/主图面板私有状态 + 编排收口（V60 从 src/main.jsx 迁出）。
//
// ⚠️ 偏差（规则③，已核实为架构强制，非自行发挥）：
//   1. detailApi 共享对象：App 工具条（main.jsx 的 activeView === "detail-main" 两个子块：拼图预览按钮 / 状态徽标）
//      与 DetailView 两端共用同一 detailApi，避免状态复制（镜像 V57 promptApi / V58 videoApi / V59 referenceApi 模式）。
//   2. results 全局写回：generateDetailPrompt 仍走 setResults + saveHistoryResults 写全局 results，
//      因详情结果与历史/画廊共用 results（resultActions 的 removeDetailResultIds / hydrateDetailGroupsWithHistory
//      也在读写同一批 id），未改为视图自管局部结果状态。
//   3. createResultActions 留 App：其依赖 detailInfoSelection / setDetailInfoSelection / setDetailGroups，
//      而这些状态在本 hook 内 ⇒ 工厂调用与本 hook 互相引用，App 侧用 detailApi.* 回传打破环。
//   4. 六个选项常量（workflowOptions / copywritingOptions / richnessOptions / fontStyleOptions /
//      modelModeOptions / modelPoseOptions）为 main.jsx 模块级常量，搬移前实测每项仅 2 处引用
//      （定义 + 详情块内 1 处），详情独占，故随视图一并迁入本文件，不再经 props 下发。
//      COUNT_OPTIONS 为快捷生成 / 详情 / 参考三处共用，留在 App 作为 props 下发（同 V59 口径）。
//   5. rerunResult 留 App：它被快捷生成上下文菜单与画板共用，但需要 detailGroups 做结果反查
//      （findDetailPromptByResult）⇒ 留 App 并经 detailApi.findDetailPromptByResult / detailApi.generateDetailPrompt 调用。

// V218 P0：一键详情生图的前端兜底超时。实测服务端 IMAGE_REQUEST_TIMEOUT_MS = 900000ms
//（15min，server/core/runtime-config.js:16），前端取 +30s 缓冲 = 930000ms。
// 仅兜「服务端未回响应」的网络僵死，不替代服务端超时、不误杀正常长任务。
const DETAIL_IMAGE_TIMEOUT_MS = 930000;

// V218 P1：通用会话态空槽位契约（工程容器，不含任何专业规则）。
// planning 内部 schema / instruction 改写 / history 多轮与质检回流语义均不在此定义，留给外部顾问方案。
export const DETAIL_PLANNING_CONTEXT_VERSION = 1;
const DETAIL_PLANNING_CONTEXT_KEYS = ["version", "planning", "groupId", "screens", "instruction", "history"];

export function createEmptyPlanningContext(planning, groupId) {
  return {
    version: DETAIL_PLANNING_CONTEXT_VERSION,
    planning: planning ?? null,
    groupId: groupId || "",
    screens: [],
    instruction: "",
    history: []
  };
}

// 序列化边界：仅产出内存 JSON 快照；本契约永不写 detailSettings / group / 任何 localStorage 键 / seed。
export function serializePlanningContext(context) {
  const source = context || {};
  const next = {};
  DETAIL_PLANNING_CONTEXT_KEYS.forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(source, key)) next[key] = source[key];
  });
  return next;
}

const workflowOptions = [
  { value: "taobao-main", label: "淘宝 / 主图" },
  { value: "taobao-detail", label: "淘宝 / 详情页" },
  { value: "tmall-detail", label: "天猫 / 详情页" },
  { value: "jd-detail", label: "京东 / 详情页" },
  { value: "douyin-detail", label: "抖音 / 详情页" },
  { value: "redbook-detail", label: "小红书 / 种草图文" },
  { value: "pdd-detail", label: "拼多多 / 详情页" },
  { value: "amazon-main", label: "亚马逊 / 主图" },
  { value: "amazon-detail", label: "亚马逊 / 详情页" },
  { value: "shein-detail", label: "SHEIN / 详情页" },
  { value: "temu-detail", label: "Temu / 详情页" }
];
const copywritingOptions = [
  { value: "need", label: "需要文案" },
  { value: "blank", label: "文案留白" },
  { value: "poster", label: "无文案纯海报" }
];

const richnessOptions = [
  { value: "simple", label: "精简" },
  { value: "balanced", label: "均衡" },
  { value: "rich", label: "丰富" }
];

const fontStyleOptions = [
  { value: "soft", label: "柔和女性" },
  { value: "heiti", label: "常用黑体" },
  { value: "modern", label: "现代杂志" },
  { value: "bold", label: "醒目电商" },
  { value: "auto", label: "自动判断" }
];

const modelModeOptions = [
  { value: "no-model", label: "无模特" },
  { value: "use-model", label: "使用模特" }
];

const modelPoseOptions = [
  { value: "regular", label: "常规姿态" },
  { value: "special", label: "特殊姿态" }
];

export function useDetailState({
  settings,
  config,
  models,
  setResults,
  addEvent,
  setError,
  setIsSettingsOpen,
  updateSetting,
  setActiveView,
  selectedIds,
  downloadItem,
  blobFromImageItem,
  saveDirectory,
  refreshSaveDirectory,
  setSaveDirectory,
  setDirectoryDraft,
  setContextMenu,
  setReferenceContextMenu,
  clampCount,
  makeResultId,
  normalizeGenerationErrorMessage,
  DETAIL_ANALYSIS_MODEL,
  syncHistoryFromServer
}) {
  const [detailSettings, setDetailSettings] = useState(detailDefaults);
  const [detailPresets, setDetailPresets] = useState(loadDetailPresets);
  const [detailProductFiles, setDetailProductFiles] = useState([]);
  const [detailReferenceFiles, setDetailReferenceFiles] = useState([]);
  const [detailGroups, setDetailGroups] = useState(loadDetailGroups);
  const [detailStatus, setDetailStatus] = useState("idle");
  const [activeDetailGroupId, setActiveDetailGroupId] = useState("");
  const [detailInfoSelection, setDetailInfoSelection] = useState(null);
  const [detailColumns, setDetailColumns] = useState(5);
  const [detailForwardSort, setDetailForwardSort] = useState(true);
  const [detailDragScreen, setDetailDragScreen] = useState(null);
  const [stitchPreview, setStitchPreview] = useState(null);
  const [stitchZoom, setStitchZoom] = useState(1);
  const [stitchPan, setStitchPan] = useState({ x: 0, y: 0 });
  const [isDetailPresetOpen, setIsDetailPresetOpen] = useState(false);
  const [stitchContextMenu, setStitchContextMenu] = useState(null);
  const [selectedSections, setSelectedSections] = useState([]);
  const [isDetailSectionsOpen, setIsDetailSectionsOpen] = useState(false);
  // V217 S1-c：服务端 planning 只进独立会话态——不挂 group、不进 detailSettings、不写任何 localStorage 键。
  // screens / instruction / history 为后续阶段预留槽位，S1-c 不实现多轮上下文。
  const [detailPlanningContext, setDetailPlanningContext] = useState(null);
  const detailProductInputRef = useRef(null);
  const detailReferenceInputRef = useRef(null);
  const stitchDragRef = useRef(null);
  // 组级生成 in-flight 锁，挡住异步 setState 窗口内的重复提交。
  const detailGroupInFlightRef = useRef(false);
  const detailGroupsRef = useRef(detailGroups); // 异步回写前判定目标屏是否仍存在

  function commitDetailGroupsSnapshot(groups) {
    const result = writeJsonStorageDetailed(DETAIL_GROUPS_KEY, sanitizeDetailGroupsForStorage(groups));
    if (!result?.ok) {
      addEvent("单屏参考图保存失败", "详情分组未能写入浏览器本地存储；原参考图与当前设置保持不变，请检查浏览器存储空间后重试");
      return false;
    }
    detailGroupsRef.current = groups;
    setDetailGroups(groups);
    return true;
  }
  const detailAssetState = createDetailAssetState(detailProductInputRef, detailGroups);
  detailAssetState.productFiles = detailProductFiles;
  detailAssetState.referenceFiles = detailReferenceFiles;
  detailAssetState.addEvent = addEvent;
  const detailAssetActions = createDetailAssetActions(detailProductInputRef, detailAssetState, {
    setProductFiles: setDetailProductFiles,
    setReferenceFiles: setDetailReferenceFiles,
    setGroups: setDetailGroups,
    groupsRef: detailGroupsRef,
    addEvent
  });
  const { addDetailFiles, removeDetailFile, clearDetailFiles } = detailAssetActions;
  const { applyCountSync, syncFromGroup, toggleAndSync, guardBatchEmpty } = useDetailCountSync({ detailGroupsRef, setDetailGroups, setDetailSettings, clampDetailCount, activeDetailGroupId });

  const detailModel = models.find((item) => item.value === detailSettings.model) || models[0];
  const detailRatios = detailModel.ratios || ["1:1", "3:4", "16:9"];
  const detailSizes = modelCapabilities(detailSettings.model, config.routing || config).sizes;
  const detailRunningCount = detailGroups.reduce((count, group) => (
    count + group.prompts.reduce((screenCount, prompt) => screenCount + (prompt.status === "running" ? 1 : 0), 0)
  ), 0);
  const detailStatusText = detailStatus === "planning"
    ? "正在生成分段提示词"
    : detailRunningCount > 0
      ? `详情图生成中 ${detailRunningCount} 个任务`
      : detailStatus === "failed"
        ? "详情任务失败"
        : detailGroups.length > 0
          ? "提示词已生成"
          : "等待输入产品信息";
  const detailProductPreviews = useMemo(
    () => detailProductFiles.map((file) => ({ file, url: URL.createObjectURL(file) })),
    [detailProductFiles]
  );
  const detailReferencePreviews = useMemo(
    () => detailReferenceFiles.map((file) => ({ file, url: URL.createObjectURL(file) })),
    [detailReferenceFiles]
  );
  const activeDetailGroup = detailGroups.find((group) => group.id === activeDetailGroupId) || detailGroups[0] || null;
  const visibleDetailPrompts = useMemo(() => activeDetailGroup
    ? (detailForwardSort ? activeDetailGroup.prompts : [...activeDetailGroup.prompts].reverse())
    : [], [activeDetailGroup, detailForwardSort]);
  const activeDetailResults = useMemo(() => activeDetailGroup
    ? visibleDetailPrompts.flatMap((prompt) => (prompt.results || []).map((result) => ({ group: activeDetailGroup, prompt, result })))
    : [], [activeDetailGroup, visibleDetailPrompts]);
  const activeEffectiveCount = useMemo(() => activeDetailGroup ? effectiveDetailPrompts(activeDetailGroup).length : 0, [activeDetailGroup]); // 界面显示有效数/预计张数
  const detailInfoItem = detailInfoSelection
    ? activeDetailResults.find((item) => item.result.id === detailInfoSelection.resultId) || null
    : null;
  const stitchGroup = stitchPreview
    ? detailGroups.find((group) => group.id === stitchPreview.groupId) || null
    : null;
  const stitchContextGroup = stitchContextMenu
    ? detailGroups.find((group) => group.id === stitchContextMenu.groupId) || null
    : null;
  const stitchPrompts = stitchGroup
    ? (detailForwardSort ? stitchGroup.prompts : [...stitchGroup.prompts].reverse())
    : [];
  const stitchItems = stitchPrompts.flatMap((prompt) => (prompt.results || []).map((result) => ({ prompt, result })));

  useEffect(() => {
    writeJsonStorage(DETAIL_PRESETS_KEY, detailPresets);
  }, [detailPresets]);

  useEffect(() => {
    detailGroupsRef.current = detailGroups;
    writeJsonStorage(DETAIL_GROUPS_KEY, sanitizeDetailGroupsForStorage(detailGroups));
  }, [detailGroups]);

  // 恢复当前草稿与 AI 分组的持久化素材；资产生命周期逻辑集中在 detail-asset-persistence。
  useEffect(() => {
    let cancelled = false;
    void detailAssetActions.restore(() => cancelled);
    return () => { cancelled = true; };
  }, [detailAssetActions, addEvent]);

  // V218 P1：会话态按 groupId 关联，切到别的分组立刻清空，杜绝跨组串值。
  useEffect(() => {
    if (detailPlanningContext?.groupId && detailPlanningContext.groupId !== activeDetailGroupId) {
      setDetailPlanningContext(null);
    }
  }, [activeDetailGroupId, detailPlanningContext]);

  useEffect(() => {
    if (detailGroups.length === 0) {
      setActiveDetailGroupId("");
      setDetailInfoSelection(null);
      return;
    }
    if (!activeDetailGroupId || !detailGroups.some((group) => group.id === activeDetailGroupId)) {
      setActiveDetailGroupId(detailGroups[0].id);
    }
  }, [detailGroups, activeDetailGroupId]);

  useEffect(() => () => {
    detailProductPreviews.forEach((item) => URL.revokeObjectURL(item.url));
  }, [detailProductPreviews]);

  useEffect(() => () => {
    detailReferencePreviews.forEach((item) => URL.revokeObjectURL(item.url));
  }, [detailReferencePreviews]);

  function updateDetailSetting(key, value) {
    // P1 数量联动：生图数量单独走统一入口（手动组双向同步，AI 组只改设置）。
    if (key === "count") {
      const next = { ...detailSettings, count: clampDetailCount(value) };
      next.countTouched = true; // V2-COUNT-MODE：用户改数量即转 fixed（实际写入由统一入口完成）。
      applyCountSync(activeDetailGroupId, next.count, "setting");
      return;
    }
    setDetailSettings((current) => {
      const next = { ...current, [key]: value };
      if (key === "model") {
        const nextModel = models.find((item) => item.value === value) || models[0];
        if (!nextModel.ratios.includes(next.ratio)) next.ratio = nextModel.ratios[0];
        // 切换模型后按现有能力目录重新校验渠道：当前渠道不支持新模型时，
        // 沿用现有默认渠道规则（channelForModel = 该模型目录里的第一条合法渠道）。
        next.channelId = channelForModel(next.model, next.channelId, config.routing || config)?.id || "";
      }
      if (key === "channelId") {
        const channels = channelsForModel(next.model, config.routing || config);
        next.channelId = channels.some((item) => item.id === value) ? value : (channels[0]?.id || "");
      }
      if (key === "modelUsage") next.modelUsage = clampDetailModelUsage(value);
      if (key === "reverseScreens") next.reverseScreens = clampReverseScreens(value);
      return next;
    });
  }

  const {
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
    deleteDetailPreset,
  } = createDetailGroup({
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
  });

  async function downloadStitchPreview(group) {
    try {
      const directory = saveDirectory || await refreshSaveDirectory();
      const blob = await stitchDetailGroupBlob(group);
      const dataUrl = await dataUrlFromBlob(blob, "长图编码失败");
      // P7-6：请求本身收口到 src/api/save.js（URL/method/headers/body 逐字一致）；
      // 这里原来是 `response.json()` 不带 catch，JSON 解析失败会直接抛，
      // 为保持行为不变，容错方式维持原样。
      const response = await saveImageRequest(directory, {
        id: `${group.id}_stitch_${Date.now()}`,
        image: { type: "b64_json", value: dataUrl },
        modelLabel: "详情长图",
        imageSize: `${detailResultItemsForGroup(group).length}屏`,
        aspectRatio: "long",
        createdAt: Date.now()
      });
      const payload = await response.json();
      if (!response.ok || !payload?.ok) throw new Error(payload?.message || "保存长图失败");
      setSaveDirectory(payload.directory);
      setDirectoryDraft(payload.directory);
      addEvent("拼图下载", `长图已保存到 ${payload.filename}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      addEvent("拼图下载失败", message);
    }
  }

  function downloadDetailGroup(group, selectedOnly = false) {
    const items = detailResultItemsForGroup(group).filter(({ result }) => !selectedOnly || selectedIds.has(result.id));
    if (items.length === 0) {
      addEvent("下载", selectedOnly ? "请先勾选要下载的分屏图片" : "暂无可下载分屏图片");
      return;
    }
    items.forEach(({ result }, index) => void downloadItem(result, index));
    addEvent("下载", `已提交 ${items.length} 张分屏图片保存任务`);
  }

  async function createDetailPromptPlan() {
    if (detailStatus === "planning") return;
    if (!canCreateDetailPromptPlan(detailAssetState, addEvent)) return;
    if (detailProductFiles.length === 0) {
      addEvent("一键详情", "请至少上传一张产品图");
      return;
    }
    const detailApiKey = normalizeApiKeyInput(settings.apiKey);
    if (!detailApiKey && !config.hasServerKey) {
      setError("请先在左下角设置里填写 API Key，AI 详情页分析需要调用当前 AI 模型");
      setIsSettingsOpen(true);
      setDetailStatus("failed");
      return;
    }

    setDetailStatus("planning");
    try {
      const productUpload = await prepareImageFilesForChannel(detailProductFiles);
      const referenceUpload = await prepareImageFilesForChannel(detailReferenceFiles);
      if (productUpload.compressedCount + referenceUpload.compressedCount > 0) {
        addEvent("图片压缩", `已压缩 ${productUpload.compressedCount + referenceUpload.compressedCount} 张素材到 4MB 内`);
      }
      // V214 P1：可选内容板块只在「有选择」时出现；空选时 key 不存在（非 []），
      // 保证 /api/detail-prompts 的 payload 与改造前逐字节一致。
      const sectionPayload = serializeSelectedSections(selectedSections);
      const form = new FormData();
      form.set("payload", JSON.stringify({ ...detailSettings, detailSkillVersion: "v1", stylePackId: "auto", // R2 归一旧预设版本键，防复活旧风格锁
        // V2-COUNT-MODE 修正：产品语义＝"生成数量显示几就出几张"。默认一律 fixed，
        // 不再把未拖动下拉框的默认 count 误判为 auto（那会导致"选10只出3-4张"）。
        // AI 自主屏数(auto)仅作 middleware 显式能力保留，前端当前流程不默认触发，不新增用户操作。
        countMode: "fixed",
        ...(sectionPayload ? { selectedSections: sectionPayload } : {}),
        analysisMode: "ai",
        detailGroupIndex: detailGroups.length + 1,
        detailAnalysisModel: DETAIL_ANALYSIS_MODEL,
        apiKey: detailApiKey,
        baseUrl: config.defaultBaseUrl || settings.baseUrl || defaultState.baseUrl,
        productImages: productUpload.files.map((file) => ({ name: file.name, size: file.size, type: file.type })),
        referenceImages: referenceUpload.files.map((file) => ({ name: file.name, size: file.size, type: file.type }))
      }));
      productUpload.files.forEach((file) => form.append("productImage", file, file.name));
      referenceUpload.files.forEach((file) => form.append("referenceImage", file, file.name));
      const payload = await createDetailPrompts(form);
      // 素材在 /api/detail-prompts 服务端请求内已先行落盘，并绑定为 group assetRefs。
      // 保持原 planning 请求形状，不额外发起上传请求，以免破坏既有 D1-A 请求链契约。
      const group = createDetailGroupAssetSnapshot(payload.group, productUpload.files, referenceUpload.files);
      setDetailPlanningContext(serializePlanningContext(createEmptyPlanningContext(payload?.planning ?? null, group.id)));
      const previousGroups = detailGroupsRef.current || detailGroups;
      const nextGroups = [group, ...previousGroups].slice(0, 20);
      detailGroupsRef.current = nextGroups;
      setDetailGroups(nextGroups);
      releaseEvictedDetailGroupAssets(previousGroups, nextGroups, addEvent);
      setActiveDetailGroupId(group.id);
      setDetailInfoSelection(null);
      setDetailStatus("ready");
      addEvent("一键详情", `已生成 ${group.prompts.length} 屏分段提示词`);
    } catch (err) {
      const message = normalizeGenerationErrorMessage(err);
      setDetailStatus("failed");
      addEvent("一键详情失败", message);
      // V218 P0：catch 路径补一次延迟历史补拉，兜住「上游已出图/扣费但前端未收到响应」的漂移。
      // 与生图成功路径同口径（2400ms），失败也不让结果图永久缺失。
      window.setTimeout(() => {
        void syncHistoryFromServer();
      }, 2400);
    } finally {
      // V218 P0：任何路径都要把 planning 复位，避免 detailStatus 停在死值导致按钮永久禁用。
      // 用函数式更新，只在仍是 planning 时回 idle，不覆盖成功/失败分支已落定的状态。
      setDetailStatus((current) => (current === "planning" ? "idle" : current));
    }
  }

  function applyDetailPromptToQuickgen(prompt) {
    updateSetting("prompt", prompt.text);
    setActiveView("quickgen");
    addEvent("快捷生成", `已推送第${prompt.screen}屏提示词`);
  }

  async function generateDetailPrompt(group, prompt, index = 0, count = 1) {
    if (!canGenerateDetailPrompt(group, detailAssetState, prompt, addEvent, updateDetailPrompt)) {
      if (group?.kind !== "manual" && prompt?.screenReferenceRestoreError) {
        throw new Error("详情素材无法恢复，请重新上传缺失素材后再生成");
      }
      return [];
    }
    if (prompt?.shouldGenerate === false || prompt?.isEmptyScreen) {
      addEvent("一键详情", `第${prompt?.screen ?? "?"}屏无独立内容，已跳过生成`);
      return;
    }
    // 手动分屏：提示词为空时明确校验失败，不自动触发 AI 策划、不静默填充其他内容。
    if (!String(prompt?.text || "").trim()) {
      updateDetailPrompt(group.id, prompt.screen, { status: "failed", error: "提示词为空，请先填写本屏提示词", generationMs: null });
      addEvent("一键详情", `第${prompt?.screen ?? "?"}屏提示词为空，已阻止生成`);
      return;
    }
    const pickFiles = (list, indexes) => { // 2026-11-30：显式空数组=本屏不需产品图，严格按空；仅字段缺失(老存档)回退首张
      if (!Array.isArray(indexes)) return list.length > 0 ? [list[0]] : [];
      return indexes.length === 0 ? [] : indexes.map((fileIndex) => list[fileIndex]).filter(Boolean);
    };
    // 2026-11-29：手动组图片以 hook 上传列表为准（组级仅建组时快照，增删不同步）；AI 规划组仍用组级快照。
    const productFiles = group.kind === "manual" ? detailProductFiles : (group.productFiles || []), referenceFiles = group.kind === "manual" ? detailReferenceFiles : (group.referenceFiles || []);
    const selectedProductFiles = pickFiles(productFiles, prompt.productFileIndexes);
    const selectedReferenceFiles = Array.isArray(prompt.referenceFileIndexes)
      ? prompt.referenceFileIndexes.map((fileIndex) => referenceFiles[fileIndex]).filter(Boolean)
      : referenceFiles.slice(0, 1);
    const screenReference = group.kind === "manual" ? null : normalizeScreenReference(prompt.screenReference);
    if (screenReference?.assetRefs?.length > 1) {
      const message = "当前屏保存了多张单屏参考图，第一版只支持一张；请删除后重新上传。系统未静默丢弃素材。";
      updateDetailPrompt(group.id, prompt.screen, { status: "failed", error: message, generationMs: null });
      addEvent("单屏参考图", message);
      if (group.kind !== "manual") throw new Error(message);
      return [];
    }
    if (group.kind !== "manual" && screenReference?.assetRefs?.length && !prompt.screenReference?.file) {
      const message = "当前屏参考图未能恢复，请重新上传后再生成；系统已阻止发送缺少参考附件的请求";
      updateDetailPrompt(group.id, prompt.screen, { status: "failed", error: message, generationMs: null });
      addEvent("单屏参考图", message);
      throw new Error(message);
    }
    const selectedScreenReferenceFiles = screenReference?.assetRefs?.length && prompt.screenReference?.file
      ? [prompt.screenReference.file] : [];
    const { files: runFiles, referenceMeta: runReferenceMeta } = buildDetailImageAttachments(
      selectedProductFiles, selectedReferenceFiles, selectedScreenReferenceFiles, prompt.screen
    );
    const runModel = models.find((item) => item.value === group.params.model) || models[0];
    const maxInputImages = modelCapabilities(group.params.model, config.routing || config).maxInputImages;
    if (runFiles.length > maxInputImages) {
      const message = `当前模型最多接收 ${maxInputImages} 张图片，本屏已选择 ${runFiles.length} 张（商品图、全局参考图、单屏参考图合计），请调整素材后再生成；系统未丢弃任何图片。`;
      updateDetailPrompt(group.id, prompt.screen, { status: "failed", error: message, generationMs: null });
      addEvent("一键详情", message);
      return [];
    }
    const started = performance.now();
    updateDetailPrompt(group.id, prompt.screen, { status: "running", error: "", generationMs: null });

    // V218 P0：复用 src/api/assets.js:9-24 的 AbortController + 定时器模式。
    // 只兜「服务端未回响应」的网络僵死，阈值 930000ms（服务端 900000 + 30s 缓冲）。
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? window.setTimeout(() => controller.abort(), DETAIL_IMAGE_TIMEOUT_MS) : null;
    let settled = false;
    // 保留 `generateImages(form)` 调用字面（detail-studio-image-form-parity 门禁以它为
    // form 构造段结束锚点），signal 经局部包装透传，不新增第二套模型调用/端点。
    const generateImages = (f) => apiGenerateImages(f, controller ? { signal: controller.signal } : {});

    const form = new FormData();
    form.set("baseUrl", config.defaultBaseUrl || settings.baseUrl || defaultState.baseUrl);
    form.set("apiKey", normalizeApiKeyInput(settings.apiKey));
    const detailRoute = routingFields(group.params.model, detailSettings.channelId, config.routing);
    form.set("model", detailRoute.model);
    form.set("channelId", detailRoute.channelId);
    form.set("dispatchMode", detailRoute.dispatchMode);
    // prompt.text 始终保存已编译、用户可见的有效提示词；展示、复制、冻结与发送共用同一文本。
    form.set("prompt", prompt.text);
    form.set("imageSize", group.params.imageSize);
    form.set("aspectRatio", group.params.ratio);
    form.set("n", String(clampCount(count)));
    form.set("source", "detail-main");
    form.set("referenceMeta", JSON.stringify(runReferenceMeta));

    try {
      const upload = await prepareImageFilesForChannel(runFiles);
      if (upload.compressedCount > 0) {
        addEvent("图片压缩", `第${prompt.screen}屏已压缩 ${upload.compressedCount} 张素材到 4MB 内`);
      }
      upload.files.forEach((file) => form.append("image", file, file.name));
      const payload = await generateImages(form);
      if (!detailScreenExists(detailGroupsRef.current, group.id, prompt.screen)) return []; // 目标屏已删→结果丢弃
      const totalMs = Number.isFinite(payload.timing?.totalMs) ? payload.timing.totalMs : performance.now() - started;
      const returnedItems = Array.isArray(payload.historyItems) && payload.historyItems.length > 0 ? payload.historyItems : null;
      const nextResults = (returnedItems || payload.images || []).map((entry, resultIndex) => {
        const serverItem = returnedItems ? entry : null;
        return {
          ...serverItem,
          id: serverItem?.id || makeResultId(),
          image: serverItem?.image || entry,
          prompt: prompt.text,
          modelLabel: runModel.label,
          imageSize: group.params.imageSize,
          aspectRatio: group.params.ratio,
          referenceCount: runFiles.length,
          generationMs: totalMs,
          source: "detail-main",
          detailScreen: prompt.screen,
          createdAt: serverItem?.createdAt || Date.now() + index + resultIndex
        };
      });
      if (nextResults.length === 0) throw new Error("接口返回成功，但没有解析到图片");
      setResults((current) => [...nextResults, ...current]);
      void saveHistoryResults(nextResults);
      window.setTimeout(() => {
        void syncHistoryFromServer();
      }, 2400);
      if (nextResults[0]) {
        setDetailInfoSelection({ groupId: group.id, promptScreen: prompt.screen, resultId: nextResults[0].id });
      }
      updateDetailPrompt(group.id, prompt.screen, {
        status: "success",
        generationMs: totalMs,
        results: nextResults
      });
      settled = true;
      addEvent("一键详情", `第${prompt.screen}屏完成，用时 ${formatMs(totalMs)}`);
      return nextResults;
    } catch (err) {
      // V218 P0：AbortError 经 apiJson 会被包成 ApiError(cause=原始 AbortError)，两者都要认。
      const isAbortError = err?.name === "AbortError" || err?.cause?.name === "AbortError";
      const message = isAbortError
        ? `第${prompt.screen}屏生图请求超时（已等待超过 ${Math.round(DETAIL_IMAGE_TIMEOUT_MS / 60000)} 分钟），可能网络僵死，请刷新历史或重试，切勿重复提交造成二次扣费`
        : normalizeGenerationErrorMessage(err);
      if (isAuthErrorMessage(message)) {
        setIsSettingsOpen(true);
        setError("API Key 无效，请检查后在设置里重新保存。");
      }
      if (!detailScreenExists(detailGroupsRef.current, group.id, prompt.screen)) throw err; // 已删屏失败结果丢弃
      updateDetailPrompt(group.id, prompt.screen, {
        status: "failed",
        error: message,
        generationMs: performance.now() - started
      });
      addEvent(`第${prompt.screen}屏失败`, message);
      // V218 P0：catch 路径补一次延迟历史补拉，与成功路径同口径（2400ms），
      // 兜住「上游已出图/扣费但前端未收到响应」导致的结果不回写。
      window.setTimeout(() => {
        void syncHistoryFromServer();
      }, 2400);
      settled = true;
      throw err;
    } finally {
      // V218 P0：清掉兜底定时器；任何未走到成功/失败分支的异常路径，强制 status 落 idle，
      // 杜绝 prompt.status 停在 running 造成「永远生成中」。
      if (timer) window.clearTimeout(timer);
      if (!settled) {
        updateDetailPrompt(group.id, prompt.screen, { status: "idle", error: "", generationMs: null });
      }
    }
  }

  async function generateDetailGroup(groupId) {
    // V218 P0：同步 in-flight 锁，挡住 setState 异步窗口内的重复提交（连点只发起一次）。
    if (detailGroupInFlightRef.current) return;
    const group = detailGroups.find((item) => item.id === groupId);
    if (!group || !canGenerateDetailGroup(group, detailAssetState, addEvent)) return;
    if (!normalizeApiKeyInput(settings.apiKey) && !config.hasServerKey) {
      setError("请先在左下角设置里填写 API Key");
      setIsSettingsOpen(true);
      setDetailStatus("failed");
      return;
    }
    // V2-COUNT-MODE：空屏（shouldGenerate=false / isEmptyScreen=true）不得提交图像模型。
    // 保留有效屏的原始顺序与 screen 号——空屏不参与、不记为失败、不占用进度。
    const enabledPrompts = group.prompts.filter((prompt) => (
      prompt.enabled && prompt.status !== "running" && prompt.shouldGenerate !== false && !prompt.isEmptyScreen
    ));
    const skippedCount = group.prompts.filter((prompt) => prompt.enabled && (prompt.shouldGenerate === false || prompt.isEmptyScreen)).length;
    if (enabledPrompts.length === 0) {
      addEvent("一键详情", "没有可提交的有效分屏；空屏已跳过，请先勾选未在生成中的有效提示词");
      return;
    }
    if (skippedCount > 0) addEvent("一键详情", `已跳过 ${skippedCount} 个无独立内容的空屏，不提交图像模型`); if (!guardBatchEmpty(group, detailForwardSort, setError, addEvent)) return;

    detailGroupInFlightRef.current = true;
    setDetailStatus("generating");
    setDetailGroups((current) => current.map((item) => (
      item.id === groupId ? { ...item, status: "generating" } : item
    )));
    addEvent("一键详情", `并发提交 ${enabledPrompts.length} 个分屏任务`);
    try {
      const settled = await Promise.allSettled(
        enabledPrompts.map((prompt, index) => generateDetailPrompt(group, prompt, index))
      );
      const batchSummary = summarizeDetailBatchSettled(settled);
      const failed = batchSummary.failed;
      const hasAuthFailure = settled.some((item) => (
        item.status === "rejected" && isAuthErrorMessage(item.reason instanceof Error ? item.reason.message : String(item.reason))
      ));
      if (hasAuthFailure) {
        setIsSettingsOpen(true);
        setError("API Key 无效，请检查后在设置里重新保存。");
        addEvent("一键详情", "有分屏返回 API Key 无效，请检查 KEY");
      }
      setDetailGroups((current) => current.map((item) => (
        item.id === groupId ? { ...item, status: batchSummary.groupStatus } : item
      )));
      setDetailStatus(failed ? "failed" : "ready");
      addEvent("一键详情", failed ? `完成，${failed} 屏失败` : "全部屏幕生成完成");
    } finally {
      // V218 P0：任何路径都释放 in-flight 锁并把 detailStatus / group.status 从 generating 复位，
      // 杜绝 Promise.allSettled 之外的同步异常导致「永远生成中」。函数式更新不覆盖已落定的终态。
      detailGroupInFlightRef.current = false;
      setDetailStatus((current) => (current === "generating" ? "ready" : current));
      setDetailGroups((current) => current.map((item) => (
        item.id === groupId && item.status === "generating" ? { ...item, status: "failed" } : item
      )));
    }
  }

  function findDetailPromptByResult(resultId) {
    for (const group of detailGroups) {
      for (const prompt of group.prompts) {
        if ((prompt.results || []).some((result) => result.id === resultId)) {
          return { group, prompt };
        }
      }
    }
    return null;
  }

  function openStitchContextMenu(event, groupId) {
    event.preventDefault();
    event.stopPropagation();
    const menuWidth = 176;
    const menuHeight = 132;
    setContextMenu(null);
    setReferenceContextMenu(null);
    setStitchContextMenu({
      groupId,
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8))
    });
  }

  // 历史回载：App 启动时从 localStorage / 服务端载入历史后，把结果重新挂回详情分组。
  function hydrateDetailGroups(storedResults) {
    setDetailGroups((current) => hydrateDetailGroupsWithHistory(current, storedResults));
  }

  // V214 P0：可选内容板块的会话态操作。数组顺序即客户设定的优先级。
  function toggleDetailSection(section) {
    if (!validateSectionItem(section)) return;
    setSelectedSections((current) => (
      current.some((item) => item.id === section.id)
        ? current.filter((item) => item.id !== section.id)
        : [...current, section]
    ));
  }

  function moveDetailSection(fromId, toId, placement) {
    setSelectedSections((current) => moveItemByDrop(current, fromId, toId, placement));
  }

  function addCustomDetailSection(item) {
    if (!validateSectionItem(item)) return;
    setSelectedSections((current) => [...current, item]);
  }

  function removeDetailSection(id) {
    setSelectedSections((current) => current.filter((item) => item.id !== id));
  }

  function clearDetailSections() {
    setSelectedSections([]);
  }

  // V215 P1：结果分组删除。同时清掉指向该分组的结果选中态（detailInfoSelection 含 groupId）。
  // 删除激活分组后，下方 useEffect 会把 activeDetailGroupId 重置为剩余首组。
  async function deleteDetailGroup(groupId) {
    const targetGroup = detailGroupsRef.current.find((group) => group.id === groupId)
      || detailGroups.find((group) => group.id === groupId);
    if (!targetGroup) return false;
    const nextGroups = detailGroupsRef.current.filter((group) => group.id !== groupId);
    if (!commitDetailGroupsSnapshot(nextGroups)) return false;
    await releaseDetailGroupAssets(targetGroup, addEvent);
    setDetailInfoSelection((current) => (
      current && current.groupId === groupId ? null : current
    ));
    addEvent("一键详情", "已删除一个详情分组");
    return true;
  }

  // 新增手动分屏：活动组非手动组（含 AI 规划组）时先建纯本地手动组，再加空白屏。
  function ensureManualGroupAndAddScreen() {
    let targetGroupId = activeDetailGroup && isManualDetailGroup(activeDetailGroup) ? activeDetailGroup.id : null;
    if (!targetGroupId) {
      const manualGroup = createManualDetailGroup({ detailSettings, detailProductFiles, detailReferenceFiles });
      targetGroupId = manualGroup.id;
      detailGroupsRef.current = [manualGroup, ...detailGroupsRef.current].slice(0, 20);
      setDetailGroups(detailGroupsRef.current);
      setActiveDetailGroupId(targetGroupId);
      setDetailInfoSelection(null);
      setDetailStatus("ready");
    }
    // 新增一个空白分屏：走统一入口（最后一次操作优先），基础数量随之 +1。
    const group = detailGroupsRef.current.find((item) => item?.id === targetGroupId);
    applyCountSync(targetGroupId, effectiveDetailPrompts(group).length + 1, "setting");
  }


  // 删除单个分屏：委托 detail-group 只删目标 prompt，同时清理指向被删屏的结果选中态与拼图预览，
  // 防止已删除屏的异步结果/预览残留（图片资产本身不物理删除，遵循现有数据管理方式）。
  async function removeDetailScreen(groupId, screen) {
    // 永久删除屏：先持久化活动/暂存列表的删除快照，再释放对应二进制。
    const deletingGroup = detailGroupsRef.current.find((group) => group.id === groupId);
    const deletingPrompt = [...(deletingGroup?.prompts || []), ...(deletingGroup?.parkedPrompts || [])].find((prompt) => prompt.screen === screen);
    const nextGroups = pruneDeletedScreen(detailGroupsRef.current, groupId, screen);
    if (!commitDetailGroupsSnapshot(nextGroups)) return false;
    await releaseDetailScreenReference(groupId, deletingPrompt, addEvent);
    setDetailInfoSelection((current) => (
      current && current.groupId === groupId && String(current.promptScreen) === String(screen)
        ? null
        : current
    ));
    setStitchPreview((current) => (current && current.groupId === groupId ? null : current));
    syncFromGroup(groupId);
    return true;
  }

  // V215 P1：分组重命名（双击组名进入内联编辑，由 DetailView 调用）。name 为空不写。
  async function uploadScreenReference(groupId, screen, file) {
    if (!file || !String(file.type || "").startsWith("image/")) {
      addEvent("单屏参考图", "请选择有效图片文件");
      return false;
    }
    const currentGroup = detailGroupsRef.current.find((group) => group.id === groupId);
    const currentPrompt = [...(currentGroup?.prompts || []), ...(currentGroup?.parkedPrompts || [])].find((item) => item.screen === screen);
    if (!currentGroup || !currentPrompt || currentGroup.kind === "manual") return false;
    const oldAssets = currentPrompt.screenReference?.assetRefs || [];
    const { postForm, postJson } = await import("../../api/client.js");
    const transaction = await replaceDetailScreenReferenceTransaction({
      upload: async () => {
        const form = new FormData();
        form.set("role", "screen-reference");
        form.set("scope", "screen");
        form.set("groupId", groupId);
        form.set("screenId", String(screen));
        form.append("file", file, file.name || "screen-reference");
        const payload = await postForm("/api/detail-assets", form, "单屏参考图上传失败");
        if (!Array.isArray(payload.assets) || payload.assets.length !== 1 || !payload.assets[0]?.assetId) {
          throw new Error("单屏参考图资产返回数量不匹配");
        }
        return payload.assets[0];
      },
      createSnapshot: (asset) => {
        const previous = normalizeScreenReference(currentPrompt.screenReference);
        const baseText = previous.baseText ?? stripScreenReferenceGuidance(currentPrompt.text);
        const nextReference = { ...previous, assetRefs: [asset], baseText, file };
        return detailGroupsRef.current.map((group) => group.id !== groupId ? group : ({
          ...group,
          prompts: (group.prompts || []).map((item) => item.screen === screen
            ? { ...item, screenReference: nextReference, text: compileScreenReferencePrompt(baseText, nextReference) } : item),
          parkedPrompts: (group.parkedPrompts || []).map((item) => item.screen === screen
            ? { ...item, screenReference: nextReference, text: compileScreenReferencePrompt(baseText, nextReference) } : item)
        }));
      },
      persistSnapshot: (groups) => writeJsonStorageDetailed(DETAIL_GROUPS_KEY, sanitizeDetailGroupsForStorage(groups)),
      commitSnapshot: (groups) => {
        detailGroupsRef.current = groups;
        setDetailGroups(groups);
      },
      releaseOld: () => oldAssets.length
        ? postJson("/api/detail-assets/release", {
            assetIds: oldAssets.map((asset) => asset.assetId).filter(Boolean),
            scope: "screen", groupId, screenId: String(screen)
          }, "旧单屏参考图释放失败")
        : Promise.resolve(),
      releaseNew: (asset) => postJson("/api/detail-assets/release", {
        assetIds: [asset.assetId], scope: "screen", groupId, screenId: String(screen)
      }, "新单屏参考图回滚清理失败")
    });
    if (!transaction.ok) {
      const detail = transaction.error instanceof Error ? transaction.error.message : String(transaction.error || "未知错误");
      if (transaction.cleanupError) addEvent("单屏参考图清理失败", transaction.cleanupError instanceof Error ? transaction.cleanupError.message : String(transaction.cleanupError));
      addEvent("单屏参考图上传失败", transaction.stage === "persist"
        ? "新图片上传成功，但本地存储写入失败；已保留旧参考图和旧维度设置，并尝试清理新资产。原因：" + detail
        : detail);
      return false;
    }
    if (transaction.releaseError) {
      addEvent("单屏参考图", "新参考图已持久化并生效，但旧资产清理失败：" + (transaction.releaseError instanceof Error ? transaction.releaseError.message : String(transaction.releaseError)));
    }
    addEvent("单屏参考图", "已上传并持久化当前屏参考图");
    return true;
  }

  async function removeScreenReference(groupId, screen) {
    const group = detailGroupsRef.current.find((item) => item.id === groupId);
    const prompt = [...(group?.prompts || []), ...(group?.parkedPrompts || [])].find((item) => item.screen === screen);
    if (!group || !prompt) return false;
    const assets = prompt?.screenReference?.assetRefs || [];
    const baseText = prompt?.screenReference?.baseText ?? stripScreenReferenceGuidance(prompt?.text || "");
    const defaultOverrides = normalizeScreenReference().overrides;
    const nextGroups = detailGroupsRef.current.map((item) => item.id !== groupId ? item : ({
      ...item,
      prompts: (item.prompts || []).map((entry) => entry.screen === screen
        ? { ...entry, screenReference: { assetRefs: [], overrides: defaultOverrides, baseText }, text: baseText } : entry),
      parkedPrompts: (item.parkedPrompts || []).map((entry) => entry.screen === screen
        ? { ...entry, screenReference: { assetRefs: [], overrides: defaultOverrides, baseText }, text: baseText } : entry)
    }));
    const { postJson } = await import("../../api/client.js");
    const transaction = await removeDetailScreenReferenceTransaction({
      nextSnapshot: nextGroups,
      persistSnapshot: (groups) => writeJsonStorageDetailed(DETAIL_GROUPS_KEY, sanitizeDetailGroupsForStorage(groups)),
      commitSnapshot: (groups) => {
        detailGroupsRef.current = groups;
        setDetailGroups(groups);
      },
      releaseOld: () => assets.length
        ? postJson("/api/detail-assets/release", {
            assetIds: assets.map((asset) => asset.assetId).filter(Boolean),
            scope: "screen", groupId, screenId: String(screen)
          }, "单屏参考图释放失败")
        : Promise.resolve()
    });
    if (!transaction.ok) {
      addEvent("单屏参考图删除失败", "本地存储写入失败；原参考图和七维选择均已保留，请检查浏览器存储空间后重试");
      return false;
    }
    if (transaction.releaseError) addEvent("单屏参考图释放失败", transaction.releaseError instanceof Error ? transaction.releaseError.message : String(transaction.releaseError));
    return true;
  }

  function updateScreenReference(groupId, screen, overrides) {
    const group = detailGroupsRef.current.find((item) => item.id === groupId);
    const prompt = [...(group?.prompts || []), ...(group?.parkedPrompts || [])].find((item) => item.screen === screen);
    if (!group || !prompt) return;
    const previous = normalizeScreenReference(prompt.screenReference);
    const baseText = previous.baseText ?? stripScreenReferenceGuidance(prompt.text);
    const nextReference = { ...previous, overrides, baseText };
    const nextGroups = detailGroupsRef.current.map((item) => item.id !== groupId ? item : ({
      ...item,
      prompts: (item.prompts || []).map((entry) => entry.screen === screen
        ? { ...entry, screenReference: nextReference, text: compileScreenReferencePrompt(baseText, nextReference) } : entry),
      parkedPrompts: (item.parkedPrompts || []).map((entry) => entry.screen === screen
        ? { ...entry, screenReference: nextReference, text: compileScreenReferencePrompt(baseText, nextReference) } : entry)
    }));
    if (!commitDetailGroupsSnapshot(nextGroups)) return false;
    return true;
  }

  function updateScreenPromptText(groupId, screen, value) {
    const group = detailGroupsRef.current.find((item) => item.id === groupId);
    const prompt = [...(group?.prompts || []), ...(group?.parkedPrompts || [])].find((item) => item.screen === screen);
    if (!prompt?.screenReference) {
      updateDetailPrompt(groupId, screen, { text: value });
      return;
    }
    const previous = normalizeScreenReference(prompt.screenReference);
    const baseText = stripScreenReferenceGuidance(value);
    const nextReference = { ...previous, baseText };
    const text = previous.assetRefs.length ? compileScreenReferencePrompt(baseText, nextReference) : baseText;
    const nextGroups = detailGroupsRef.current.map((item) => item.id !== groupId ? item : ({
      ...item,
      prompts: (item.prompts || []).map((entry) => entry.screen === screen ? { ...entry, screenReference: nextReference, text } : entry),
      parkedPrompts: (item.parkedPrompts || []).map((entry) => entry.screen === screen ? { ...entry, screenReference: nextReference, text } : entry)
    }));
    if (!commitDetailGroupsSnapshot(nextGroups)) return false;
    return true;
  }

  function renameDetailGroup(groupId, name) {
    const trimmed = (name || "").trim();
    if (!trimmed) return;
    setDetailGroups((current) => current.map((group) => (
      group.id === groupId ? { ...group, name: trimmed } : group
    )));
  }

  function openDetailSections() {
    setIsDetailSectionsOpen(true);
  }

  function closeDetailSections() {
    setIsDetailSectionsOpen(false);
  }

  // V218 P1：显式清空会话态；只动内存 state，不触碰任何持久化路径。
  function resetPlanningContext() {
    setDetailPlanningContext(null);
  }

  return {
    // 状态
    detailSettings,
    setDetailSettings,
    detailPresets,
    setDetailPresets,
    detailProductFiles,
    setDetailProductFiles,
    detailReferenceFiles,
    setDetailReferenceFiles,
    detailGroups,
    setDetailGroups,
    detailPlanningContext,
    setDetailPlanningContext,
    resetPlanningContext,
    detailStatus,
    setDetailStatus,
    activeDetailGroupId,
    setActiveDetailGroupId,
    detailInfoSelection,
    setDetailInfoSelection,
    detailColumns,
    setDetailColumns,
    detailForwardSort,
    setDetailForwardSort,
    detailDragScreen,
    setDetailDragScreen,
    stitchPreview,
    setStitchPreview,
    stitchZoom,
    setStitchZoom,
    stitchPan,
    setStitchPan,
    isDetailPresetOpen,
    setIsDetailPresetOpen,
    stitchContextMenu,
    setStitchContextMenu,
    selectedSections,
    setSelectedSections,
    isDetailSectionsOpen,
    setIsDetailSectionsOpen,
    // ref
    detailProductInputRef,
    detailReferenceInputRef,
    // 派生
    activeEffectiveCount,
    detailModel,
    detailRatios,
    detailSizes,
    detailRunningCount,
    detailStatusText,
    detailProductPreviews,
    detailReferencePreviews,
    activeDetailGroup,
    visibleDetailPrompts,
    activeDetailResults,
    detailInfoItem,
    stitchGroup,
    stitchContextGroup,
    stitchItems,
    // 编排
    updateDetailSetting,
    addDetailFiles,
    removeDetailFile,
    clearDetailFiles,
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
    uploadScreenReference,
    removeScreenReference,
    updateScreenReference,
    updateScreenPromptText,
    toggleDetailPromptAndSync: toggleAndSync,
    ensureManualGroupAndAddScreen,
    removeDetailScreen,
    applyCountSync,
    syncFromGroup,
    saveDetailPreset,
    loadDetailPreset,
    deleteDetailPreset,
    downloadStitchPreview,
    downloadDetailGroup,
    createDetailPromptPlan,
    applyDetailPromptToQuickgen,
    generateDetailPrompt,
    generateDetailGroup,
    findDetailPromptByResult,
    openStitchContextMenu,
    hydrateDetailGroups,
    toggleDetailSection,
    moveDetailSection,
    addCustomDetailSection,
    removeDetailSection,
    clearDetailSections,
    deleteDetailGroup,
    renameDetailGroup,
    openDetailSections,
    closeDetailSections,
    // 详情独占的选项常量
    MAX_DETAIL_FILES,
    workflowOptions,
    copywritingOptions,
    richnessOptions,
    fontStyleOptions,
    modelModeOptions,
    modelPoseOptions
  };
}
