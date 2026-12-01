import { useState, useEffect } from "react";
import { SCREEN_REFERENCE_DIMENSIONS, normalizeScreenReference } from "./detail-screen-reference.mjs";
import { Loader2, Download, CheckSquare, Square, X, RotateCcw, Copy, Sparkles, Plus, Play, Save, FolderOpen, BookOpen, Settings, FileText } from "lucide-react";
import { StableTextarea } from "../../shared/ui/stable-textarea.jsx";
import { DetailUploadZone } from "../../shared/ui/detail-upload-zone";
import ChannelPicker from "../../shared/ui/ChannelPicker.jsx";
import { CachedImage } from "../../shared/ui/cached-image.jsx";
import { ReferenceThumbTray } from "../../shared/ui/reference-thumb-tray.jsx";
import { Button } from "../../shared/ui/Button";
import { ModuleHeader } from "../../shared/ui/ModuleHeader";
import { imageSourceFromResult } from "../../shared/models.js";
import { formatMs } from "../../lib/format/index.js";

// 一键详情/主图面板视图（V60 从 src/main.jsx 迁出）。纯 JSX，无状态（提示词助手开关除外）。
// 状态与编排全部来自 detailApi（src/features/detail/detail-state.js 的 useDetailState 返回值）。
// 与图片快捷生成 / 视频 composer / 参考生图共享的件（openPreview / openContextMenu / downloadItem /
// rerunResult / copyText / beginResultImageDrag / openReferencePreview / openReferenceContextMenu /
// beginReferenceImageDrag / openUploadPreview / markDeferredFeature / toggleSelected）由 App() 下发为 props。
// COUNT_OPTIONS 为快捷生成 / 详情 / 参考三处共用，留在 App 作为 props 下发（同 V59 口径）。
// 其余六个选项常量与 MAX_DETAIL_FILES 详情独占，随视图一并迁入 detail-state.js。

export function DetailView({
  detailApi,
  events,
  models,
  config,
  countOptions,
  selectedIds,
  selectedCount,
  toggleSelected,
  openPreview,
  openContextMenu,
  rerunResult,
  downloadItem,
  copyText,
  beginResultImageDrag,
  openReferencePreview,
  openReferenceContextMenu,
  beginReferenceImageDrag,
  openUploadPreview,
  markDeferredFeature,
  onOpenPromptAssistant
}) {
  const {
    detailSettings,
    detailProductFiles,
    detailReferenceFiles,
    detailGroups,
    detailStatus,
    detailColumns,
    detailForwardSort,
    detailInfoSelection,
    detailDragScreen,
    detailModel,
    detailRatios,
    detailSizes,
    detailRunningCount,
    detailProductPreviews,
    detailReferencePreviews,
    activeDetailGroup,
    visibleDetailPrompts,
    activeEffectiveCount,
    activeDetailResults,
    detailInfoItem,
    detailProductInputRef,
    detailReferenceInputRef,
    MAX_DETAIL_FILES,
    workflowOptions,
    copywritingOptions,
    richnessOptions,
    fontStyleOptions,
    modelModeOptions,
    modelPoseOptions,
    setActiveDetailGroupId,
    setDetailColumns,
    setDetailForwardSort,
    setDetailInfoSelection,
    setIsDetailPresetOpen,
    openDetailSections,
    updateDetailSetting,
    addDetailFiles,
    removeDetailFile,
    clearDetailFiles,
    saveDetailPreset,
    createDetailPromptPlan,
    selectDetailResult,
    beginDetailScreenDrag,
    dropDetailScreen,
    endDetailScreenDrag,
    removeDetailScreen,
    toggleDetailPromptAndSync,
    uploadScreenReference,
    removeScreenReference,
    updateScreenReference,
    updateScreenPromptText,
    generateDetailPrompt,
    generateDetailGroup,
    downloadDetailGroup,
    deleteDetailGroup,
    renameDetailGroup,
    applyDetailPromptToQuickgen
  } = detailApi;

  // V215 P1：分组重命名的本地编辑态（双击组名进入，内联输入）。
  const [editingGroupId, setEditingGroupId] = useState("");
  const [editNameDraft, setEditNameDraft] = useState("");
  const [screenReferenceEditor, setScreenReferenceEditor] = useState(null);
  const [screenReferenceDraft, setScreenReferenceDraft] = useState(null);
  const [screenReferencePreview, setScreenReferencePreview] = useState("");
  const editingScreenPrompt = screenReferenceEditor && activeDetailGroup
    ? [...(activeDetailGroup.prompts || []), ...(activeDetailGroup.parkedPrompts || [])].find((prompt) => prompt.screen === screenReferenceEditor.screen)
    : null;
  const editingScreenReference = normalizeScreenReference(editingScreenPrompt?.screenReference);
  useEffect(() => {
    const file = editingScreenPrompt?.screenReference?.file;
    if (!file) { setScreenReferencePreview(""); return undefined; }
    const url = URL.createObjectURL(file);
    setScreenReferencePreview(url);
    return () => URL.revokeObjectURL(url);
  }, [editingScreenPrompt?.screenReference?.file]);

  function groupTabName(group, index) {
    return group.name || `分组 #${detailGroups.length - index}`;
  }

  function startRename(group) {
    setEditingGroupId(group.id);
    setEditNameDraft(group.name || "");
  }

  function commitRename(groupId) {
    renameDetailGroup(groupId, editNameDraft);
    setEditingGroupId("");
    setEditNameDraft("");
  }

  function cancelRename() {
    setEditingGroupId("");
    setEditNameDraft("");
  }

  function openScreenReferenceEditor(prompt) {
    setScreenReferenceDraft({ ...normalizeScreenReference(prompt.screenReference).overrides });
    setScreenReferenceEditor({ groupId: activeDetailGroup.id, screen: prompt.screen });
  }

  function saveScreenReferenceSettings() {
    if (!screenReferenceEditor || !screenReferenceDraft) return;
    updateScreenReference(screenReferenceEditor.groupId, screenReferenceEditor.screen, screenReferenceDraft);
    setScreenReferenceEditor(null);
    setScreenReferenceDraft(null);
  }

  function deleteScreenReferenceFromEditor() {
    if (!screenReferenceEditor) return;
    removeScreenReference(screenReferenceEditor.groupId, screenReferenceEditor.screen);
    setScreenReferenceDraft({ ...normalizeScreenReference().overrides });
  }

  function requestDeleteGroup(group, index) {
    if (group.prompts.some((prompt) => prompt.status === "running")) return;
    const name = groupTabName(group, index);
    if (window.confirm(`确定删除分组「${name}」吗？\n该分组内的提示词与生成结果将一并移除，且不可撤销。`)) {
      deleteDetailGroup(group.id);
    }
  }

  return (
    <section className="detailWorkbench">
      <aside className="detailInputPanel">
        <div className="detailPanelScroll">
          <DetailUploadZone
            title="产品图（包含模特图）"
            subtitle={`最多 ${MAX_DETAIL_FILES} 张，优先放主商品、细节、模特图`}
            previews={detailProductPreviews}
            count={detailProductFiles.length}
            maxCount={MAX_DETAIL_FILES}
            inputRef={detailProductInputRef}
            onPick={(event) => {
              addDetailFiles("product", event.target.files);
              event.target.value = "";
            }}
            onAddFiles={(fileList) => addDetailFiles("product", fileList)}
            onRemove={(index) => removeDetailFile("product", index)}
            onPreview={openUploadPreview}
            onAssetLibrary={() => markDeferredFeature("素材库")}
            onClear={() => clearDetailFiles("product")}
          />

          <DetailUploadZone
            title="参考图（设计风格参考）"
            subtitle={`最多 ${MAX_DETAIL_FILES} 张，只参考风格、配色、版式`}
            previews={detailReferencePreviews}
            count={detailReferenceFiles.length}
            maxCount={MAX_DETAIL_FILES}
            inputRef={detailReferenceInputRef}
            onPick={(event) => {
              addDetailFiles("reference", event.target.files);
              event.target.value = "";
            }}
            onAddFiles={(fileList) => addDetailFiles("reference", fileList)}
            onRemove={(index) => removeDetailFile("reference", index)}
            onPreview={openUploadPreview}
            onAssetLibrary={() => markDeferredFeature("素材库")}
            onClear={() => clearDetailFiles("reference")}
          />

          <div className="detailPresetRow">
            <Button size="sm" type="button" onClick={saveDetailPreset}>
              <Save size={15} />
              <span>保存预设</span>
            </Button>
            <Button size="sm" type="button" onClick={() => setIsDetailPresetOpen(true)}>
              <FolderOpen size={15} />
              <span>加载预设</span>
            </Button>
          </div>

          <div className="detailDivider" />

          <section className="detailFormSection">
            {/* 2026-09-26：在「基础参数」标题行右侧加一个紧凑圆形渠道入口。
                入口绝对定位（见 styles.css 的 .detailFormHeader / .channelPicker），
                所以不新增整行控件、不改参数区高度；渠道列表走共享 ChannelPicker。 */}
            <div className="detailFormHeader">
              <h3>基础参数</h3>
              <ChannelPicker
                model={detailSettings.model}
                modelLabel={detailModel?.label || detailSettings.model}
                channelId={detailSettings.channelId}
                routing={config.routing || config}
                onChange={(channelId) => updateDetailSetting("channelId", channelId)}
              />
            </div>
            <div className="detailParamGrid">
              <label>
                <span>工作流</span>
                <select className="ui-select" value={detailSettings.workflow} onChange={(event) => updateDetailSetting("workflow", event.target.value)}>
                  {workflowOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label>
                <span>图片模型</span>
                <select className="ui-select" value={detailSettings.model} onChange={(event) => updateDetailSetting("model", event.target.value)}>
                  {models.map((model) => <option key={model.value} value={model.value}>{model.label}</option>)}
                </select>
              </label>
              <label>
                <span>图片比例</span>
                <select className="ui-select" value={detailSettings.ratio} onChange={(event) => updateDetailSetting("ratio", event.target.value)}>
                  {detailRatios.map((ratio) => <option key={ratio} value={ratio}>{ratio}</option>)}
                </select>
              </label>
              <label>
                <span>分辨率</span>
                <select className="ui-select" value={detailSettings.imageSize} onChange={(event) => updateDetailSetting("imageSize", event.target.value)}>
                  {detailSizes.map((size) => <option key={size} value={size}>{size}</option>)}
                </select>
              </label>
              <label>
                <span>生成数量{activeDetailGroup?.kind === "manual" && ` · 有效${activeEffectiveCount}屏/预计${activeEffectiveCount}张`}</span>
                <select className="ui-select" value={detailSettings.count} onChange={(event) => updateDetailSetting("count", event.target.value)}>
                  {countOptions.map((count) => <option key={count} value={count}>{count}张</option>)}
                </select>
              </label>
              <label>
                <span>文案设置</span>
                <select className="ui-select" value={detailSettings.copywriting} onChange={(event) => updateDetailSetting("copywriting", event.target.value)}>
                  {copywritingOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label>
                <span>画面丰富</span>
                <select className="ui-select" value={detailSettings.richness} onChange={(event) => updateDetailSetting("richness", event.target.value)}>
                  {richnessOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label>
                <span>字体风格</span>
                <select className="ui-select" value={detailSettings.fontStyle} onChange={(event) => updateDetailSetting("fontStyle", event.target.value)}>
                  {fontStyleOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label>
                <span>模特设置</span>
                <select className="ui-select" value={detailSettings.modelMode} onChange={(event) => updateDetailSetting("modelMode", event.target.value)}>
                  {modelModeOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label>
                <span>模特姿势</span>
                <select className="ui-select"
                  value={detailSettings.modelPose}
                  disabled={detailSettings.modelMode !== "use-model"}
                  onChange={(event) => updateDetailSetting("modelPose", event.target.value)}
                >
                  {modelPoseOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label>
                <span>模特使用率</span>
                <select className="ui-select"
                  value={detailSettings.modelUsage}
                  disabled={detailSettings.modelMode !== "use-model"}
                  onChange={(event) => updateDetailSetting("modelUsage", event.target.value)}
                >
                  {Array.from({ length: 12 }, (_, index) => index + 1).map((count) => (
                    <option key={count} value={count}>{count}</option>
                  ))}
                </select>
              </label>
              <label>
                <span>插入反转屏</span>
                <select className="ui-select" value={detailSettings.reverseScreens} onChange={(event) => updateDetailSetting("reverseScreens", event.target.value)}>
                  {Array.from({ length: 5 }, (_, index) => index).map((count) => (
                    <option key={count} value={count}>{count}</option>
                  ))}
                </select>
              </label>
              <label>
                <span>输出语种</span>
                <input value={detailSettings.lang} onChange={(event) => updateDetailSetting("lang", event.target.value)} />
              </label>
            </div>
            <div className="detailPresetRow">
              <Button
                size="sm"
                type="button"
                title="可选设置：不选择也能正常生成，AI 会按商品图片与已填资料自主规划"
                onClick={openDetailSections}
              >
                <Settings size={15} />
                <span>选择内容板块</span>
              </Button>
            </div>
          </section>

          <div className="detailDivider" />

          <section className="detailFormSection">
            <h3>内容输入（可选）</h3>
            <label className="detailField">
              <span>产品名称</span>
              <input
                value={detailSettings.productName}
                onChange={(event) => updateDetailSetting("productName", event.target.value)}
                placeholder="例：女装假两件上衣"
              />
            </label>
            <label className="detailField">
              <span>产品特征</span>
              <textarea
                value={detailSettings.productFeature}
                onChange={(event) => updateDetailSetting("productFeature", event.target.value)}
                placeholder="产品大小，尺寸，特征信息用于锁死产品一致性（可不输入）"
              />
            </label>
            <label className="detailField">
              <span className="detailFieldTitle">
                <b>用户指令</b>
                <button type="button" onClick={onOpenPromptAssistant}>
                  <BookOpen size={13} />
                  提示词助手
                </button>
              </span>
              <textarea
                value={detailSettings.userInstruction}
                onChange={(event) => updateDetailSetting("userInstruction", event.target.value)}
                placeholder="用户指令：屏数、风格、图1/2/3 用法等"
              />
            </label>
            <label className="detailField">
              <span>卖点</span>
              <textarea
                value={detailSettings.sellingPoints}
                onChange={(event) => updateDetailSetting("sellingPoints", event.target.value)}
                placeholder="每行一个卖点，可留空"
              />
            </label>
          </section>
        </div>

        <div className="detailPanelFooter">
          <Button
            size="md"
            tone="primary"
            type="button"
            disabled={detailStatus === "planning"}
            onClick={() => void createDetailPromptPlan()}
          >
            {detailStatus === "planning" ? <Loader2 className="spin" size={16} /> : <Play size={16} />}
            <span>{detailStatus === "planning" ? "分析中..." : "生成分段提示词"}</span>
          </Button>
        </div>
      </aside>

      <section className={`detailResultBoard ${detailInfoItem ? "withInfo" : ""}`}>
        <div className="detailBoardMain">
          {detailGroups.length === 0 ? (
            <div className="detailEmpty">
              <FileText size={34} />
              <span>上传产品图后，点击「生成分段提示词」开始</span>
            </div>
          ) : (
            <>
              <div className="detailGroupTabs">
                <div>
                  {detailGroups.map((group, index) => {
                    const isActive = activeDetailGroup?.id === group.id;
                    const isEditing = editingGroupId === group.id;
                    const isRunning = group.prompts.some((prompt) => prompt.status === "running");
                    return (
                      <div
                        className={`detailGroupTab ${isActive ? "active" : ""}`}
                        key={group.id}
                      >
                        {isEditing ? (
                          <input
                            className="detailGroupRenameInput"
                            value={editNameDraft}
                            autoFocus
                            onFocus={(event) => event.target.select()}
                            onChange={(event) => setEditNameDraft(event.target.value)}
                            onBlur={() => commitRename(group.id)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") commitRename(group.id);
                              if (event.key === "Escape") cancelRename();
                            }}
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setActiveDetailGroupId(group.id);
                              setDetailInfoSelection(null);
                            }}
                            onDoubleClick={() => startRename(group)}
                            title="单击切换 · 双击重命名"
                          >
                            {groupTabName(group, index)}
                            {group.stylePack ? `·${group.stylePack.id}` : ""}
                          </button>
                        )}
                        <button
                          className="detailGroupDelete"
                          type="button"
                          title={isRunning ? "生成中暂不可删除" : "删除分组"}
                          disabled={isRunning}
                          onClick={() => requestDeleteGroup(group, index)}
                        >
                          ×
                        </button>
                      </div>
                    );
                  })}
                </div>
                <div className="detailViewControls">
                  <label>
                    <span>每行展示</span>
                    <select className="ui-select" value={detailColumns} onChange={(event) => setDetailColumns(Number(event.target.value))}>
                      {[2, 3, 4, 5, 6].map((count) => <option key={count} value={count}>{count}</option>)}
                    </select>
                  </label>
                  <button
                    className={`switchButton ${detailForwardSort ? "active" : ""}`}
                    type="button"
                    onClick={() => setDetailForwardSort((current) => !current)}
                  >
                    <span>正向排序</span>
                    <i />
                  </button>
                </div>
              </div>

              {activeDetailGroup && (
                <article className="detailGroup" key={activeDetailGroup.id}>
                  {/* V2-COUNT-MODE：固定屏数内容不足时，在批量生成前清晰展示规划冲突 */}
                  {activeDetailGroup.planningConflict && (
                    <div role="status" style={{ margin: "8px 0", padding: "8px 12px", borderRadius: 6, background: "rgba(230,160,40,0.12)", color: "var(--accent)", fontSize: 13, lineHeight: 1.5 }}>
                      {activeDetailGroup.planningConflict.message}
                    </div>
                  )}
                  <ModuleHeader
                    title={activeDetailGroup.name || activeDetailGroup.label}
                    subtitle={
                      <>{activeDetailGroup.stylePack ? `${activeDetailGroup.stylePack.id}·${activeDetailGroup.stylePack.name} · ` : ""}
                      {activeDetailGroup.params.platform}{activeDetailGroup.params.pageType} ·
                      {activeDetailGroup.params.model} · {activeDetailGroup.params.ratio} · {activeDetailGroup.params.imageSize} ·
                      已出图 {activeDetailResults.length} 屏</>
                    }
                    action={
                      <div className="detailGroupActions">
                        <Button
                          size="sm"
                          type="button"
                          onClick={() => markDeferredFeature("切换模型")}
                        >
                          <Settings size={14} />
                          <span>切换模型</span>
                        </Button>
                        <Button size="sm" type="button" onClick={() => downloadDetailGroup(activeDetailGroup)}>
                          <Download size={14} />
                          <span>下载全部</span>
                        </Button>
                        <Button size="sm" type="button" disabled={selectedCount === 0} onClick={() => downloadDetailGroup(activeDetailGroup, true)}>
                          <Download size={14} />
                          <span>下载选中</span>
                        </Button>
                        <Button
                          size="md"
                          tone="primary"
                          type="button"
                          disabled={detailRunningCount > 0 || detailStatus === "generating"}
                          onClick={() => void generateDetailGroup(activeDetailGroup.id)}
                        >
                          {detailRunningCount > 0 ? <Loader2 className="spin" size={16} /> : <Play size={16} />}
                          <span>批量生成</span>
                        </Button>
                      </div>
                    }
                  />

                  <section className="detailPromptConfirm">
                    <ModuleHeader
                      title="分段提示词确认"
                      subtitle="确认每一屏内容无误后，再点击批量生成或单屏生成。"
                      divider={false}
                    />
                    <div className="detailPromptGrid">
                      {visibleDetailPrompts.map((prompt, screenIndex) => (
                        <article
                          className={`detailPromptCard ${prompt.status} ${detailDragScreen?.screen === prompt.screen ? "dragging" : ""}`}
                          key={prompt.screen}
                          draggable
                          onDragStart={(event) => {
                            beginDetailScreenDrag(event, activeDetailGroup.id, prompt.screen);
                            event.dataTransfer.effectAllowed = "move";
                          }}
                          onDragOver={(event) => {
                            event.preventDefault();
                            event.dataTransfer.dropEffect = "move";
                          }}
                          onDragEnter={(event) => event.currentTarget.classList.add("drag-over")}
                          onDragLeave={(event) => event.currentTarget.classList.remove("drag-over")}
                          onDrop={(event) => {
                            event.currentTarget.classList.remove("drag-over");
                            dropDetailScreen(event, activeDetailGroup.id, prompt.screen);
                          }}
                          onDragEnd={(event) => {
                            event.currentTarget.classList.remove("drag-over");
                            endDetailScreenDrag();
                          }}
                        >
                          <header>
                            <label className="detailCheck">
                              <input
                                type="checkbox"
                                checked={prompt.enabled}
                                onChange={() => toggleDetailPromptAndSync(activeDetailGroup.id, prompt.screen)}
                              />
                              <span>第{screenIndex + 1}屏</span>
                            </label>
                            <small>{prompt.intervention}</small>
                            <button
                              className="detailPromptDelete"
                              type="button"
                              title="删除本分屏（不删除底层图片资产；生成中也可删除，旧结果返回后自动丢弃）"
                              aria-label={`删除第${screenIndex + 1}屏`}
                              onClick={() => removeDetailScreen(activeDetailGroup.id, prompt.screen)}
                            >
                              <X size={14} />
                            </button>
                          </header>
                          <h3>{prompt.title}</h3>
                          <p>{prompt.summary}</p>
                          {prompt.referenceStrategy && <small>{prompt.referenceStrategy}</small>}
                          <StableTextarea
                            value={prompt.text}
                            onChange={(event) => updateScreenPromptText(activeDetailGroup.id, prompt.screen, event.target.value)}
                          />
                          {activeDetailGroup.kind !== "manual" && (
                            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 6 }}>
                              <button type="button" className="detailScreenReferenceTrigger"
                                onClick={() => openScreenReferenceEditor(prompt)}
                                style={{ border: "1px solid var(--border, #d8dce3)", borderRadius: 6, padding: "5px 9px", background: "transparent", color: "var(--text-secondary, inherit)", fontSize: 12, cursor: "pointer" }}>
                                参考{prompt.screenReference?.assetRefs?.length ? " · 已设置" : ""}
                              </button>
                            </div>
                          )}
                          <div className="detailPromptActions">
                            <Button size="sm" type="button" onClick={() => void copyText(prompt.text, `第${screenIndex + 1}屏提示词已复制`)}>
                              <Copy size={14} />
                              <span>复制</span>
                            </Button>
                            <Button size="sm" type="button" onClick={() => applyDetailPromptToQuickgen(prompt)}>
                              <Sparkles size={14} />
                              <span>推送</span>
                            </Button>
                            <Button
                              size="sm"
                              type="button"
                              disabled={prompt.status === "running"}
                              onClick={() => void generateDetailPrompt(activeDetailGroup, prompt, prompt.screen)}
                            >
                              {prompt.status === "running" ? <Loader2 className="spin" size={14} /> : <Play size={14} />}
                              <span>生成</span>
                            </Button>
                          </div>
                          {(prompt.generationMs || prompt.status === "failed") && (
                            <div className="detailPromptStatus">
                              {prompt.generationMs && <span>{formatMs(prompt.generationMs)}</span>}
                              {prompt.error && <strong>{prompt.error}</strong>}
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  </section>

                  {screenReferenceEditor && editingScreenPrompt && activeDetailGroup.kind !== "manual" && (
                    <div role="dialog" aria-modal="true" aria-label="单屏视觉参考设置"
                      style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,.48)", display: "grid", placeItems: "center", padding: 20 }}>
                      <div style={{ width: "min(560px, 100%)", maxHeight: "90vh", overflow: "auto", background: "var(--panel, #fff)", color: "var(--text, #20242b)", border: "1px solid var(--border, #d8dce3)", borderRadius: 12, padding: 18, boxShadow: "0 18px 60px rgba(0,0,0,.22)" }}>
                        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                          <strong>第{screenReferenceEditor.screen}屏 · 视觉参考</strong>
                          <button type="button" aria-label="关闭" onClick={() => { setScreenReferenceEditor(null); setScreenReferenceDraft(null); }} style={{ border: 0, background: "transparent", cursor: "pointer" }}><X size={17} /></button>
                        </header>
                        <p style={{ fontSize: 12, lineHeight: 1.6, opacity: .8 }}>
                          单屏参考图只指导当前屏。勾选的维度由本屏参考图指导；未勾选的维度继续继承左侧全局参考图。
                        </p>
                        {editingScreenReference.assetRefs.length > 0 ? (
                          <div style={{ display: "flex", gap: 12, alignItems: "flex-start", margin: "12px 0" }}>
                            {screenReferencePreview ? <img src={screenReferencePreview} alt="当前屏参考图" style={{ width: 132, height: 132, objectFit: "contain", borderRadius: 8, border: "1px solid var(--border, #ddd)" }} /> : <div style={{ width: 132, height: 132, display: "grid", placeItems: "center" }}>参考图已保存</div>}
                            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                              <label style={{ cursor: "pointer", border: "1px solid var(--border, #ddd)", padding: "7px 10px", borderRadius: 6, fontSize: 12 }}>
                                替换参考图
                                <input type="file" accept="image/*" hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadScreenReference(screenReferenceEditor.groupId, screenReferenceEditor.screen, file); event.target.value = ""; }} />
                              </label>
                              <button type="button" onClick={deleteScreenReferenceFromEditor} style={{ border: "1px solid var(--border, #ddd)", background: "transparent", padding: "7px 10px", borderRadius: 6, cursor: "pointer", fontSize: 12 }}>删除参考图</button>
                            </div>
                          </div>
                        ) : (
                          <label style={{ display: "inline-flex", cursor: "pointer", border: "1px dashed var(--border, #bbb)", padding: "12px 14px", borderRadius: 8, margin: "8px 0 12px", fontSize: 13 }}>
                            上传单屏参考图
                            <input type="file" accept="image/*" hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadScreenReference(screenReferenceEditor.groupId, screenReferenceEditor.screen, file); event.target.value = ""; }} />
                          </label>
                        )}
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px 14px", margin: "10px 0 16px" }}>
                          {SCREEN_REFERENCE_DIMENSIONS.map(({ key, label }) => (
                            <label key={key} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" }}>
                              <input type="checkbox" checked={Boolean(screenReferenceDraft?.[key])} onChange={(event) => setScreenReferenceDraft((current) => ({ ...current, [key]: event.target.checked }))} />
                              <span>{label}</span>
                            </label>
                          ))}
                        </div>
                        <div style={{ fontSize: 12, lineHeight: 1.6, opacity: .75, marginBottom: 14 }}>
                          当前屏参考图默认只影响构图、排版层级和内容组织。场景、配色、整体风格与布光未勾选时，继续继承全局参考。
                        </div>
                        <footer style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                          <button type="button" onClick={() => { setScreenReferenceEditor(null); setScreenReferenceDraft(null); }} style={{ padding: "7px 13px", border: "1px solid var(--border, #ddd)", background: "transparent", borderRadius: 6, cursor: "pointer" }}>关闭</button>
                          <button type="button" onClick={saveScreenReferenceSettings} style={{ padding: "7px 13px", border: 0, background: "var(--accent, #2878d0)", color: "#fff", borderRadius: 6, cursor: "pointer" }}>保存设置</button>
                        </footer>
                      </div>
                    </div>
                  )}

                  {activeDetailResults.length > 0 && (
                    <section className="detailImageSection">
                      <ModuleHeader
                        title="生成分屏"
                        subtitle="左键点击查看信息，按住拖拽调整拼图顺序，右键打开图片操作。"
                        divider={false}
                      />
                      <div className="detailScreensGrid" style={{ "--detail-columns": detailColumns }}>
                        {activeDetailResults.map(({ prompt, result }, resultIndex) => {
                          const src = imageSourceFromResult(result.image);
                          const selected = selectedIds.has(result.id);
                          return (
                            <article
                              className={`detailScreenCard ${detailInfoSelection?.resultId === result.id ? "selected" : ""} ${detailDragScreen?.screen === prompt.screen ? "dragging" : ""}`}
                              key={result.id}
                              draggable
                              onDragStart={(event) => beginDetailScreenDrag(event, activeDetailGroup.id, prompt.screen)}
                              onDragOver={(event) => event.preventDefault()}
                              onDrop={(event) => dropDetailScreen(event, activeDetailGroup.id, prompt.screen)}
                              onDragEnd={endDetailScreenDrag}
                            >
                              <header>
                                <span>{String(resultIndex + 1).padStart(2, "0")}</span>
                                <i>⋮</i>
                              </header>
                              <button
                                className="detailScreenSelect"
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  toggleSelected(result.id);
                                }}
                                aria-label="选择分屏图片"
                              >
                                {selected ? <CheckSquare size={18} /> : <Square size={18} />}
                              </button>
                              <button
                                className="detailScreenImage"
                                type="button"
                                draggable={false}
                                onClick={() => {
                                  selectDetailResult(activeDetailGroup, prompt, result);
                                  openPreview(result);
                                }}
                                onContextMenu={(event) => openContextMenu(event, result.id)}
                              >
                                <CachedImage
                                  src={src}
                                  alt={`第${resultIndex + 1}屏结果`}
                                  draggable
                                  onDragStart={(event) => beginResultImageDrag(event, result, resultIndex)}
                                  diagnostic={{ requestId: result.requestId || result.id, endpoint: "/api/images", module: "一键详情", placement: `detail-screen-${prompt.screen}` }}
                                />
                              </button>
                              <button
                                className="detailScreenPrompt"
                                type="button"
                                onClick={() => void copyText(prompt.text, `第${resultIndex + 1}屏提示词已复制`)}
                                title={prompt.text}
                              >
                                {prompt.text}
                              </button>
                              <div className="detailReferenceTray">
                                <ReferenceThumbTray references={result.references} count={result.referenceCount} max={5} onOpen={openReferencePreview} onContextMenu={openReferenceContextMenu} onImageDragStart={beginReferenceImageDrag} />
                                <button type="button" onClick={() => markDeferredFeature("追加参考图")}>
                                  <Plus size={13} />
                                </button>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    </section>
                  )}
                </article>
              )}
            </>
          )}
        </div>

        {detailInfoItem && (
          <aside className="detailInfoPanel">
            <ModuleHeader
              title="生图信息"
              subtitle={`第${visibleDetailPrompts.findIndex((item) => item.screen === detailInfoItem.prompt.screen) + 1 || detailInfoItem.prompt.screen}屏 · ${detailInfoItem.prompt.title}`}
              action={<Button size="sm" iconOnly aria-label="关闭" type="button" onClick={() => setDetailInfoSelection(null)}>
                <X size={16} />
              </Button>}
              divider={false}
            />
            <button
              className="detailInfoPreview"
              type="button"
              onClick={() => openPreview(detailInfoItem.result)}
              onContextMenu={(event) => openContextMenu(event, detailInfoItem.result.id)}
            >
              <CachedImage
                src={imageSourceFromResult(detailInfoItem.result.image)}
                alt="详情分屏预览"
                draggable
                onDragStart={(event) => beginResultImageDrag(event, detailInfoItem.result)}
                diagnostic={{ requestId: detailInfoItem.result.requestId || detailInfoItem.result.id, endpoint: "/api/images", module: "一键详情", placement: "detail-info" }}
              />
            </button>
            <div className="detailInfoMeta">
              <span>模型</span><strong>{detailInfoItem.result.modelLabel}</strong>
              <span>尺寸</span><strong>{detailInfoItem.result.imageSize} · {detailInfoItem.result.aspectRatio}</strong>
              <span>参考图</span><strong>{detailInfoItem.result.referenceCount} 张</strong>
              <span>用时</span><strong>{detailInfoItem.result.generationMs ? formatMs(detailInfoItem.result.generationMs) : "--"}</strong>
              <span>状态</span><strong>{detailInfoItem.prompt.status === "success" ? "已完成" : detailInfoItem.prompt.status}</strong>
            </div>
            <section className="detailInfoReferences">
              <span>本张参考图</span>
              <ReferenceThumbTray references={detailInfoItem.result.references} count={detailInfoItem.result.referenceCount} max={6} onOpen={openReferencePreview} onContextMenu={openReferenceContextMenu} onImageDragStart={beginReferenceImageDrag} />
            </section>
            <label className="detailInfoPrompt">
              <span>提示词</span>
              <textarea value={detailInfoItem.prompt.text} readOnly />
            </label>
            <div className="detailInfoActions">
              <Button size="sm" type="button" onClick={() => void copyText(detailInfoItem.prompt.text, "提示词已复制")}>
                <Copy size={14} />
                <span>复制提示词</span>
              </Button>
              <Button size="sm" type="button" onClick={() => rerunResult(detailInfoItem.result, 1)}>
                <RotateCcw size={14} />
                <span>重刷</span>
              </Button>
              <Button size="sm" type="button" onClick={() => void downloadItem(detailInfoItem.result, 0)}>
                <Download size={14} />
                <span>下载</span>
              </Button>
            </div>
          </aside>
        )}

        {events.length > 0 && (
          <div className="eventPill">
            <strong>{events[0].label}</strong>
            <span>{events[0].detail}</span>
          </div>
        )}
      </section>
    </section>
  );
}
