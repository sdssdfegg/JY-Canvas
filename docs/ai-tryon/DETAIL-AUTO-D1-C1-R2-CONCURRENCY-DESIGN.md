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


---

# R1 修订补充：关闭屏障、崩溃恢复、ID 事务与 restore 协调

> 本节为 R1 修订，优先级高于本文原第 7、9、10、13、14 节中与本节不一致的描述。  
> 本修订仍为设计文档，不代表实现或测试已经完成。  
> **结论仍为 BLOCKED**：当前不能证明仓库已有跨浏览器崩溃可靠的 cleanup ledger、服务端孤儿资产枚举/回收能力，因此不能宣称孤儿资产风险已解决。

## R1.1 屏幕生命周期与关闭屏障

### 状态机

每个 `(groupId, screenId, lifecycleToken)` 具有独立生命周期：

```text
                 delete requested
       +--------------------------------+
       |                                v
   [ open ] ----------------------> [ closing ]
       ^                                |
       |                                | drain complete
       | delete/persist definitively    | + screen removal persisted
       | failed; screen still exists   v
       +--------------------------- [ closed ]
```

- **open**：允许新事务登记。
- **closing**：拒绝所有新事务；已登记事务继续按确定规则完成或回滚；屏幕仍属于业务快照，不能释放其当前有效资产。
- **closed**：屏幕删除已确认持久化，ID 已退役；旧 lifecycleToken 永久失效，任何旧回调均不得提交。

屏幕状态不能只存在于 React 组件局部状态。它必须在协调器中同步可见，并以 lifecycleToken 防止同一 screenId 被后续新屏复用时旧回调误写新屏。

### 新事务拒绝规则

每个事务在任何 await 之前，同步执行 admission：

1. 验证 group 状态为 open。
2. 验证 screen 状态为 open。
3. 记录 operationId、screen lifecycleToken、事务类型和 Promise。
4. 将事务登记到屏幕及分组 operation registry。
5. 对资产事务加入该屏 FIFO 队列。

任一状态不是 open，立即以明确错误拒绝；不得创建队列项、不得调用 upload API、不得创建服务端资产。

### 已登记但仍在队列等待的事务

屏幕转 closing 时，所有已经登记的队列项都属于 drain 集合。默认策略为**保留 FIFO 队列并执行到终态**，不静默丢弃：

- 若前置事务成功，后续已登记事务在执行前再次校验 screen 状态。
- 因屏幕已 closing，尚未开始上传的排队任务必须以 `SCREEN_CLOSING_BEFORE_START` 终止，不调用 upload API。
- 已经开始上传的任务不得仅靠 AbortController 推断服务端未创建资产，必须等待上传响应或达到有界超时。
- 排队任务终止也必须释放 operation registry 登记；不得留下永远无法 drain 的 pendingCount。

如业务选择允许 closing 前已登记的所有任务继续上传，必须保证它们的最终资产只进入可回滚暂存状态、不会提交到即将删除的屏幕。为减少不必要上传，本设计推荐上述“等待中的任务拒绝执行，已开始任务完成/回滚”的策略。

### 已开始上传的事务

上传已开始时：

1. 屏幕进入 closing，不再接纳新事务。
2. 删除流程等待正在进行的 upload Promise。
3. 上传成功返回后，必须再次验证 group open、screen open、lifecycleToken 一致。
4. 因 screen 已 closing，上传结果不得写入业务屏幕快照；新资产进入 cleanup ledger 的待清理流程。
5. 上传失败则保留原屏幕引用，无新增资产。
6. 上传结果超时且无法判断服务端是否创建资产时，记录 `upload_outcome_unknown`；该屏幕删除不得假设没有新资产。必须等待服务端按 operationId 查询结果或进入人工/后台对账状态。

### 屏幕删除顺序

屏幕删除统一采用以下顺序：

1. 同步把 screen 状态设为 closing，生成关闭 token；拒绝新事务。
2. 等待所有已登记事务 drain；队列等待任务按规则终止，已开始上传任务完成或进入可恢复的 outcome-unknown 状态。
3. 重新读取最新业务快照，确认屏幕仍存在且 lifecycleToken 匹配。
4. 构造不含目标屏的 nextSnapshot，但暂不退役 screenId。
5. 持久化 nextSnapshot。
6. 只有在持久化明确成功后，才同步更新业务 ref/React state，并将 screenId 记录为 retired、lifecycleToken 置为 closed。
7. 对被删除屏幕关联的资产执行全局客户端引用扫描，再进入服务端释放/对账流程。
8. 标记 screen closed，释放队列和 operation registry 项。

**关键约束：先持久化删除，再退役 ID。** 不允许先调用 `retireDetailScreenId` 再持久化。

### 删除持久化三种结果

| 持久化结果 | 屏幕业务状态 | screenId | 资产处理 |
|---|---|---|---|
| 明确成功 | 从最新快照移除 | 之后退役 | 之后扫描引用，绝不提前释放 |
| 明确失败且可确认旧快照仍在 | 屏幕保留；closing 回滚为 open | 不退役 | 原资产继续保留 |
| 结果不确定（写入抛错但存储状态未知） | 保持 closing，不允许新操作 | 不退役 | 不释放；读取持久化存储并按删除标记/版本核对，无法确认则 BLOCKED |

删除持久化成功但进程在更新 ID registry 前崩溃时，启动 restore 必须以持久化业务快照为权威：若屏幕已不存在，则将该 screenId 恢复为 retired；若屏幕仍存在，则不得退役。不能依赖内存中的上次状态。

### 删除失败如何恢复

只有明确证明持久化旧快照仍在、删除没有生效时，才允许 closing → open。若结果不确定，保持 closing 并显示可恢复错误；禁止为了恢复可操作性而盲目 reopen。屏幕状态和 ID registry 必须从同一持久化版本/删除事务记录重建。

## R1.2 screenId 退役事务

### ID 状态

```text
active -> delete_pending -> retired
              |
              +-- confirmed persist failure --> active
              |
              +-- uncertain persist result --> delete_pending (BLOCKED)
```

`delete_pending` 是事务状态，不是永久退役。生成新 ID 时不能复用 active、delete_pending 或 retired 集合中的 ID。

### 持久化结构要求

屏幕删除应在同一业务快照事务中持久化：

- 删除后的 groups/prompts/parkedPrompts。
- `screenDeletionTransactions[operationId]`：groupId、screenId、lifecycleToken、snapshotRevision、状态（pending/committed/aborted）、创建时间。
- ID tombstone（仅在删除提交成功后生效），或可从持久化屏幕快照确定性重建的 retired ID 记录。

若当前 storage 格式不支持原子保存业务快照和删除事务记录，必须先设计可恢复的双槽/版本化提交协议；不能假设多个 localStorage key 写入天然原子。

### 三种结果

1. **明确成功**：删除快照及 committed deletion transaction 已持久化；再更新内存并退役 ID。
2. **明确失败**：确认旧 revision 仍为 current；将事务标为 aborted，恢复 screen open，不退役 ID。
3. **结果不确定**：不退役、不 reopen；从持久化快照和 transaction journal 对账。无法确定 current revision 时 BLOCKED。

### ID Deferred 测试

- 初始：screen-7 存在，ID active，revision=R7。
- 顺序：发起删除；screen 进入 closing；暂停 persist。
- 成功分支：恢复 persist 成功；确认删除快照 R8 已落盘；随后退役 ID；最终 screen 不存在、ID retired。
- 失败分支：persist reject，并由 mock 证明当前仍是 R7；恢复 screen open，ID 仍 active。
- 不确定分支：persist reject，但 mock 不提供当前 revision；保持 closing、ID 不退役、不释放资产，结果 BLOCKED。
- 不变量：任何时刻都不允许“屏幕仍存在但 ID 已永久退役”；也不允许“屏幕已删除但旧生命周期回调能创建同 ID 屏幕”。

## R1.3 孤儿资产与进程崩溃恢复

### 两类引用不可混为一谈

**客户端业务引用**：应用持久化快照中 prompts、parkedPrompts、正在运行事务及 cleanup ledger 对 assetId 的引用。它回答“业务是否仍需要这个资产”。

**服务端 references**：资产服务端索引/关系表中的 scope、owner、groupId、screenId、assetId 等引用。它回答“服务端当前认为哪些业务对象引用该资产”。

客户端引用集合不能代替服务端 references；客户端判定无引用，也不能直接证明服务端无其他引用。反过来，服务端 references 为空也不能证明客户端尚未持久化的上传结果不会在恢复时重新引用该资产。

### 必须覆盖的崩溃窗口

| 崩溃窗口 | 客户端可见状态 | 服务端可能状态 | 恢复要求 |
|---|---|---|---|
| 上传成功，业务状态尚未持久化 | 无新业务引用 | 已创建 asset，可能无 reference | 通过 operationId 查询上传结果并登记待清理；不能遗失 assetId |
| 上传成功后浏览器崩溃 | 可能没有内存 operation | asset 已创建；客户端 journal 可能未写 | 服务端必须可按 operationId 枚举/查询未完成上传 |
| 回滚 release 失败 | 旧业务快照仍有效 | 新 asset 可能仍存在 | 持久化清理任务，后台重试 |
| cleanup ledger 写入失败 | 旧快照有效，但新 asset 无本地清理记录 | 孤儿 asset 可能存在 | 必须依赖上传前已存在的服务端 operation journal，或同步持久化协议；否则 BLOCKED |
| 页面重启 | 从业务快照和 journal 恢复 | references/asset index 在服务端 | 恢复 ledger，逐条幂等查询/释放/标记 retained |
| 服务端资产长期无人引用 | 客户端可能已丢失所有线索 | asset/index 仍存在 | 服务端定期 reconciliation 扫描和安全回收 |

### 必须新增或确认的服务端能力

当前报告核查范围中能看到资产创建、attach、release 路径，但**尚未证实**服务端具备以下能力；不得把现有 create/attach/release API 推定为具备这些能力：

1. **持久化 operation journal**：上传请求到达服务端时，先记录 operationId；asset 创建结果、assetId、scope 和状态可按 operationId 查询。
2. **幂等上传/释放**：相同 operationId 重试不创建重复资产；释放使用唯一 releaseOperationId，重复调用安全。
3. **服务端 reference 查询**：按 assetId 查询完整 references，返回引用主体和 scope。
4. **孤儿候选枚举**：分页列出超过安全保留期、无 references、无进行中 operation 的资产。
5. **安全回收协议**：服务端再次检查 references 和 operation 状态后才删除；采用 tombstone/quarantine 保留期，避免并发 attach 与 GC 竞态。
6. **结果对账**：提供 upload operation 状态（pending/succeeded/failed/unknown）和 release 状态（pending/retained/released/failed）。
7. **审计日志**：记录 assetId、scope、groupId、screenId、operationId、创建/attach/release 时间及结果。

推荐服务端回收流程：

```text
enumerate stale candidates
        |
        v
mark candidate quarantined (not deleted)
        |
        v
recheck references + active operations
        |
   +----+----+
   |         |
 referenced  no references and no active op
   |         |
 retain      wait quarantine TTL, recheck
             |
             v
          release/delete
             |
             v
       record released tombstone
```

在服务端没有完整枚举、引用复核和 operation journal 前，客户端只能管理自己已知的待清理资产，无法可靠发现浏览器崩溃造成的未知孤儿资产。因此本问题标记 **BLOCKED**，不宣称孤儿资产风险已解决。

## R1.4 cleanup ledger 可靠性

### 权威存储位置

推荐由服务端持久化 cleanup ledger 作为跨浏览器崩溃的权威记录；客户端 IndexedDB 只作为本地恢复缓存，不能作为唯一记录。localStorage 不适合承担高并发、跨标签页和崩溃恢复事务日志。

每条记录至少包括：

- operationId（唯一且幂等）。
- assetId（允许 upload outcome unknown 时为空，后续对账补齐）。
- scope。
- groupId。
- screenId。
- lifecycleToken。
- action（rollback-upload / release-old / release-deleted-screen / reconcile）。
- status：pending / retrying / retained / released / failed / outcome_unknown。
- createdAt / updatedAt / retryCount / nextRetryAt / lastError。
- releaseOperationId。
- sourceSnapshotRevision。

### 写入顺序

要避免“上传成功但 ledger 尚未写入，浏览器就崩溃”的窗口，必须采用以下服务端协议：

1. 客户端在发起上传前生成 operationId。
2. 服务端先持久化 upload operation journal（状态 pending）。
3. 服务端创建 asset 后，在同一服务端事务中把 assetId 和 succeeded 写入 journal。
4. 客户端收到响应后才尝试业务快照提交。
5. 若业务快照提交失败，客户端请求服务端把 operation 标记为 cleanup pending；服务端写入 cleanup ledger。
6. 若客户端在第 3、4、5 步之间崩溃，服务端 reconciliation 通过 upload journal 找出“上传成功但没有业务 attach/commit”的资产，转入 cleanup pending。
7. release 通过 releaseOperationId 幂等执行；服务端回报 released/retained/failed。

注意：仅在上传完成后由客户端写 IndexedDB/localStorage ledger 不能封闭浏览器崩溃窗口。必须由服务端 upload journal 兜底。

### ledger 写入失败

- 服务端 journal 写入失败：上传 API 必须失败关闭，不得继续创建 asset。
- cleanup 状态更新失败：保留原 upload journal succeeded 状态，后台 reconciler 必须能识别“未 attach/未业务提交”的过期 operation 并重新尝试登记。
- 客户端 IndexedDB 缓存写入失败：不得影响服务端权威 journal；记录本地诊断并继续从服务端恢复。
- 服务端 journal 和 cleanup ledger 都不可用：禁止执行可能产生孤儿资产的上传/替换事务，标记 BLOCKED。
- 不允许只 console.error 后继续；也不允许清除唯一 assetId 记录。

### 页面重启恢复

启动阶段先加载业务快照，再从服务端按当前用户/租户查询未完成 operation 和 cleanup tasks：

- pending/retrying：按幂等 operationId 重试或查询。
- retained：说明服务端确认仍有引用，不再重试删除；等待引用变化后的重新评估。
- released：终态，记录 tombstone，重复释放不得再执行破坏性操作。
- failed：保留错误、退避重试或转人工处理，不静默删除记录。
- outcome_unknown：先查询 operation 状态，不能直接发起新上传或 release。
- 过期但无本地业务引用的 succeeded upload：进入服务端 reconciliation，不直接从客户端猜测释放。

### 重复释放保护

releaseOperationId 必须稳定地关联同一条 cleanup ledger 任务；服务端按该 ID 幂等处理。released 是不可逆终态；retained 不是 released，也不是失败。若同一 assetId 有多个 scope references，必须按 scope 处理并由服务端确认是否仍 retained。

**当前状态：BLOCKED。** 仓库现有能力是否支持上述服务端 journal、ledger、查询、GC 与幂等协议尚未被证实。没有这些能力或等价可靠机制，不能通过本项验收。

## R1.5 restore 并发保护

### 原则

restore 是“补齐恢复所需资产字段”的协调事务，不是把旧快照整体覆盖回当前 UI。restore 开始时可读取持久化数据作为恢复候选，但不得把它当作最终写入快照。

restore 必须先登记 operationId 和目标 group/screen lifecycleToken；按目标屏进入协调器。恢复网络/服务端查询期间，用户编辑仍可即时提交。

### 与五类操作并发

| 并发操作 | 处理规则 |
|---|---|
| 修改提示词 | 用户新 baseText/prompt.text 优先；restore 只补 assetRefs/file 元数据 |
| 修改七维设置 | 用户最新 overrides 优先；restore 不回写旧 overrides |
| 替换参考图 | 同屏资产队列排序；restore 若先登记则先恢复，替换随后执行；替换先登记则 restore 重新读取替换结果并不得覆盖 |
| 删除屏幕 | screen 进入 closing 后 restore 不得提交；已开始的 restore 结果进入 cleanup/reconciliation；删除等待 restore drain |
| 删除分组 | group 进入 closing 后拒绝新的 restore；已登记 restore drain 后删除；restore 不得重建 group |

### restore 合并算法

1. 从持久化快照生成恢复候选，仅提取可恢复的资产元数据和 assetRefs。
2. 为每个目标屏记录 lifecycleToken 和 restore operationId。
3. 进行必要的服务端资产验证/下载/attach。
4. 完成后重新读取最新 `detailGroupsRef.current`。
5. 验证 group/screen 仍存在、状态仍 open、lifecycleToken 未变化。
6. 仅将恢复确认需要的资产字段合并到最新 screenReference；不得覆盖 baseText、overrides、prompt.text、用户最新选择的 assetRefs。
7. 若用户期间已替换资产，restore 候选不再自动覆盖；旧候选若无引用则进入 cleanup ledger。
8. 持久化成功后提交 ref/React。
9. 屏幕/分组已 closing 或 closed 时不得提交；恢复得到的资产进入服务端清理/对账。

若恢复逻辑无法区分“需要补回的历史资产”和“用户刚刚替换的新资产”，则该屏 restore 必须暂停并要求更强的 revision/asset generation 标识，不能按 last-write-wins 覆盖。

### Restore Deferred 测试

- 初始：持久化快照 prompt=旧文案、overrides=O1、assetRefs=[A]；当前 UI prompt=用户新文案、overrides=O2、assetRefs=[B]。
- 顺序：启动 restore R，暂停 restore asset lookup；用户修改 prompt/overrides；恢复 R。
- 预期：prompt=用户新文案、overrides=O2、assetRefs 仍为 [B]；restore 不得将 A 覆盖 B。
- 上传/替换并发：暂停 restore R；启动替换 S 并按屏级队列完成 S->C；恢复 R；R 重新读取最新状态，不得回写 A。
- 删除屏幕并发：暂停 R；请求删除屏幕并进入 closing；恢复 R；R 不得提交，恢复产生的临时资产进入 cleanup；删除 drain 后完成。
- 删除分组并发：暂停 R；请求删除分组并进入 closing；R 结束或回滚后删除才能提交；不得重新创建分组。
- 每个场景都记录 restore、upload、persist、release 调用顺序及最终引用集合。

## R1.6 新增 Deferred Mock 场景矩阵

所有测试必须使用可控 Promise gate，不得使用任意 sleep。Mock 至少提供：

- `pause(kind, operationId)`
- `waitFor(kind, operationId)`
- `resolve(kind, operationId, value)`
- `reject(kind, operationId, error)`
- `readPersistedRevision()`
- `readServerOperation(operationId)`
- `uploadLog()` / `restoreLog()` / `persistLog()` / `releaseLog()`
- `clientReferences()` / `serverReferences()` / `cleanupLedger()`

### R1-T01：队列等待任务遇到屏幕删除

- 初始：screen-1=open，assetRefs=[old]。
- 操作顺序：启动替换 A 并暂停 upload；登记替换 B，使 B 在 A 后排队；请求删除 screen-1，状态变 closing。
- 暂停点：A 的 upload；B 尚未开始。
- 恢复点：resolve A upload；A 看到 screen closing，不提交并把新资产 A 登记 cleanup；B 在执行前发现 closing，拒绝且不调用 upload。
- 最终状态：屏幕删除快照持久化成功，screen=closed，不存在 screen-1。
- 资产引用：业务快照不再引用 old/A/B；B 不存在服务端 asset；A 在服务端 ledger 为 pending/released。
- 释放记录：old 只有在服务端确认无其他 references 后释放；A 通过幂等 cleanup 释放；B 无 release。
- 不变量：closing 后等待队列项不能启动网络上传；旧生命周期不能复活屏幕。

### R1-T02：正在上传任务遇到屏幕删除

- 初始：screen-1=open，assetRefs=[old]。
- 操作顺序：启动 A；确认 upload API 已被调用并暂停服务端响应；请求删除 screen-1。
- 暂停点：upload 已开始，服务端 operation journal=pending。
- 恢复点：服务端返回 asset-A；A 检测 closing，不提交业务快照；将 A 转 cleanup pending；删除等待 A 进入可确认终态后继续。
- 最终状态：screen=closed，业务快照不含 screen-1。
- 资产引用：客户端业务引用不含 A；服务端 references 不含 A 的有效业务引用；cleanup ledger 持有 A。
- 释放记录：A 释放成功或保持 pending/retained；old 经全局 references 复核后释放。
- 不变量：已开始上传不能被当作“取消即不存在”；删除完成前必须有可恢复的上传结果记录。

### R1-T03：屏幕删除持久化成功/失败/不确定与 ID 退役

- 初始：screen-7 存在，ID active，revision=R7。
- 操作顺序：屏幕 closing、drain 完成、发起 persist。
- 暂停点：persist。
- 成功恢复：persist 返回 R8；之后更新 ref、退役 ID；最终 screen absent、ID retired。
- 失败恢复：persist reject 且 mock 确认 R7 仍为 current；screen open、ID active。
- 不确定恢复：persist reject 且无法读取 current revision；screen 保持 closing、ID 不退役、资产不释放。
- 资产引用：成功分支按 R8 的全局引用扫描；失败/不确定分支保留旧屏幕引用。
- 不变量：不允许 screen exists + ID retired；不允许 persist unknown 时提前退役或释放。

### R1-T04：restore 与提示词/七维编辑并发

- 初始：恢复候选 prompt=old、overrides=O1、assetRefs=[A]；当前 UI prompt=user-new、overrides=O2、assetRefs=[B]。
- 操作顺序：启动 restore R 并暂停 lookup；用户分别修改 prompt 和 overrides 并持久化；恢复 R。
- 最终状态：prompt=user-new、overrides=O2、assetRefs=[B]。
- 资产引用：A 不得覆盖 B；若 A 已被恢复动作临时创建，则登记 cleanup。
- 释放记录：只有 A 无任何客户端/服务端 references 后才释放；B 不释放。
- 不变量：restore 只能合并恢复所需资产字段。

### R1-T05：restore 与替换参考图并发

- 初始：当前 assetRefs=[B]，restore 候选为 A。
- 操作顺序：启动 restore 并暂停；替换事务 S 入队并提交 C；恢复 restore。
- 最终状态：assetRefs=[C]。
- 资产引用：C 保持业务引用；A/B 依全局引用判断。
- 释放记录：不得释放 C；A 仅在无引用后清理。
- 不变量：restore 不得覆盖更新的同屏资产 generation。

### R1-T06：restore 与屏幕/分组删除并发

- 初始：group-A/screen-1=open，restore R 已登记并暂停。
- 操作顺序：请求删除屏幕或分组，设置 closing；恢复 R。
- 最终状态：目标屏/分组删除成功后不存在；restore 不得重建。
- 资产引用：R 产生的临时资产不进入已删除业务对象，进入 cleanup ledger。
- 释放记录：由服务端 reference scan 决定，不能按客户端局部快照直接删。
- 不变量：closing/closed 对 restore 同样生效；删除等待已登记 restore drain。

### R1-T07：cleanup ledger 写入失败与浏览器崩溃恢复

- 初始：服务端 upload journal 已记录 operationId=A，状态 pending。
- 操作顺序：上传成功，服务端 journal 写入 asset-A；业务 persist 失败；客户端 cleanup ledger 更新失败；模拟浏览器进程退出。
- 暂停点：cleanup ledger update reject。
- 恢复点：新页面启动，向服务端查询 operationId=A；reconciler 发现 succeeded 但未 attach/commit，创建 cleanup pending。
- 最终状态：业务快照仍引用 old；服务端 cleanup ledger 有 asset-A 和 scope 元数据。
- 释放记录：releaseOperationId 幂等；成功后 status=released；重复恢复不重复破坏性释放。
- 不变量：客户端 ledger 写入失败不能丢失唯一 assetId；服务端 journal 不可用时上传必须失败关闭。

### R1-T08：服务端 retained/released/pending/failed 状态

- 初始：asset-X 被另一个有效 scope 引用；cleanup task 已登记。
- 操作顺序：执行 release，服务端返回 retained；移除最后一个有效 reference 后再次 reconcile；暂停并重试 release。
- 最终状态：第一次 retained；第二次 released；服务端 tombstone 保存 releaseOperationId。
- 资产引用：第一次 serverReferences 非空；第二次为空。
- 释放记录：第一次不得标记 released；第二次可标记 released。
- 不变量：retained、released、pending、failed 是不同状态；重复释放幂等。

## R1.7 修订后的验收阻断

本轮报告修订可把客户端屏幕/分组协调、ID 事务和 restore 合并规则定义清楚，但以下服务端能力没有经过代码或运行证据验证：

- 上传前/上传时持久化 operation journal。
- 按 operationId 查询上传结果。
- 服务端权威 cleanup ledger。
- 幂等 releaseOperationId。
- 完整 assetId references 查询。
- 孤儿候选枚举、隔离期、二次引用复核和安全 GC。
- cleanup journal/业务提交跨崩溃对账。

因此：

1. 屏幕关闭屏障、ID 退役事务和 restore 规则：设计完成，仍需实施测试验证。
2. 孤儿资产可靠发现与回收：**BLOCKED，依赖新增或确认服务端能力**。
3. cleanup ledger 跨崩溃可靠性：**BLOCKED，不能用客户端 localStorage/IndexedDB 单独替代服务端 journal**。
4. 本文所有 Deferred Mock 场景是待实现测试规格，不是已执行测试，不得报告 PASS。
5. 在服务端能力未得到证实前，不得授权把“孤儿资产风险已解决”作为验收结论。

## R1.8 本轮变更边界与停止点

本轮只修订本 Markdown 文档。未执行任何业务代码、测试代码、配置文件或工作流修改；未执行测试；不创建 PR；不合并；不开始 A/B/C/D、D1-C2 或安装包工作。修订完成后立即停止，等待项目负责人和 ChatGPT 独立审查。
