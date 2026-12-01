export const SCREEN_REFERENCE_DIMENSIONS = Object.freeze([
  { key: "composition", label: "构图与视角", defaultOverride: true },
  { key: "layoutHierarchy", label: "排版与信息层级", defaultOverride: true },
  { key: "contentOrganization", label: "内容组织方式", defaultOverride: true },
  { key: "sceneAtmosphere", label: "场景与氛围", defaultOverride: false },
  { key: "colorPalette", label: "色调与配色", defaultOverride: false },
  { key: "overallStyle", label: "整体视觉风格", defaultOverride: false },
  { key: "lighting", label: "光线与布光", defaultOverride: false }
]);
export const DEFAULT_SCREEN_REFERENCE_OVERRIDES = Object.freeze(
  Object.fromEntries(SCREEN_REFERENCE_DIMENSIONS.map(({ key, defaultOverride }) => [key, defaultOverride]))
);
export function normalizeScreenReference(value = {}) {
  const source = value && typeof value === "object" ? value : {};
  const supplied = source.overrides && typeof source.overrides === "object" ? source.overrides : {};
  return {
    assetRefs: (Array.isArray(source.assetRefs) ? source.assetRefs : []).filter((asset) => asset?.assetId).slice(0, 1),
    overrides: Object.fromEntries(SCREEN_REFERENCE_DIMENSIONS.map(({ key }) => [
      key, Object.prototype.hasOwnProperty.call(supplied, key) ? supplied[key] === true : DEFAULT_SCREEN_REFERENCE_OVERRIDES[key]
    ])),
    ...(typeof source.baseText === "string" ? { baseText: source.baseText } : {}),
    ...(source.file ? { file: source.file } : {})
  };
}
export function sanitizeScreenReferenceForStorage(value) {
  const normalized = normalizeScreenReference(value);
  return {
    assetRefs: normalized.assetRefs.map((asset) => ({
      assetId: String(asset.assetId), role: "screen-reference", scope: "screen",
      groupId: asset.groupId ? String(asset.groupId) : null, screenId: asset.screenId ?? null,
      mimeType: String(asset.mimeType || ""), size: Math.max(0, Number(asset.size) || 0),
      createdAt: Number(asset.createdAt) || 0, name: String(asset.name || "screen-reference")
    })),
    overrides: normalized.overrides,
    ...(typeof normalized.baseText === "string" ? { baseText: normalized.baseText } : {})
  };
}
const GUIDANCE_HEADING = "【本屏视觉参考执行规则】";
const GUIDANCE = Object.freeze({
  composition: "借鉴本屏参考图的构图关系与镜头视角。",
  layoutHierarchy: "借鉴本屏参考图的信息排版、文字层级与视觉动线。",
  contentOrganization: "借鉴本屏参考图的内容分区与信息组织方式。",
  sceneAtmosphere: "允许本屏参考图指导场景环境与整体氛围。",
  colorPalette: "允许本屏参考图指导色调、主辅色与配色关系。",
  overallStyle: "允许本屏参考图指导整体视觉风格与表现语言。",
  lighting: "允许本屏参考图指导光线方向、明暗关系与布光方式。"
});
export function stripScreenReferenceGuidance(value = "") {
  const text = String(value || "");
  const index = text.lastIndexOf(GUIDANCE_HEADING);
  return index < 0 ? text.trimEnd() : text.slice(0, index).trimEnd();
}
export function compileScreenReferencePrompt(baseText, value) {
  const source = stripScreenReferenceGuidance(baseText);
  const reference = normalizeScreenReference(value);
  if (reference.assetRefs.length === 0) return source;
  const selected = SCREEN_REFERENCE_DIMENSIONS.filter(({ key }) => reference.overrides[key]);
  const inherited = SCREEN_REFERENCE_DIMENSIONS.filter(({ key }) => !reference.overrides[key]);
  const lines = [
    GUIDANCE_HEADING,
    "当前屏附带一张单屏视觉参考图。它只指导下列已授权维度，不得整体替代整套详情页的全局视觉基准。",
    ...selected.map(({ key }) => GUIDANCE[key]),
    ...(inherited.length ? ["以下维度继续继承左侧全局参考图与整组既定视觉基准，不得从本屏参考图借用或覆盖：" + inherited.map(({ label }) => label).join("、") + "。"] : []),
    "只借鉴获准维度的视觉组织，不复制参考图中的品牌标识、人物身份、无关商品、原图文字或水印；商品事实与本屏内容以当前商品素材和本屏提示词为准。"
  ];
  return [source, lines.join("\n")].filter(Boolean).join("\n\n");
}
