# JY-Canvas · SERVER-CAPABILITY-AUDIT-R0-FULL

**审计结论：BLOCKED · 不具备启动完整客户端素材事务协调器正式编码的前置条件**

## 1. 报告基本信息

| 项目 | 值 |
|---|---|
| 仓库 | `sdssdfegg/JY-Canvas` |
| 分支 | `fix/detail-auto-d1c1-r2-final` |
| 指定基线 Commit | `9ae6ad132a317c7297b735b778e794ae54c615bd` |
| 审计性质 | READ-ONLY 源码证据核查 |
| 报告文件 | `docs/ai-tryon/SERVER-CAPABILITY-AUDIT-R0-FULL.md` |
| 报告提交 | 本文档单独提交；不包含业务代码、测试、配置或工作流 |
| 运行测试/真实操作 | 未运行测试；未执行真实上传、挂载、释放、删除或 GC |

审计开始前两次读取远端分支引用，HEAD 均为指定 Commit；该 Commit 的父提交为 `7bae4bb53d025b3111643099a39468c5f932de9f`。审计未切换基线。

### 审计范围

本次逐行核查素材核心实现及其直接调用链：

- `server/core/detail-assets.js`
- `server/core/app-paths.js`
- `server/core/uploads.js`
- `server/routes/assets.routes.js`
- `server/routes/detail.routes.js`
- `server/app.js`
- `src/features/detail/detail-asset-persistence.mjs`
- `src/features/detail/detail-state.js`
- `src/features/detail/detail-group.js`
- `src/features/detail/detail-screen-id.js`
- `src/shared/app-defaults.js`
- `src/lib/storage/json-storage.js`
- `src/features/storage/storage-store.js`

同时检查了该 Commit 的仓库文件树，以确认服务端素材核心文件和路由分布。

### 未检查范围与限制

- 未连接正在运行的用户服务端或生产数据目录；未读取真实 `data/detail-assets/index.json`。
- 未检查服务器操作系统、磁盘/文件系统断电语义、备份策略、部署拓扑或多实例部署配置。
- 未执行故障注入、并发压测、进程终止、浏览器崩溃或恢复测试。
- 未检查中转站或外部 API 的服务端实现；本报告只讨论 JY-Canvas 仓库中可见的服务端。
- “未具备”表示指定 Commit 的已检查实现中没有相应协议/机制；不能据此推断用户运行环境中不存在仓库外的运维脚本或基础设施。

以下将**源码事实**、**审计判断**和**建议**分开表述。行号均以指定 Commit 的文件行号为准。

---

## 2. 七项能力缺口源码证据

### 2.1 Upload Operation Journal

**结论：未具备。**

**源码事实**

- `server/core/detail-assets.js:101-145`：`createDetailAsset(file, options)` 校验 role/scope/MIME/Buffer/大小，生成 UUID，写入素材文件，再把素材记录写入 `index.json`，最后返回 `publicAsset(record)`。
- `server/routes/assets.routes.js:55-77`：`POST /api/detail-assets` 循环调用 `createDetailAsset`，成功返回 `{ ok: true, assets: created }`；异常时尝试释放本次已创建的 assetId，然后返回 HTTP 400。
- `server/routes/detail.routes.js:51-68`：`POST /api/detail-prompts` 为请求内每个文件创建 draft 素材，并把 assetId 放入请求局部变量 `stagedAssetIds`。
- `server/core/detail-assets.js:16-23` 的 `indexLock` 是模块内 Promise 队列，只协调同一 Node.js 进程中的索引读改写，不是操作日志。

**当前具备**

- 素材记录包含 assetId、role、scope、groupId、screenId、mimeType、size、createdAt、name、filename、references。
- 上传成功的同步 HTTP 响应会返回 assetId 和素材元数据。
- 上传过程中索引写入失败时，代码会尽力删除刚写入的文件（`detail-assets.js:132-143`）。

**不具备**

- 没有以 operationId 为主键的上传操作记录、状态机、状态查询接口或持久化请求日志。
- 没有区分 received / writing / indexed / committed / failed / unknown 等上传操作状态。
- 客户端超时或浏览器崩溃后，不能通过 operationId 向服务端查询该次上传最终结果。
- `createdAt` 是素材创建时间，不是上传操作日志；generation log 也不是素材事务 journal。

**缺失判断的直接证据**

素材创建函数直接执行文件写入和索引写入后返回，没有创建或更新 operation 记录（`detail-assets.js:114-145`）；对应上传路由只返回本次创建结果，没有 operationId 或状态查询路由（`assets.routes.js:55-77`）。已检查的素材核心文件和素材路由中没有 journal 存储/查询调用链。

**失败窗口**

文件写入完成、索引写入完成、响应发出这几个时点之间，客户端可能超时或进程退出。服务端没有持久操作记录来区分“未创建”“已创建但响应丢失”或“索引提交结果不确定”。

### 2.2 Business Commit Confirmation

**结论：未具备。**

**源码事实**

- `server/core/detail-assets.js:118-130`：创建记录时即初始化 `references`，其中包含创建时指定的 scope/groupId/screenId。
- `server/core/detail-assets.js:147-185`：`attachDetailAssets` 在索引中追加引用并写回索引。
- `server/routes/detail.routes.js:123-138`：一键详情服务端把素材挂载到 group scope，构造 `group.assetRefs`，释放 draft 引用，然后返回 `{ ok: true, group, planning }`。
- `src/features/detail/detail-state.js:444-453`：客户端收到响应后构造 group 快照，更新 React state/ref；持久化通过另一个 React Effect 完成（见第 6 节）。
- `src/features/detail/detail-state.js:814-840`：单屏上传成功后，客户端先把新 asset 放入候选快照，写入 localStorage，成功后才更新内存状态并释放旧素材。

**当前具备**

- 服务端有“素材引用挂载”动作：把 scope/groupId/screenId 写进素材索引。
- 客户端单屏替换有“本地快照先持久化、再发布到 React state、再释放旧引用”的局部流程。
- 一键详情请求成功时，服务端返回带 assetRefs 的 group 对象。

**不具备**

- 服务端没有收到或确认客户端业务快照已持久化的提交协议。
- 服务端无法判断 group 是否已经被客户端保存到 `DETAIL_GROUPS_KEY`。
- 素材索引中的 group/screen 引用是素材引用标签，不是服务端权威业务对象/业务快照提交凭据。
- 一键详情的 `res.json` 成功不等于客户端 localStorage 已完成持久化。

**缺失判断的直接证据**

`POST /api/detail-prompts` 在服务端 attach 与 draft release 后直接响应，没有后续业务 commit token/ack（`detail.routes.js:123-138`）。客户端收到响应后才更新 group state，通用持久化在 Effect 中发生（`detail-state.js:444-453, 257-260`）。单屏事务也是客户端自行把快照写入 localStorage，不存在服务端 commit 接口（`detail-state.js:814-840`）。

### 2.3 Asset Reference Query

**结论：部分具备（仅单素材读取时暴露一个代表性引用；不具备完整引用查询）。**

**源码事实**

- `server/core/detail-assets.js:79-99`：`publicAsset(record)` 从 `record.references` 中挑选一个引用用于 API 输出；不会返回完整 references 数组。
- `server/core/detail-assets.js:237-251`：`getDetailAssetRecord(assetId, options)` 按 assetId 查索引；对 screen-reference 校验 groupId/screenId；检查文件存在后返回 `{ asset, filePath }`。
- `server/routes/assets.routes.js:111-125`：`GET /api/detail-assets/:assetId` 读取素材并流式返回文件字节。
- `server/routes/assets.routes.js:79-93`：attach 路由返回 `assets`，其元素仍是 `publicAsset` 结构。

**当前具备**

- 可以按已知 assetId 获取一个素材文件。
- attach 接口可返回素材的公开元数据。
- 索引内部确实保存 references 数组。

**不具备**

- 没有列出某个 assetId 全部 references 的 API。
- 没有按 groupId/screenId 查询引用集合的 API。
- 对外 `publicAsset` 仅返回一个被选择的 scope/group/screen 元组，不能据此重建完整引用集合。
- 没有服务端对客户端 active/parked prompts、草稿和待提交引用做交叉核验的机制。

**缺失判断的直接证据**

`publicAsset` 明确只选择单个 reference 并输出单值字段（`detail-assets.js:79-99`）；唯一 GET 路由是按 assetId 读取文件流（`assets.routes.js:111-125`），没有 collection/list/reference-query 路由。索引完整 references 仅在服务端内部读写。

### 2.4 Idempotent Release

**结论：部分具备（请求内去重和“非最后引用”情况下的状态性重复调用；不具备可安全重试的持久化幂等协议）。**

**源码事实**

- `server/core/detail-assets.js:188-195`：`releaseDetailAssets(assetIds, options)` 将 assetIds 做 `new Set` 去重；scope 必须为 draft/group/screen；非 draft 要求 groupId，screen 要求 screenId。
- `detail-assets.js:198-224`：在 `withIndexLock` 内读取索引，逐个要求 asset 记录存在；校验 screen-reference 身份；删除匹配 scope/groupId/screenId 的引用；引用数组空时删除索引记录，否则放入 retained；最后写索引。
- `detail-assets.js:225-235`：索引写回之后才逐个 unlink 文件；ENOENT 被忽略，其他 unlink 错误收集后抛出 `detail_asset_file_cleanup_failed`。
- `server/routes/assets.routes.js:95-109`：释放路由返回 `{ ok: true, deleted, retained }`；任何异常返回 HTTP 400。

**当前具备**

- 单次请求的 assetId 去重。
- 同一进程内索引读改写通过 Promise 队列串行化。
- 重复释放一个仍有其他 scope 引用的素材时，第一次移除目标引用后保留记录；第二次请求仍能找到记录，通常返回 retained（目标引用已不存在）。
- 文件已不存在时 unlink 的 ENOENT 被视为清理完成。

**不具备**

- 没有 release operationId、释放操作记录、结果查询或持久化幂等键。
- 若第一次释放是最后一个引用，索引记录先被删除；重复请求会在记录查找处抛出 `detail_asset_not_found`，返回 HTTP 400，而不是返回第一次的成功结果。
- 没有跨进程锁；模块级 Promise 锁只作用于单进程。
- 没有服务端持久 cleanup ledger 来记录索引已删除但文件 unlink 失败的工作。
- 没有办法在调用方超时后查询第一次释放到底完成到哪一步。

**重复调用及崩溃窗口**

1. 请求内重复 assetId：被 Set 去重，属于单次请求输入规范化。
2. 跨请求重复释放、但素材仍被其他引用保留：目标引用被再次过滤，通常返回 retained；这不是操作结果幂等记录。
3. 跨请求重复释放、第一次已删掉最后引用：第二次查不到索引记录，返回 400。
4. 索引写回成功后、unlink 前进程崩溃：索引已无素材记录，文件残留；没有账本可恢复。
5. unlink 失败：索引记录已经删除，函数抛错；调用方重试时会遇到 asset not found，无法通过同一释放 API 重新定位残留文件。

因此，不能把单次请求去重或局部状态上的重复调用效果称为“持久化幂等”。

### 2.5 Server Cleanup Ledger

**结论：未具备。**

**源码事实**

- `server/core/detail-assets.js:188-235`：释放过程仅在函数局部变量 `removed`、`retained`、`cleanupErrors` 中记录当前请求结果。
- `server/core/detail-assets.js:67-77`：唯一持久写入为素材索引文件的临时文件 + rename。
- `server/core/app-paths.js:63-65`：定义 `data/detail-assets` 目录和 `index.json` 路径；没有定义 cleanup ledger 路径。
- `server/routes/assets.routes.js:95-109`：路由将当前释放函数结果直接返回，没有持久化任务 ID 或 retry 状态。

**当前具备**

- 释放函数内存中能统计本次删除、保留和清理错误。
- 单次 unlink 错误会让当前请求失败。

**不具备**

- 没有 cleanup ledger 文件/数据库表/任务队列。
- 没有待清理、重试次数、最后错误、下次重试时间、已完成状态等持久字段。
- 服务重启后没有恢复待清理任务的入口。
- 不能审计某个释放请求是否执行过、是否重试过或最终完成。

**缺失判断的直接证据**

索引写入路径只涉及 `index.json`（`detail-assets.js:67-77`），清理错误只进入函数局部数组并抛出通用错误（`detail-assets.js:225-235`）；应用启动链没有素材 cleanup recovery（`server/index.js` 只显式启动换装任务恢复，`server/index.js:1-23`）。本审计范围内未发现素材清理账本的持久化读写或启动恢复调用链。

### 2.6 Orphan Enumeration / Safe GC

**结论：未具备。**

**源码事实**

- `server/core/detail-assets.js:54-65`：`readIndex()` 只读取索引；索引不存在时返回空索引。
- `detail-assets.js:67-77`：`writeIndex()` 原子替换索引文件。
- `detail-assets.js:132-143`：创建素材时先写素材文件，再写索引；索引写入失败时尽力 unlink 文件。
- `detail-assets.js:216-230`：释放时先从索引删除记录并写索引，随后 unlink 文件。
- `server/core/app-paths.js:63-65`：素材目录及索引文件路径。

**当前具备**

- 单个 assetId 的路径由服务端 UUID 和允许的扩展名构造。
- 释放最后一个引用时会尝试删除对应文件。
- 索引更新使用临时文件写入后 rename，降低索引文件被半写入的风险。

**不具备**

- 没有扫描素材目录并与索引双向比对的枚举接口/维护任务。
- 没有 orphan quarantine、宽限期、GC dry-run、删除审计或安全删除策略。
- 没有对“文件存在但索引无记录”或“索引有记录但文件缺失”进行周期性检测和恢复。
- 没有对释放索引提交后 unlink 失败的残留文件进行可恢复登记。
- 没有跨进程文件锁或目录级事务。

**缺失判断的直接证据**

素材核心模块只提供 create/attach/release/get/read 函数，没有 list/enumerate/reconcile/GC 函数（`detail-assets.js:101-259`）；目录路径仅被定义为资产目录和 index.json（`app-paths.js:63-65`）。创建和释放均存在文件与索引分步写入窗口（`detail-assets.js:132-143, 216-230`），而没有扫描补偿链路。

### 2.7 Dual-slot / Versioned Business Snapshot

**结论：未具备（有单键 JSON 快照和索引原子替换，但没有双槽/版本化快照恢复协议）。**

**源码事实**

- `src/shared/app-defaults.js:1-3, 24`：`STORAGE_PREFIX` 默认 `jingyin-internal`；`DETAIL_GROUPS_KEY = <prefix>-detail-groups-v1`。
- `src/lib/storage/json-storage.js:1-29`：`readJsonStorage` 读单个 localStorage key 并 JSON.parse；`writeJsonStorage` 直接 setItem，吞异常返回 false；`writeJsonStorageDetailed` 直接 setItem，返回 `{ok,error}`。
- `src/features/detail/detail-group.js:357-395`：`sanitizeDetailGroupsForStorage` 按白名单清理 group 字段，最多保留 20 个。
- `detail-group.js:397-420`：`loadDetailGroups` 从单个 `DETAIL_GROUPS_KEY` 读取数组并规范化。
- `src/features/detail/detail-state.js:184-193`：`commitDetailGroupsSnapshot` 先调用 `writeJsonStorageDetailed`；成功后更新 ref 和 React state。
- `detail-state.js:257-271`：另一个 Effect 在 state 变化后把快照写回同一个 key；该路径使用吞异常的 `writeJsonStorage`。
- `detail-state.js:772-778`：删除屏时先调用 `pruneDeletedScreen`，然后尝试持久化快照；失败则返回 false。
- `src/features/detail/detail-screen-id.js:20-43`：`retireDetailScreenId` 写入独立 ID 计数器；`pruneDeletedScreen` 在构造删除快照之前立即调用 retire。
- `src/features/detail/detail-asset-persistence.mjs:182-245`：restore 异步读取服务端素材文件，完成后把恢复的文件写入当前 state。

**当前具备**

- 单个 localStorage key 的 JSON 快照持久化。
- 单屏替换/删除引用的专用流程会先尝试写快照；写入失败时不发布该次候选快照。
- `writeJsonStorageDetailed` 可向调用方返回本次 setItem 异常。
- screenId 使用单独计数器，删除时尝试抬高计数器以避免重用。

**不具备**

- 没有 A/B 双槽、代次号、校验和、提交指针或旧版本回退机制。
- 没有快照写入日志、版本迁移日志或启动时选择最近有效快照的恢复协议。
- localStorage 不是服务端权威业务账本，也不能证明服务器引用与业务快照一致。
- 通用 state Effect 的写入错误被吞掉；不能据此确认每次状态更新都持久化成功。
- screenId retire 在删除快照写入之前执行；如果快照写入失败，屏仍在当前业务状态中，但 ID 计数器已前移。
- restore 先从某一时刻的 `groupsRef.current` 读取分组并异步恢复素材，完成后只检查 cancelled；随后对当前 state 按 groupId 覆盖 prompts/parkedPrompts，可能用旧快照覆盖异步期间用户修改的提示词、七维设置或同屏引用状态。

**缺失判断的直接证据**

单键读写实现在 `json-storage.js:1-29`；唯一业务 key 定义在 `app-defaults.js:24`；没有双槽或代次恢复逻辑。screenId 退役先于快照提交（`detail-state.js:776-777` 与 `detail-screen-id.js:33-43`）。restore 的异步回写只在末尾检查取消标志，并按 groupId 回写整个 prompts/parkedPrompts（`detail-asset-persistence.mjs:182-245`）。

---

## 3. 已有服务端接口及真实行为

路由由 `server/app.js:27-45` 导入注册，`registerAssetsRoutes(app)` 和 `registerDetailRoutes(app)` 分别注册素材与一键详情路由。

### 3.1 `POST /api/detail-assets`

- **位置：** `server/routes/assets.routes.js:55-77`
- **核心函数：** `createDetailAsset`（`server/core/detail-assets.js:101-145`）；失败清理时调用 `releaseDetailAssets`。
- **请求：** multipart，字段 `file`（最多 12 个）；文本字段 `role`、`scope`（默认 draft）、`groupId`、`screenId`。
- **返回：** 成功 `{ ok: true, assets: [...] }`；失败 HTTP 400 + `{ ok:false, message }`。
- **实际影响：** 每个文件先写入 `data/detail-assets/<uuid>.<ext>`，再在 `index.json` 中新增一条素材记录，初始 references 就包含传入 scope/group/screen。
- **错误行为：** 本请求部分文件已创建后，后续创建失败，路由会尝试对已创建 assetIds 执行 release；清理异常被 catch 忽略，最终仍返回原始上传错误。
- **限制：** 无 operationId；请求超时后没有状态查询。上传数组不是跨文件事务。

### 3.2 `POST /api/detail-assets/attach`

- **位置：** `assets.routes.js:79-93`
- **核心函数：** `attachDetailAssets`（`detail-assets.js:147-185`）。
- **请求：** JSON `assetIds`、`scope`（默认 group）、`groupId`、`screenId`。
- **返回：** 成功 `{ ok:true, assets }`；失败 HTTP 400。
- **实际影响：** 对 assetIds 去重、校验记录和文件存在性，追加一个唯一 scope/groupId/screenId 引用，再写回索引。screen-reference 必须保持原 groupId/screenId 身份；普通素材不能挂到 screen scope。
- **限制：** 该接口是引用挂载，不是业务提交确认；返回公开素材结构不包含完整 references。

### 3.3 `POST /api/detail-assets/release`

- **位置：** `assets.routes.js:95-109`
- **核心函数：** `releaseDetailAssets`（`detail-assets.js:188-235`）。
- **请求：** JSON `assetIds`、`scope`、`groupId`、`screenId`。
- **返回：** 成功 `{ ok:true, deleted:[assetId...], retained:[asset...] }`；失败 HTTP 400。
- **实际影响：** 从索引中移除匹配引用；无剩余引用则先删除索引记录，再尝试 unlink 文件。
- **错误行为：** 任一 assetId 在索引不存在会使整次函数在写回前抛错；文件 unlink 失败时索引删除已完成，但请求返回错误。
- **限制：** 无幂等操作 ID、无持久清理账本、无重试结果查询。

### 3.4 `GET /api/detail-assets/:assetId`

- **位置：** `assets.routes.js:111-125`
- **核心函数：** `getDetailAssetRecord`（`detail-assets.js:237-251`）及 `streamLocalImageFile`。
- **请求：** 路径 assetId；可选 query `groupId`、`screenId`。
- **返回：** 文件流，不返回完整引用集合。素材文件缺失返回 HTTP 410，其余查找/身份错误返回 HTTP 404。
- **实际影响：** 读取单个索引记录、校验 screen-reference 身份、检查文件存在并传输文件字节。
- **限制：** 不是列表接口，也不是 reference query API。

### 3.5 `POST /api/detail-prompts`

- **位置：** `server/routes/detail.routes.js:46-151`
- **核心函数：** `createDetailAsset`、`buildDetailPromptGroupV2`、`attachDetailAssets`、`releaseDetailAssets`。
- **请求：** multipart `productImage` 最多 6 个、`referenceImage` 最多 6 个；payload 在 `req.body.payload` JSON 字段。
- **成功返回：** `{ ok:true, group, planning }`；失败 HTTP 400 + `{ ok:false, message }`。
- **实际顺序：**
  1. 把请求图片创建为 draft 素材（`detail.routes.js:61-68`）。
  2. 执行 AI 规划（如果启用且有 API key）并构造 group（`69-122`）。
  3. 将素材引用挂载到 group scope（`123-131`）。
  4. 释放 draft scope（`132-134`）。
  5. 返回 group 和 planning（`135-138`）。
- **失败行为：** catch 中尽力释放 group scope 和 draft scope，释放异常被吞掉（`139-149`）。
- **限制：** 服务端没有把 group 业务快照写入持久业务存储；group 对象通过 HTTP 返回客户端。该接口成功只证明服务端这段请求链执行到了响应点，不证明客户端已保存快照。

### 3.6 不存在的素材查询路由

在已检查的 `server/routes/assets.routes.js` 中，素材路由只有上述 POST 创建/挂载/释放和 GET 单 asset 文件读取；没有 `GET /api/detail-assets`、按 group/screen 查引用、列举孤儿或 GC 路由。历史图片和 reference-asset 的 GET 路由不是 detail-assets 索引查询。

---

## 4. 素材索引与引用关系数据结构

### 4.1 文件位置和顶层结构

- 数据目录由 `server/core/app-paths.js:60-68` 定义。
- 素材目录：`data/detail-assets/`。
- 索引文件：`data/detail-assets/index.json`。
- `readIndex()` 只接受 `version === 1` 且 `assets` 为对象的 JSON；文件不存在时返回空索引（`detail-assets.js:54-65`）。

脱敏结构示例（字段来自源码，示例值为虚构）：

```json
{
  "version": 1,
  "assets": {
    "11111111-2222-4333-8444-555555555555": {
      "assetId": "11111111-2222-4333-8444-555555555555",
      "role": "screen-reference",
      "scope": "screen",
      "groupId": "group_example",
      "screenId": "3",
      "mimeType": "image/png",
      "size": 123456,
      "createdAt": 1790000000000,
      "name": "reference.png",
      "filename": "11111111-2222-4333-8444-555555555555.png",
      "references": [
        { "scope": "screen", "groupId": "group_example", "screenId": "3" }
      ]
    }
  }
}
```

### 4.2 字段和 ID 生成

- role 允许 `product`、`global-reference`、`screen-reference`（`detail-assets.js:101-106`）。
- scope 允许 `draft`、`group`、`screen`；非 draft 要求 groupId，screen 要求 screenId（`detail-assets.js:25-35`）。
- assetId 使用 `randomUUID()` 生成 UUID v4（`detail-assets.js:1, 114-116`）。
- filename 为 `<assetId>.<受支持扩展名>`；路径由服务端 assetId 与受控扩展名生成（`detail-assets.js:38-51, 114-116`）。
- references 是对象数组，每个元素包含 scope/groupId/screenId（`detail-assets.js:118-130`）。

### 4.3 写入顺序

**创建：**

1. 生成 UUID 和 record。
2. `mkdir(detailAssetDir)`。
3. `writeFile(target, buffer, { flag:"wx" })` 写素材字节。
4. 进入模块级 `withIndexLock`。
5. 读取 index.json、插入 record、写临时 index 文件并 rename。
6. 返回 publicAsset。

证据：`detail-assets.js:114-145, 67-77`。

索引写失败会尝试删除文件，但进程在第 3 步与第 5 步之间崩溃时，可能留下“文件存在、索引无记录”的孤儿文件。

**挂载：**

1. assetIds 在本次请求内 Set 去重。
2. 锁内读取索引并确认所有记录存在。
3. 检查 screen-reference 身份及文件存在。
4. 添加尚不存在的 scope/groupId/screenId 元组。
5. 写索引并返回公开素材对象。

证据：`detail-assets.js:147-185`。

**释放：**

1. assetIds 在本次请求内 Set 去重。
2. 锁内读取索引、校验记录及 scope。
3. 过滤目标引用。
4. references 为空则删除 index.assets[id]，否则保留记录。
5. 写索引。
6. 锁外 unlink 已无引用的文件。

证据：`detail-assets.js:188-235`。

索引先删除、文件后删除，进程在两步之间崩溃会留下“索引无记录、文件仍存在”的孤儿文件；unlink 失败也会造成同样状态。

### 4.4 并发锁作用范围

`indexLock` / `withIndexLock` 定义于 `detail-assets.js:16-23`。它串行化当前 Node.js 模块实例内使用该锁的 create 索引插入、attach、release 的索引读改写。

局限：

- 不是 OS 文件锁、数据库事务锁或跨进程锁。
- 不协调多个 Node worker、多个服务进程或多台主机。
- 素材文件写入在进入索引锁之前；unlink 在锁释放后进行。
- `getDetailAssetRecord` 的索引读取不经过该锁（`detail-assets.js:237-251`）。
- 不能把该 Promise 队列描述为跨进程事务保证。

---

## 5. releaseDetailAssets() 释放逻辑及幂等性

### 输入和默认值

函数签名：`releaseDetailAssets(assetIds, options = {})`（`detail-assets.js:188`）。

- assetIds 不是数组时按空数组处理；数组元素先校验 UUID，再通过 Set 去重（第 189 行）。
- scope 没有默认值，必须显式为 draft/group/screen（190-191 行）。
- 非 draft 必须提供非空 groupId（192 行）。
- screen scope 必须提供 screenId（193-195 行）。

### 引用筛选

匹配条件是 scope 相同、groupId 相同、screenId 字符串化后相同（211-215 行）。screen-reference 另有 role 和身份校验（203-207 行）。

- 目标引用被移除后若仍有 references，素材保留并进入 retained（216-221 行）。
- references 变空时从索引删除记录并进入 removed（216-219 行）。

### 索引与文件顺序

- 先在锁内写回新索引（198-224 行）。
- 再在锁外对 removed 记录执行 unlink（225-235 行）。
- ENOENT 被忽略；其他错误累计后统一抛 `detail_asset_file_cleanup_failed`。
- 索引写入成功后，即使 unlink 失败，索引记录也不会自动恢复。

### 三种“幂等”必须区分

| 层次 | 当前实现 | 结论 |
|---|---|---|
| 单次请求内去重 | `new Set(assetIds.map(validateAssetId))` | 已具备 |
| 重复 HTTP 请求安全重试 | 最后一个引用已删时第二次请求因记录不存在而 400 | 未具备 |
| 跨进程/跨重启持久化幂等 | 无 operationId、无结果记录、无清理账本 | 未具备 |

### 异常和崩溃状态

- **索引读取/校验/写入失败：** 锁内抛错，文件删除阶段不会执行。
- **索引已更新、unlink 前崩溃：** 文件残留，索引已无记录。
- **unlink 权限/IO 失败：** 函数抛通用清理错误，但索引已删除；调用方再次 release 会遇到 asset not found。
- **多 asset 批量释放：** 索引批量变更后逐个 unlink；其中部分 unlink 失败时，其他文件可能已删，函数整体仍返回错误。没有逐 asset 持久结果。
- **调用方超时：** 无法查询释放操作是否已提交。

---

## 6. localStorage 快照写入与恢复链路

### 6.1 key 与序列化

- `DETAIL_GROUPS_KEY` 定义：`src/shared/app-defaults.js:1-3, 24`，默认值为 `jingyin-internal-detail-groups-v1`。
- `sanitizeDetailGroupsForStorage` 在 `src/features/detail/detail-group.js:357-395` 按白名单序列化，最多保留 20 个 group。
- `loadDetailGroups` 在 `detail-group.js:397-420` 从单个 key 读取数组，补齐 group 元信息并把运行时 File 字段初始化为空数组。
- `readJsonStorage` 在 `src/lib/storage/json-storage.js:1-7` 从 localStorage 单键读取、解析失败则回退。
- `writeJsonStorage` 在 `json-storage.js:9-16` 直接 setItem，异常被吞并返回 false。
- `writeJsonStorageDetailed` 在 `json-storage.js:22-29` 直接 setItem，返回 `{ok:true,error:null}` 或 `{ok:false,error}`。

没有双槽写入、快照代次号、校验和、回退指针或恢复扫描。

### 6.2 一键详情生成的实际时序

1. 客户端 `useDetailState` 通过 `useState(loadDetailGroups)` 读取 localStorage（`detail-state.js:156-160`）。
2. 用户提交时，客户端构造 multipart 并调用 `createDetailPrompts(form)`（`detail-state.js:427-444`）。
3. 服务端 `POST /api/detail-prompts` 先将产品图/参考图创建为 draft 文件和索引记录（`detail.routes.js:61-68`）。
4. 服务端生成 group，挂载 group 引用，再释放 draft 引用（`detail.routes.js:123-134`）。
5. 服务端返回 `{ok:true, group, planning}`（`detail.routes.js:135-138`）。
6. 客户端构造带 assetRefs 的 group，并更新 ref/React state（`detail-state.js:444-453`）。
7. React Effect 在后续提交后把 sanitize 后的 groups 写入同一个 localStorage key（`detail-state.js:257-260`）。

**风险窗口：** 第 4 步后素材已经只有 group 引用，第 5 步响应后客户端尚未完成第 7 步快照写入。如果浏览器在两者之间关闭、崩溃或存储写入失败，服务端存在 group 引用，但客户端没有对应的已持久业务快照。服务端没有 commit confirmation 或孤儿引用对账协议。

### 6.3 单屏素材创建与快照时序

**替换单屏参考图：**

1. 客户端从当前 ref 读取 currentGroup/currentPrompt/oldAssets（`detail-state.js:800-803`）。
2. 上传到 `POST /api/detail-assets`，role=screen-reference、scope=screen、groupId、screenId（`detail-state.js:804-812`）。
3. 服务端创建素材文件和索引记录，初始 references 已经是该 screen scope（`detail-assets.js:118-144`）。
4. 客户端以捕获的 currentPrompt 计算新快照；通过 `writeJsonStorageDetailed` 写单个 DETAIL_GROUPS_KEY（`detail-state.js:814-826`）。
5. 写入成功后更新 ref/React state（`detail-state.js:827-830`）。
6. 最后释放 oldAssets（`detail-state.js:831-840`）。

若第 3 步成功后浏览器崩溃或第 4 步失败，服务端可能留有已创建但未被客户端快照引用的 screen asset。写入失败时客户端会尝试 releaseNew，但清理失败没有持久账本。

**删除单屏参考图：**

1. 客户端构造无 assetRefs 的快照。
2. 先写 DETAIL_GROUPS_KEY。
3. 写成功后更新 ref/React state。
4. 再调用 release endpoint。

证据：`detail-state.js:855-887`，事务 helper：`detail-asset-persistence.mjs:409-436`。

### 6.4 页面初始化与异步 restore

1. `useState(loadDetailGroups)` 从 localStorage 载入 group 元数据（`detail-state.js:156-160`）。
2. 创建 asset state 时从 `jingyin-internal-detail-draft-assets-v1` 读取 draft asset refs（`detail-asset-persistence.mjs:7-9, 32-38, 72-91`）。
3. React Effect 调用 `detailAssetActions.restore()`（`detail-state.js:262-271`）。
4. restore 根据 localStorage 中的 assetRefs/draft refs，调用 GET 单 asset 接口取文件 blob，再包装为 File（`detail-asset-persistence.mjs:60-69, 182-199`）。
5. restore 对 group prompts 和 parkedPrompts 分别异步恢复 screen refs（`detail-asset-persistence.mjs:200-226`）。
6. 异步结束后检查 cancelled；若未取消，将恢复文件写入产品/参考图 state，并用 groupId 匹配后覆盖 prompts、parkedPrompts（`detail-asset-persistence.mjs:227-245`）。

**并发覆盖风险：** restore 的素材下载期间，用户可能编辑提示词、七维设置、替换参考图或删除屏幕。当前代码没有快照 revision/字段级 merge/restore generation token。结束时使用恢复开始时计算的 prompts/parkedPrompts 覆盖当前同组数据，可能覆盖期间发生的修改。取消标志只处理 Effect cleanup，不等于数据版本冲突检测。

### 6.5 removeDetailScreen 与 screenId 退役顺序

- `removeDetailScreen` 先定位被删 prompt，再调用 `pruneDeletedScreen`，最后 `commitDetailGroupsSnapshot`（`detail-state.js:772-778`）。
- `pruneDeletedScreen` 的第一步是调用 `retireDetailScreenId(screen)`，然后才构造删除后的 groups（`detail-screen-id.js:33-43`）。
- `retireDetailScreenId` 尝试把单独的 ID 计数器写到 localStorage；`writeJsonStorage` 失败只返回 false，而调用方忽略该返回值。
- 随后 `commitDetailGroupsSnapshot` 写 DETAIL_GROUPS_KEY；若失败返回 false，UI/ref 快照不提交，但 ID 计数器已经可能前移。

因此，删除快照持久化失败时，屏幕仍留在业务快照中，但 screenId 可能已经被退役。这不会立即删除素材，但造成 ID 序列与业务快照不一致；该操作没有跨两个 localStorage key 的原子事务。

---

## 7. 最终能力矩阵

| 能力 | 状态 | 可复用代码 | 必须新增/调整 |
|---|---|---|---|
| Upload Operation Journal | 未具备 | createDetailAsset、assetId、素材索引 | 服务端 operationId、持久 journal、状态查询、未知结果恢复 |
| Business Commit Confirmation | 未具备 | attachDetailAssets、客户端快照写入流程 | 明确服务端业务提交协议/ack，或定义服务端不保存业务快照时的可验证提交凭据与补偿机制 |
| Asset Reference Query | 部分具备 | index.json references、getDetailAssetRecord | 完整引用查询、按业务范围查询、服务端引用一致性核验 |
| Idempotent Release | 部分具备 | scope 匹配、单请求去重、索引锁、文件 unlink | 持久释放 operationId、可查询终态、幂等重试、删除与清理分离 |
| Server Cleanup Ledger | 未具备 | 当前函数内 removed/retained/error 统计 | 权威持久账本、重试调度、启动恢复、失败告警和审计 |
| Orphan Enumeration / Safe GC | 未具备 | 资产目录、索引、UUID 文件名 | 目录/索引对账、隔离、保护期、dry-run、可恢复 GC 和安全门槛 |
| Dual-slot / Versioned Business Snapshot | 未具备 | DETAIL_GROUPS_KEY、sanitize、Detailed 写入 | 双槽/版本/校验/恢复；或其他等效可靠快照机制；restore revision/merge；screenId 退役事务 |

### 风险责任边界建议

**服务端必须承担：**

- 操作日志与最终状态权威来源；
- 业务提交确认/提交凭据；
- 素材完整引用查询；
- 幂等释放与持久 cleanup ledger；
- 孤儿枚举、隔离、GC、崩溃恢复；
- 索引与文件状态修复及审计。

**客户端必须承担：**

- 本地快照版本化与迁移；
- restore 的 revision-aware merge，禁止旧异步结果覆盖新编辑；
- screenId 退役与删除快照的一致性处理；
- UI 状态、引用声明和服务端提交结果协调；
- 服务端事务状态不确定时暂停破坏性操作，而不是盲目重试。

**当前无法仅靠客户端解决：**

- 服务端没有记录的上传/释放最终状态；
- 服务端索引已删但文件 unlink 失败后的持久恢复；
- 多进程环境下无跨进程协调；
- 服务端无法枚举和核验的孤儿文件；
- 服务端无法确认的业务引用提交。

---

## 8. 最终结论

**目前不具备启动完整客户端素材事务协调器正式编码的前置条件。**

理由：

1. 客户端无法可靠查询超时上传/释放的最终状态，因为服务端没有 Upload/Release Operation Journal。
2. 服务端素材引用标签不等于已确认的业务快照提交；一键详情存在服务端 attach 完成而客户端快照尚未写入的窗口。
3. 没有完整引用查询，客户端不能基于服务端权威引用状态安全判断是否释放。
4. 释放最后一个引用后索引记录立即删除；unlink 失败没有持久 cleanup ledger，重复请求不能安全恢复。
5. 文件与索引采用分步写入/删除，缺少 orphan enumeration、隔离和安全 GC。
6. 客户端业务快照是单 key localStorage；restore 可能覆盖并发期间的用户编辑，screenId retire 也先于删除快照提交。

**负责人建议：** 当前继续保持 BLOCKED。下一阶段只应授权服务端素材事务安全能力的架构设计和接口契约，不授权客户端协调器实现、D1-C2 或安装包工作。待服务端能力边界、数据模型、接口、状态机、失败补偿和验收用例明确后，再分别授权服务端实施与客户端适配。

本报告为源码静态审计，不代表运行时故障注入或生产数据验证；所有运行时崩溃窗口属于根据已观察到的执行顺序作出的风险推断。
