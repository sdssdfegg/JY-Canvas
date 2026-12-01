# DETAIL-AUTO-D1-C1-R2-FINAL：单屏参考图并发协调设计

> 状态：设计提案 / BLOCKED（未获编码授权）  
> 仓库：`sdssdfegg/JY-Canvas`  
> 基线分支：`fix/detail-auto-e0-react-restore-loop`  
> 基线 Commit：`2f000f34b848b1993147a1e7125d0af057e3b0c4`  
> 设计工作分支：`fix/detail-auto-d1c1-r2-final`  
> 本文性质：只读源码核查后的并发设计；不是实施报告，不代表测试通过。

## 1. 结论摘要

推荐采用**屏级 Promise 队列 + 分组关闭屏障 + 屏幕关闭屏障 + 最新状态合并 + 全局资产引用判定**。

不建议只给 `uploadScreenReference` 增加锁。上传、替换、删除参考图必须共享同一屏级队列；屏幕删除和分组删除必须关闭新任务入口并等待已登记事务；提示词和七维设置允许在上传期间继续编辑，但上传返回后必须从最新状态重新读取并只合并资产字段。

当前仍为 BLOCKED：本文只定义方案，不授权 A/B/C/D 编码，不授权 D1-C2 或安装包工作。

## 2. 基线与核查范围

本设计以指定 Commit 为唯一基线。核查入口包括：

- `src/features/detail/detail-state.js`：`uploadScreenReference`、`removeScreenReference`、`updateScreenReference`、`updateScreenPromptText`、`removeDetailScreen`、`deleteDetailGroup`、`commitDetailGroupsSnapshot`、`generateDetailPrompt`、`ensureManualGroupAndAddScreen`。
- `src/features/detail/detail-asset-persistence.mjs`：`replaceDetailScreenReferenceTransaction`、`removeDetailScreenReferenceTransaction`、`releaseDetailScreenReference`、`releaseDetailGroupAssets`、`releaseEvictedDetailGroupAssets`、`createDetailAssetActions`、`restore`、`createDetailGroupAssetSnapshot`。
- `src/features/detail/detail-screen-id.js`：`nextDetailScreenId`、`retireDetailScreenId`、`findDetailScreenLocation`、`detailScreenExists`、`updateDetailScreenById`、`pruneDeletedScreen`、`applyCountToGroup`。
- `src/features/detail/detail-group.js`：`dropDetailScreen`、`updateDetailPrompt`、`sanitizeDetailGroupsForStorage`、`loadDetailGroups`。
- `src/features/detail/detail-count-sync.js`：`applyCountSync`、`syncFromGroup`、`toggleAndSync`。
- `server/core/detail-assets.js`：`createDetailAsset`、`attachDetailAssets`、`releaseDetailAssets`、`withIndexLock`。
- `server/routes/assets.routes.js`：资产创建、attach、release 路由。
- `scripts/verify/detail-asset-persistence-check.mjs`：资产引用及释放相关验证。

说明：以上是本轮设计所依据的核查入口清单；本文没有重新运行测试，也没有进行浏览器验收。任何未在该基线确认的行为均应在实施前再次核实。

## 3. 当前竞态根因

### 3.1 上传使用过期屏幕字段

当前上传路径在异步上传前捕获提示词、参考图设置或旧资产信息。上传返回后即使重新读取外层 `detailGroupsRef.current`，若目标屏内部字段仍来自上传前捕获对象，就可能覆盖上传期间用户修改的 `baseText`、`overrides` 或 `prompt.text`。

### 3.2 资产操作没有统一顺序

上传/替换与删除参考图由不同异步事务执行。它们可能以不同完成顺序提交快照，导致用户后发起的删除被较早开始但较晚完成的上传覆盖。

### 3.3 屏幕和分组删除没有完整 drain 屏障

屏幕删除若不等待正在上传的事务，迟到回调可能尝试提交已删除屏幕。分组删除若不先关闭入口，则可能在删除过程中接纳新上传。

### 3.4 资产释放依据可能过期

仅凭操作开始时捕获的 `oldAssets` 释放不安全：同一 assetId 可能仍被活动屏、暂存屏、其他屏或未完成事务引用。

### 3.5 需要纳入的非资产修改入口

除参考图操作外，提示词修改、七维设置修改、启用状态、排序、活动/暂存屏迁移、新增屏幕、屏幕删除、分组删除和 restore 都可能影响同一业务快照。它们必须进入统一状态提交边界，不能各自直接写入陈旧快照。

## 4. 推荐协调架构

### 4.1 责任边界

建立独立的 `DetailMutationCoordinator`，至少管理：

- Group registry：`groupId -> open/closing/closed`、活动事务登记、关闭 Promise。
- Screen registry：`groupId + screenId -> open/closing/closed`、屏级资产队列、等待数。
- Operation registry：`operationId`、类型、目标、阶段、上传资产、待清理资产、最终结果。
- Asset reference service：统一引用收集、pending 引用登记、清理登记、释放前复核。

业务状态的唯一权威来源仍为 `detailGroupsRef.current`；协调器不另存一份可独立演化的业务快照。

### 4.2 屏级队列键

队列键必须是：

```js
const key = `${groupId}::${String(screenId)}`;
```

不能只使用 screenId，因为不同分组可能存在相同屏幕编号。

### 4.3 队列伪代码

以下为语义伪代码，非可直接合入的实现：

```js
function enqueueScreenAssetOperation(groupId, screenId, task) {
  // admission check + operation registration 必须在同一同步边界完成
  const group = getGroupEntry(groupId);
  if (!group || group.state !== "open") {
    return Promise.reject(new Error("DETAIL_GROUP_CLOSING"));
  }

  const screen = getOrCreateScreenEntry(groupId, screenId);
  if (screen.state !== "open") {
    return Promise.reject(new Error("DETAIL_SCREEN_CLOSING"));
  }

  const operation = registerOperation(groupId, screenId);
  screen.pendingCount += 1;

  const run = screen.tail
    .catch(() => undefined) // 前一任务失败不能毒化队列
    .then(() => task(operation));

  screen.tail = run;

  return run.finally(() => {
    screen.pendingCount -= 1;
    finishOperation(operation.operationId);
    cleanupQueueEntryIfIdle(screen);
  });
}
```

队列链对前一任务的 reject 做恢复，但当前调用者仍必须收到当前任务自身的 reject；不得吞掉业务错误。

队列 Map 只在 `pendingCount === 0`、无活动任务、无关闭等待者且没有新登记竞争时回收。登记检查和计数递增必须同步完成，避免刚创建的队列被错误清除。

### 4.4 operationId 与取消

每个资产事务必须有唯一 operationId，用于日志、上传资产登记、回滚和测试关联。建议保留取消/失效标记，但不把取消网络请求当作资产不存在的证明。上传可能已在服务端创建资产，只是响应尚未返回；因此关闭操作优先 drain，而不是粗暴取消。

## 5. 操作覆盖矩阵

| 操作 | 屏级资产队列 | 分组关闭屏障 | 屏级关闭屏障 | revision/存在性检查 |
|---|---|---|---|---|
| 上传参考图 | 是 | 是 | 是 | 是 |
| 替换参考图 | 是 | 是 | 是 | 是 |
| 删除参考图 | 是 | 是 | 是 | 是 |
| 删除分屏 | 不进入资产队列；先关闭屏入口并 drain | 是 | 关闭目标屏 | 是 |
| 提示词修改 | 否，短时原子更新 | 是 | 是 | 是 |
| 七维设置修改 | 否，短时原子更新 | 是 | 是 | 是 |
| 屏幕排序 | 否，结构修改事务 | 是 | 检查相关屏幕 | 是 |
| 活动/暂存迁移 | 否，结构修改事务 | 是 | 检查目标屏 | 是 |
| 分组删除 | 不进入普通屏队列 | 自身关闭屏障 | 关闭全部屏 | 是 |
| restore | 按目标屏协调提交；不得覆盖新编辑 | 是 | 是 | 是 |

提示词和七维设置不能排在可能持续数秒的上传网络请求后面，否则会造成编辑卡顿。它们通过短时状态原子更新立即提交；上传完成后重新读取最新数据并只更新资产字段。

### 5.1 锁/屏障顺序

固定逻辑顺序：

1. Group admission gate：检查并登记是否允许进入。
2. Screen admission gate：检查目标屏是否允许进入。
3. Screen asset queue：串行执行资产事务。
4. Snapshot commit：短时生成、持久化并提交最新快照。
5. Asset reference check：按最新全局引用集合决定释放。
6. Release API：按服务端 scope 身份释放。

分组关闭只设置 closing 并等待 operation registry，不得持有屏级执行锁等待任务。禁止出现 group-delete 持锁等待 screen-task，而 screen-task 又等待 group-delete 的循环依赖。

## 6. 最新状态合并

### 6.1 请求开始时允许捕获

可捕获：`groupId`、`screenId`、文件对象、operationId、上传必要的固定元数据、开始时间。

不得把以下字段作为上传完成后的最终写入来源：`prompt`、`prompt.text`、`screenReference.baseText`、`screenReference.overrides`、`assetRefs`、`oldAssets`。

### 6.2 上传返回后重新读取

上传返回后必须重新读取 `detailGroupsRef.current`，再通过屏幕定位函数查找目标。查找必须覆盖活动 prompts 和 parkedPrompts。

目标分组或屏幕不存在、处于 closing/closed、operation 已失效时：不得重建目标，不得提交；将刚上传资产登记为 pending cleanup 并执行回滚。

### 6.3 只合并资产字段

合并必须以最新 prompt 和最新 screenReference 为基底：

```js
const latestGroups = detailGroupsRef.current;
const location = findDetailScreenLocation(
  latestGroups, groupId, screenId
);
if (!location || !operationIsCommittable(operation)) {
  return rollbackUploadedAsset(uploadedAsset, operation);
}

const latestPrompt = location.prompt;
const latestReference = normalizeScreenReference(
  latestPrompt.screenReference
);

const nextReference = {
  ...latestReference,
  assetRefs: [uploadedAsset],
  file
};

const nextPrompt = {
  ...latestPrompt,
  screenReference: nextReference,
  text: compileScreenReferencePrompt(
    latestReference.baseText,
    nextReference
  )
};
```

必须核查 `compileScreenReferencePrompt` 是否只改变预期字段；若它会重写用户编辑字段，应调整合并策略。不得用上传开始时捕获的 prompt 或 overrides 生成 nextPrompt。

### 6.4 原子提交边界

建议把状态提交收敛到 `mutateDetailGroups(mutator)`：

1. 读取最新 ref。
2. 执行纯 mutator，生成 nextGroups。
3. 生成持久化快照。
4. 持久化成功后同步更新 `detailGroupsRef.current`。
5. 再调用 React setter。
6. 持久化失败时不提交 ref/React 状态。

如果当前 localStorage 写入边界不能保证旧快照仍然可恢复，必须先补充可验证的持久化事务策略，不能假设一次 setItem 失败就一定没有部分副作用。

### 6.5 Revision 防御

建议维护 groupRevision/screenRevision 作为防御性检查：每次成功提交后递增；删除/重建需使用新生命周期 token，避免 ID/revision 重用。revision 不是替代队列的第二套并发系统，只用于发现过期目标和异常绕过入口的写入。

## 7. 分组关闭屏障

### 7.1 状态机

- open：允许新操作。
- closing：拒绝新操作，等待已登记操作完成。
- closed：分组删除已持久化，且不存在该组活动事务。

### 7.2 删除流程

1. 在同步边界把 group 状态设为 closing。
2. 后续上传/替换/删除/编辑请求立即拒绝，不调用上传 API。
3. 快照当前活动 operation Promise。
4. 使用 allSettled 等待它们完成或回滚。
5. 重新检查 operation registry，直到确认没有活动事务。
6. 读取最新 groups，构建分组删除快照。
7. 持久化成功后更新 ref 和 React 状态。
8. 扫描全局引用并释放无引用资产。
9. 标记 closed，回收屏级队列和登记。

登记和 closing 检查不能跨 await：上传先完成登记则删除必须等待；删除先设置 closing 则上传必须被拒绝。

### 7.3 等待、超时和失败

正在上传的任务原则上等待，不直接取消，因为取消客户端请求不能证明服务端没有创建资产。必须有界等待；超时后停止分组删除并保留 closing/删除失败状态与 operationId，不能强行删除。

单个屏级任务失败时，分组删除可在该任务完成回滚且清理状态已登记后继续 drain；若资产状态无法确定或回滚失败未能可靠登记，则停止删除并保留可诊断状态。

分组删除持久化失败时，保留旧快照和资产引用，并恢复 group open；不能提前释放资产。若持久化结果不确定，必须先读取/校验实际存储快照，再决定恢复状态，不能盲目 reopen。

### 7.4 防死锁

- 关闭流程不持有屏级队列执行锁。
- 屏级任务不得等待分组删除完成。
- 所有等待均有可观测 operationId 和超时。
- finally 必须释放活动登记。
- closing 期间不允许新登记，因此 drain 集合可以收敛。

## 8. 资产引用安全

### 8.1 必须纳入的引用集合

统一扫描至少包括：

- 活动 prompts。
- parkedPrompts。
- 上传中/待提交资产。
- 已上传但尚未提交的资产。
- 正在回滚清理的资产。
- 回滚失败待重试资产。
- 其他 group/screen 可能持有的同 assetId 引用。

建议 `collectDetailAssetReferences(groups, operations, cleanupLedger)` 返回按 assetId 聚合的引用来源、scope、groupId、screenId、operationId。

### 8.2 允许释放旧资产的条件

只有同时满足以下条件才允许发起释放：

1. 新快照已持久化并提交。
2. 最新活动 prompts 不再引用该 assetId。
3. 最新 parkedPrompts 不再引用该 assetId。
4. 没有活动事务把它作为 pending/待提交资产。
5. 没有回滚或清理事务需要保留它。
6. 服务端 scope 引用身份正确。
7. 对该 assetId 的释放判断是在提交后最新状态上完成，而不是依赖上传开始时捕获的 oldAssets。

服务端如果支持同一 assetId 的多个 references，必须按具体 scope/groupId/screenId 释放，不得执行全局删除。服务端返回 retained 表示仍有其他引用，不应被当作文件删除失败。

### 8.3 活动与暂存屏

活动屏转 parkedPrompts 或从 parkedPrompts 恢复，不代表资产失去引用，不得释放。永久删除屏幕或分组后，必须同时扫描活动与暂存数据，再执行引用判定。

## 9. 失败与回滚矩阵

| 失败 | UI/状态 | 持久化 | 资产处理 | 诊断 |
|---|---|---|---|---|
| 上传失败 | 保留旧参考图 | 不变 | 无新引用 | 记录 operationId、错误 |
| 快照构建失败 | 保留旧状态 | 不变 | 回滚新资产 | 记录构建阶段 |
| localStorage 持久化失败 | 保留旧 UI/引用 | 旧快照必须可恢复 | 不释放旧资产；回滚新资产 | 记录存储错误及快照版本 |
| 新资产回滚释放失败 | 保留旧状态 | 旧快照 | 新资产进入待清理登记 | 保留 assetId、重试次数、错误 |
| 旧资产释放失败 | 新参考图继续生效 | 新快照 | 旧资产进入待清理登记；不回滚新引用 | 记录旧 assetId 和 scope |
| 分组删除失败 | 原分组恢复或保持明确 closing 错误态 | 旧快照保留 | 不提前释放 | 记录失败阶段及恢复结果 |
| 关闭期间屏级任务失败 | 任务错误可见；分组等待其他事务 | 失败任务不提交 | 回滚并登记；状态不确定则阻止删除 | 记录 operationId |

### 9.1 清理登记

建议 cleanup ledger 字段：

- operationId
- assetId
- scope/groupId/screenId
- createdAt
- retryCount
- lastError
- status（pending/retrying/retained/released）

清理失败不能只写 console 后丢弃 assetId。还需决定登记是否持久化、页面重启如何恢复、登记本身写入失败时如何补偿。若无可靠恢复机制，不能宣称孤儿资产问题已彻底解决。

## 10. 可控延迟 Mock 测试

### 10.1 Mock 要求

Deferred Mock 必须能暂停/恢复 upload、release、persist；每次调用记录 operationId、参数和顺序，并可 resolve/reject。测试用事件门闩，不用任意 sleep。

建议接口：`pause(id)`、`resolve(id, value)`、`reject(id, error)`、`waitFor(id)`、`uploadLog()`、`releaseLog()`、`persistLog()`、`cleanupLedger()`。

### 10.2 M01 上传中修改提示词

- 初始：screen-1 baseText=旧文本，assetRefs=[old]，overrides=O1。
- 顺序：启动上传 A；暂停 upload；更新 baseText=新文本并持久化；恢复上传；返回 asset-A；上传事务重新读最新状态，只合并资产字段。
- 最终：baseText=新文本，overrides=O1，assetRefs=[A]。
- 上传记录：A 一次。
- 释放：old 仅在全局无引用时释放。
- 不变量：上传不覆盖最新提示词。

### 10.3 M02 上传中修改七维设置

- 初始：overrides=O1，assetRefs=[old]。
- 顺序：启动 A 并暂停；更新 overrides=O2 并持久化；恢复 A；从最新状态合并 asset-A。
- 最终：overrides=O2，assetRefs=[A]。
- 上传记录：A 一次。
- 释放：old 仅在无其他引用时释放。
- 不变量：上传不覆盖最新 overrides。

### 10.4 M03 上传中删除屏幕

- 初始：screen-1 存在，引用 old。
- 顺序：A 登记并暂停；请求删除 screen-1；屏入口 closing；删除等待 A；恢复 A；A 完成提交或回滚；删除重新读最新状态、永久移除屏幕、持久化、退役 ID。
- 最终：screen-1 不存在且不能被迟到回调重建。
- 上传记录：A 一次。
- 释放：old/A 逐一按全局引用扫描决定。
- 不变量：已删除屏幕不能接收迟到提交。

### 10.5 M04 同屏两次并发替换

- 初始：assetRefs=[old]。
- 顺序：A 入队并暂停；B 入队等待；恢复 A，A 提交 A；B 随后上传并提交 B；提交后扫描 A。
- 最终：assetRefs=[B]。
- 上传记录：A、B 各一次。
- 释放：old 和 A 仅在不再被任何引用时释放。
- 不变量：同屏资产提交串行、顺序确定。

### 10.6 M05 替换与删除参考图竞争

- 初始：assetRefs=[old]。
- 顺序：替换 A 先入队并暂停；删除请求排在其后；恢复 A，A 提交；删除随后重新读取最新状态并提交空引用。
- 最终：assetRefs=[]。
- 上传记录：A 一次。
- 释放：old、A 均按全局引用扫描决定。
- 不变量：替换与删除按队列顺序执行，不互相覆盖。

### 10.7 M06 上传与分组删除竞争

- 初始：group-A 存在，screen-1 存在。
- 顺序：A 登记并暂停；删除 group-A 将状态设 closing；新上传 B 到达并被拒绝；恢复 A；A 完成提交或回滚；删除 drain 后重新读取快照并删除分组。
- 最终：group-A 不存在，活动事务为零。
- 上传记录：A 一次，B 零次。
- 释放：只释放删除后无有效引用的资产。
- 不变量：分组删除完成后不存在该组活动上传。

### 10.8 M07 持久化失败后回滚清理失败

- 初始：assetRefs=[old]。
- 顺序：A 上传成功；暂停 persist；persist reject；保留旧快照；release(A) reject；写入 cleanup ledger；后续重试成功。
- 最终快照：assetRefs=[old]。
- 上传记录：A 一次。
- 释放记录：A 首次失败，随后重试；old 不释放。
- 不变量：旧引用不丢失，清理失败可诊断。

### 10.9 M08 旧资产仍被其他屏引用

- 初始：测试夹具构造 screen-1 和 screen-2 均有效引用同一 assetId（若生产服务端不允许该引用形态，则在引用扫描单元测试中构造，不伪造服务端支持）。
- 顺序：screen-1 替换为 new；提交后扫描全局引用；发现 screen-2 仍引用 shared。
- 最终：screen-1->new，screen-2->shared。
- 上传记录：new 一次。
- 释放记录：不得执行会破坏 screen-2 引用的全局释放；服务端共享引用行为需独立集成验证。
- 不变量：仍被有效引用的 assetId 不能释放。

### 10.10 M09 分组关闭时新上传请求进入

- 初始：group-A=open，无活动事务。
- 顺序：删除请求同步设 closing；新上传 B 到达；admission gate 拒绝；B 不登记且不调用 upload API；原有事务 drain 后删除继续。
- 最终：group-A 删除完成；B 未创建资产。
- 上传记录：B 零次。
- 释放记录：仅释放删除后无引用资产。
- 不变量：closing 后不能接纳新事务。

## 11. 设计方案比较

| 维度 | 方案一：屏级 Promise 队列 + 分组关闭屏障 | 方案二：版本/CAS + 活动事务登记 + 引用扫描 |
|---|---|---|
| 同屏资产操作 | FIFO，结果顺序明确 | 冲突后重试 |
| 替换/删除竞态 | 共享队列即可排序 | 需 CAS、重试及删除屏障 |
| 分组删除 | closing 后 drain | 仍需 closing 和登记 |
| 普通编辑 | 可即时短时提交 | 需完整 revision 管理 |
| 实现复杂度 | 中 | 高 |
| 维护成本 | 中 | 高 |
| 主要风险 | 入口漏接、队列生命周期 | CAS 重试、版本漏递增、释放竞态 |
| 适合当前代码形态 | 较适合 | 改造范围更大 |

**唯一推荐：方案一为主。** revision 只作防御性检查，不再建立另一套并行事务协调系统。理由是当前需要优先解决同屏资产操作顺序、屏幕/分组删除 drain 和最新状态合并；队列模型更容易用 Deferred Mock 精确验证。普通编辑不进入长队列，以免 UI 卡顿。

## 12. 函数级改造映射

| 入口 | 后续改造要求 |
|---|---|
| `uploadScreenReference` | 屏级队列；上传后重新读最新 prompt，只合并资产字段 |
| `removeScreenReference` | 与上传共用屏级队列 |
| `updateScreenReference` | 通过原子状态入口更新 overrides |
| `updateScreenPromptText` | 通过原子状态入口更新 baseText |
| `updateDetailPrompt` | 不得绕开最新 ref 提交 |
| `removeDetailScreen` | 关闭屏入口、drain、永久删除、ID 退役 |
| `deleteDetailGroup` | closing、拒绝新任务、drain、持久化删除 |
| `dropDetailScreen` | 结构修改入口，保持 ID/引用语义 |
| `applyCountSync` / `toggleAndSync` | 统一处理活动/暂存迁移与启用状态 |
| `ensureManualGroupAndAddScreen` | 结构修改入口 |
| `commitDetailGroupsSnapshot` | 统一持久化和 ref/React 提交边界 |
| `releaseDetailScreenReference` | 释放前全局引用复核 |
| `releaseDetailGroupAssets` | 同时扫描活动和暂存屏 |
| `replaceDetailScreenReferenceTransaction` | 不使用过期 prompt 构造快照 |
| `removeDetailScreenReferenceTransaction` | 由协调器队列调用 |
| `detailAssetActions.restore` | 防止 restore 覆盖恢复期间的新编辑 |

## 13. 系统不变量

必须作为硬性验收：

1. 一个屏幕不能同时提交两个互相覆盖的资产替换事务。
2. 上传完成不能覆盖上传期间用户最新提示词和七维设置。
3. 已删除屏幕不能接收迟到上传提交。
4. 分组删除完成后不能再有该组活动上传事务。
5. 仍被有效引用的 assetId 不能被释放。
6. 持久化失败不能导致旧引用先丢失。
7. 事务失败不能阻塞同屏后续任务。
8. 任何失败清理都必须可诊断，不能静默遗失 assetId。
9. 活动/暂存迁移不能误退役 screenId。
10. closing 后不能登记新事务。
11. 队列回收不能删除仍有等待者的队列项。
12. 服务端 retained 不能误判为释放失败。
13. 分组删除持久化失败必须恢复或明确保留 closing 状态。
14. React Effect 不能成为业务 ref 更新的唯一保障。

## 14. 未解决问题与风险

- **清理登记持久化**：需决定运行时、localStorage 或服务端登记；必须说明页面关闭后如何恢复，以及登记写入失败如何处理。
- **孤儿资产枚举**：当前设计不能证明服务端已有完整孤儿资产枚举/回收接口；如无此能力，应作为后续独立风险。
- **restore 竞态**：恢复资产期间用户可能编辑同屏，必须纳入状态协调。
- **revision 权威性**：需定义递增时机、持久化失败语义、恢复初始化和删除重建 token。
- **关闭超时**：超时后不得强行删除；需要明确可恢复状态和用户反馈。
- **服务端共享引用**：必须尊重真实 scope/groupId/screenId 校验，不可假设任意跨屏共享引用均被支持。
- **持久化原子性**：必须验证 localStorage 写入失败时实际存储内容，不能仅凭异常推断状态。

## 15. 建议实施顺序（不构成授权）

1. 独立实现协调器、operation registry 和纯单元测试。
2. 建立统一 `mutateDetailGroups` 状态提交边界。
3. 接入上传、替换、删除参考图及 pending cleanup。
4. 接入屏幕关闭和分组关闭 drain。
5. 接入活动/暂存屏迁移与 restore。
6. 实现统一资产引用扫描和清理登记恢复。
7. 完成 M01–M09 与全部不变量测试。
8. 在重新审查测试证据后，再决定是否授权原 A/B/C/D 任务。

## 16. 状态与边界

- 本文是设计提案，不是代码实施或验收报告。
- 未执行 A/B/C/D 编码。
- 未执行本设计对应的测试或浏览器验收。
- 不修改 main、基线分支或 R1 分支。
- 不创建 PR，不合并。
- D1-C2 和安装包工作继续禁止。
- 任何后续实施必须等待项目负责人和 ChatGPT 的正式书面授权及新的完整任务书。
