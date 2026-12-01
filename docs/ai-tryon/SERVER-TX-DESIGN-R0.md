# JY-Canvas · SERVER-TX-DESIGN-R0
# 服务端素材事务安全架构设计

> 文档性质：架构设计与源码只读核查，不是实现报告。  
> 设计基线：fix/detail-auto-d1c1-r2-final @ ed4ad3fb8e115ff4b00a5111b9e676f6446a2043  
> 审计基线：9ae6ad132a317c7297b735b778e794ae54c615bd  
> 状态：设计建议，尚未实现；不得宣称事务安全能力已具备。

## 0. 决策摘要

**明确推荐：SQLite 作为服务端权威事务元数据存储，素材二进制继续落本地磁盘；使用 SQLite WAL、短事务、operation journal、权威引用/业务 manifest、cleanup ledger、恢复 worker，以及 staging → final → quarantine 的文件生命周期。**

不推荐继续用 JSON 索引叠加 journal/ledger/锁：当前锁是 Node 模块级 Promise 队列，多进程无效；一旦补齐多表关系、唯一约束、事务日志和清理账本，JSON 方案实质上是在自建数据库，长期风险更高。

暂不推荐 PostgreSQL：当前代码以单机数据目录为中心，仓库证据未显示外部数据库部署、连接池、迁移系统和运维设施。SQLite 适合首期单机本地盘部署。**SQLite 数据库不得放网络共享盘，不得跨主机共享写入。** 若实际部署需要多主机共享写入，直接选择 PostgreSQL + 对象存储/共享文件服务，而不是把 SQLite 放到 NFS。

业务快照必须分层：
1. 服务端权威 manifest：group/screen 身份、资产引用、业务 revision、提交操作记录。
2. 可恢复业务内容快照：group、prompts、parkedPrompts、params 等 JSON payload 建议服务端持久化；客户端 IndexedDB 作为缓存和 pending outbox。localStorage 只保留轻量 UI 偏好及迁移兼容，不再是唯一业务账本。

## 1. 基线核验与当前事实

### 1.1 基线核验

开始前读取远端分支引用，当前 HEAD 为 ed4ad3fb8e115ff4b00a5111b9e676f6446a2043，与任务指定基线一致。该 Commit 的父提交为 9ae6ad132a317c7297b735b778e794ae54c615bd。目标设计文档在该基线不存在，本次只新增目标 Markdown。

### 1.2 源码核查清单

| 文件 | 行号 | 证据用途 |
|---|---:|---|
| server/core/detail-assets.js | 1-259 | JSON 索引、文件创建、引用挂载/释放、读取 |
| server/routes/assets.routes.js | 1-131 | 上传、attach、release、文件读取路由 |
| server/routes/detail.routes.js | 1-155 | 一键详情 draft → group 流程 |
| server/core/app-paths.js | 55-75 | 数据目录及 index 路径 |
| server/index.js | 1-23 | 启动恢复入口 |
| src/features/detail/detail-asset-persistence.mjs | 1-270 | 草稿素材本地引用、文件恢复、异步 restore |
| src/features/detail/detail-state.js | 175-275、430-465、760-845 | 快照写入、一键详情回写、单屏替换/删除 |
| src/features/detail/detail-screen-id.js | 1-100 | screenId 生成、退役 |
| src/features/detail/detail-group.js | 1-30、350-425 | 快照白名单、读取规范化 |
| src/shared/app-defaults.js | 1-32 | DETAIL_GROUPS_KEY |
| src/lib/storage/json-storage.js | 1-29 | localStorage JSON 读写 |

### 1.3 当前事实

**服务端：**
- detail-assets.js:16-23 的 withIndexLock 是模块级 Promise 队列，只能协调同一 Node 进程。
- detail-assets.js:54-77 读取/写入单一 JSON index；写入采用临时文件 + rename，但不是文件与索引的跨资源事务。
- detail-assets.js:101-145 创建素材时先写二进制，再写索引；索引失败时尽力 unlink。
- detail-assets.js:147-185 在索引内增加引用。
- detail-assets.js:188-235 先写回索引，再 unlink 最后引用对应文件。
- assets.routes.js:55-125 提供上传、attach、release、按 assetId 下载；没有操作状态查询、完整引用查询、GC API。
- detail.routes.js:51-68、123-138 一键详情先创建 draft，再挂 group 引用、释放 draft，最后返回；没有等待客户端快照确认。
- server/index.js:1-23 显式执行换装任务恢复，没有素材事务恢复入口。

**客户端：**
- app-defaults.js:24 定义单一 DETAIL_GROUPS_KEY。
- json-storage.js:1-29 直接读写单 key localStorage；writeJsonStorage 吞异常返回 false。
- detail-state.js:184-193 单屏流程可先写快照再更新 state；257-271 通用 Effect 又写同一个 key。
- detail-state.js:444-453 一键详情响应后才把 group 加入前端 state，后续 Effect 持久化。
- detail-state.js:772-778 删除屏时 pruneDeletedScreen 先退役 ID，之后才提交快照；提交失败时 ID 已退役但屏仍在快照。
- detail-asset-persistence.mjs:182-245 restore 以异步读取前捕获的 groups 生成恢复结果，再按 groupId 回写 prompts/parkedPrompts；异步期间用户编辑可能被旧对象覆盖。

未核实：实际生产数据目录、部署进程/实例数量、文件系统断电语义、备份策略、运行时认证/owner 机制。本设计不把未知事实当作已具备条件。

## 2. 目标架构

~~~mermaid
flowchart TB
  C[Browser UI] -->|operationId + snapshot intent| API[Asset and Detail API]
  API --> S[Transaction Service]
  S --> DB[(SQLite WAL)]
  S --> FS[Asset FileStore]
  DB --> O[Operation Journal]
  DB --> R[References and Business Manifest]
  DB --> L[Cleanup Ledger]
  W[Recovery and Cleanup Workers] --> DB
  W --> FS
  G[GC Planner] --> DB
  G --> FS
  G --> Q[Quarantine]
  C <-->|snapshot revision / operation status| API
~~~

职责：
- API：认证授权、参数校验、限流、请求体限制；不直接操作 SQL/文件。
- Transaction Service：幂等、状态迁移、提交/释放事务、补偿编排。
- Repository：SQLite 事务、唯一约束、revision/CAS、schema migration。
- FileStore：安全路径、staging、hash、fsync、rename、quarantine、unlink。
- Recovery Worker：启动恢复与周期性 lease 任务，不重放 AI 模型调用。
- GC Planner/Executor：只处理通过保护条件的候选；默认 dry-run。
- Client：pending snapshot/outbox、交互态、revision 冲突合并；不能宣称服务端引用已提交。

### 2.1 不变量

1. 每条 committed reference 必须指向 state=available 的 asset。
2. 有 committed ref、有效 staging lease、非终态 operation 或 cleanup 未完成时，文件不可物理删除。
3. 服务端 DB manifest 是引用和业务快照权威；浏览器存储不是 GC 权威。
4. 同 owner + operationType + idempotencyKey 唯一；同 key 不同 requestHash 必须 409。
5. succeeded/failed_terminal 等终态不可由普通重试改写；修复需新审计事件。
6. group revision 单调递增，更新必须 compare-and-swap。
7. assetId 对应不可变内容；替换创建新 assetId，不原地覆盖。
8. 删除采用两阶段：先写 cleanup intent 并标记 delete_pending，再隔离文件，最后 unlink。
9. 批量操作逐 asset 记录结果，部分失败必须显式返回。
10. 所有跨 DB/FS 中间态必须有持久证据，可恢复或隔离。

## 3. 技术路线比较与选择

| 维度 | JSON + journal/ledger + 锁 | SQLite + 本地文件 | PostgreSQL/外部 DB |
|---|---|---|---|
| 元数据原子性 | 低，多文件需自制事务 | 高，ACID | 高，ACID |
| 同机多进程 | 低，需 OS 锁；当前 Promise 锁不够 | 中高，原生锁/WAL | 高 |
| 多主机 | 低，共享文件锁风险 | 不支持共享写库 | 高 |
| 崩溃恢复 | 全部自建，遗漏风险高 | DB 恢复 + journal reconcile | DB 恢复 + journal reconcile |
| 部署复杂度 | 初期低、长期高 | 中低 | 高 |
| 迁移 | 看似简单，结构复杂后难维护 | JSON index 可导入 | 需数据库服务和迁移 |
| 备份 | index 与目录需一致快照 | DB backup + 文件快照 | DB backup + 文件/对象存储快照 |
| 运维成本 | 隐性成本高 | 当前规模可控 | 当前阶段偏高 |
| 当前适配成本 | 短期低，后续高 | **最适合单机本地盘** | 当前较高 |

**选择 SQLite。** DB 放本地数据盘，启用 WAL、foreign_keys、busy_timeout；事务使用 BEGIN IMMEDIATE，保持短事务，不跨大文件 IO/模型调用持有事务。允许同机多进程通过 SQLite 锁协调，但不能多主机共享。若部署事实显示多主机写入，则改选 PostgreSQL，不保留 SQLite 作为集群共享库。

## 4. 数据模型（建议，非现状）

### 4.1 assets

- asset_id TEXT PRIMARY KEY：UUID，不复用。
- owner_id TEXT NOT NULL：用户/工作区/本机 installation owner。
- role、mime_type、size_bytes、sha256。
- storage_key TEXT UNIQUE：服务端生成相对路径。
- state：staging / available / delete_pending / quarantined / deleted / missing。
- file_state：absent / staging / final / missing / quarantined。
- revision INTEGER、created_at、updated_at、expires_at、deleted_at。

### 4.2 asset_references

- reference_id PK、asset_id FK、owner_id。
- reference_type：draft / staging / committed / cleanup_pending。
- group_id、screen_id（screen_id 统一按字符串/opaque ID）。
- business_revision、operation_id、state(active/releasing/released)、timestamps。
- 唯一约束：asset + type + group + screen + revision；对 NULL 字段使用规范化空值或表达式索引，避免 SQLite NULL 唯一语义漏洞。

### 4.3 operations（统一 journal）

- operation_id PK；owner_id；operation_type(upload/commit/release/restore/migrate)。
- idempotency_key；request_hash；status；asset_ids；result_json。
- error_code/error_detail；attempt；lease_owner/lease_until；created_at/updated_at/completed_at。
- UNIQUE(owner_id, operation_type, idempotency_key)。
- operation_events(operation_id, seq, from_status, to_status, event, detail_json, created_at) append-only。

### 4.4 business snapshot / manifest

- business_groups(owner_id, group_id, revision, status, current_snapshot_id, timestamps)。
- business_snapshots(snapshot_id PK, owner_id, group_id, revision, parent_revision, checksum, payload_json, created_by_operation_id, created_at)。
- business_screens(owner_id, group_id, screen_id, active_state, retired_at, revision)。
- snapshot_assets(snapshot_id, asset_id, role, screen_id, reference_type)。

服务端 snapshot 保存 prompt 文本、分屏顺序、params、parkedPrompts、业务元数据；不保存浏览器 File 对象或重复二进制。生成结果如由既有 history 服务管理，snapshot 只存稳定结果 ID/元数据，其保留契约需在实现前核实。

### 4.5 cleanup_jobs

- cleanup_id PK、operation_id、asset_id、storage_key（冻结路径）。
- status：pending / running / retry_wait / completed / quarantined。
- attempt_count、next_retry_at、lease_owner、lease_until。
- last_error_code/detail、quarantine_key、timestamps。
- UNIQUE(operation_id, asset_id)。

### 4.6 GC candidates / audit

记录发现来源、首次发现、snapshot revision、文件 hash/size/mtime、保护期、dry-run 结果、隔离时间、最终删除时间和操作者。GC 本身也写 operation journal 与 append-only audit event。

## 5. 状态机与失败补偿

### 5.1 Upload operation

状态：received → validating → writing_staging → file_staged → indexed → available。异常状态：failed_retryable、failed_terminal、unknown_reconcile、quarantined。

合法迁移：
- received → validating
- validating → writing_staging / failed_terminal
- writing_staging → file_staged / failed_retryable / unknown_reconcile
- file_staged → indexed / failed_retryable / unknown_reconcile
- indexed → available / unknown_reconcile
- unknown_reconcile → file_staged / indexed / available / failed_retryable / quarantined

available/failed_terminal 为终态；requestHash 冲突不能复用 operation。重复请求相同 key/hash：处理中返回 202 + status URL，终态返回原结果；不同 hash 返回 409 IDEMPOTENCY_KEY_REUSED。

顺序：
1. DB 写 operation received。
2. staging 文件 exclusive create，流式 hash/size 校验。
3. fsync 文件；DB 记录 file_staged 与 storage_key。
4. 同文件系统 atomic rename 到 final，尽可能 fsync 目录。
5. 短 DB transaction 写 asset + draft/staging reference + operation available。
6. 返回原 assetId/result。

DB commit 与 rename 不可能原子化，必须由 journal reconcile。崩溃在 rename 后 DB commit 前：恢复器根据 operation 记录、路径、hash 补登记；无法证明归属则 quarantine，不能盲删。DB commit 后响应丢失：查询同 operation 重放结果。

### 5.2 Business commit

客户端先把 pending snapshot（payload、baseRevision、checksum、operationId）写 IndexedDB。服务端验证 asset owner/state、screen identity、baseRevision；一个 DB transaction 内：
- CAS group revision；
- append business snapshot；
- 更新 business_screens；
- 将引用变为 committed；
- 写 operation committed/result。

服务端响应 revision/checksum 后，客户端把 IndexedDB pending 标记 acknowledged 并更新本地 pointer。超时只查原 operationId，不能生成新 id 重复提交。baseRevision 不匹配返回 409 REVISION_CONFLICT，客户端拉取最新 snapshot 后显式合并。

撤销不是删除历史记录，而是新的 compensating operation + 新 revision，引用进入 releasing/cleanup_pending。

### 5.3 Asset Reference Query

建议：
- GET /api/v2/detail-assets/:assetId/references：该 asset 全部引用。
- GET /api/v2/detail-groups/:groupId/references?revision=N：指定业务 revision 的引用集合。
- GET /api/v2/detail-groups/:groupId/snapshot：当前 snapshot、revision、checksum、asset manifest。

响应必须含 dbRevision/ETag。asset、references、manifest revision 在同一只读 DB transaction 读取。破坏性操作必须带 expected revision，并在写 transaction 内二次校验；查询结果本身不保证未来不变。

### 5.4 Release 状态机

requested → references_marked → cleanup_enqueued → cleanup_running → completed。其他状态：retained_shared、retry_wait、quarantined、rejected。

release transaction：
- 校验 owner、reference selector、expected revision。
- 标记/删除指定 reference。
- 若仍有任何有效引用，asset 保持 available，operation 终态 retained_shared。
- 若引用归零，同一事务把 asset 改 delete_pending、插入 cleanup_jobs(pending)、写 operation result。
- cleanup worker 通过事务 CAS 领取 job（pending/retry_wait 且 lease 过期），设置 running/lease/attempt。
- worker 将 final 文件 rename 到 quarantine；DB 记录 quarantined；再 unlink quarantine 文件；DB 标记 completed + asset deleted。
- worker 崩溃后 lease 到期重领；rename/unlink 重试依赖 cleanup job 与固定 storage_key，不凭 ENOENT 猜成功。
- 多素材释放逐 asset 记结果，返回 partial_success；不能因一项失败隐藏其他结果。
- asset not found 不是释放成功证据；只有相同 operationId 的持久化终态可重放。

### 5.5 Cleanup Ledger

pending → running → completed；running → retry_wait → running；不可恢复或路径/hash 不符 → quarantined。worker 使用 lease，所有领取/续租/重试/完成写 DB transaction + event。指数退避+jitter，达到阈值隔离，人工审查后可重新排队但保留历史。

账本不可写：DB transaction 回滚，禁止物理 unlink；asset 保持保护态；返回 503 CLEANUP_LEDGER_UNAVAILABLE 并告警。严禁先删文件再补账本。

### 5.6 Orphan enumeration / Safe GC

候选：过期 staging；目录有文件但 DB 无 asset；DB 有 asset 但文件缺失；cleanup 完成但仍残留文件；长期 delete_pending。

流程：
1. 扫描只生成候选，不删除。
2. dry-run 默认输出 assetId/storage_key/hash/size/mtime/operation/refs/原因。
3. 未知文件先 quarantine；建议保护期 7 天，且不得短于最长 lease + 恢复安全余量。
4. 隔离前、隔离后、最终 unlink 前都重新查询 DB：无 committed refs、无有效 staging lease、无运行中的 upload/commit/release operation、revision 未变化。
5. DB 有记录但文件缺失：标记 missing、告警，不能静默删记录。
6. DB 无记录的文件需多轮扫描、超过保护期、命名/hash 合法且无未完成 operation 才能隔离。
7. quarantine 保留恢复映射；恢复也写 audit。
8. 最终删除需要独立 gc operationId、操作者、二次校验和单独授权。

### 5.7 Snapshot durability / screenId

服务端保存完整业务 snapshot 和 manifest；IndexedDB 为本地缓存/outbox。revision 单调递增，checksum 对规范化 payload 做 SHA-256；snapshot append-only，事务内更新 current pointer，保留最近 N 版/配置保留期。

客户端双槽可防本地单 key 损坏，但不能替代服务端权威快照。IndexedDB transaction 保存 pending payload、operationId、baseRevision、checksum；提交成功后同一 transaction 标记 acknowledged/current pointer。

restore 先拉服务端 revision，再检查 IndexedDB pending；未知操作先查询 operation。restore 只能把下载得到的 File 派生字段按 assetId 合并到当前最新 group/screen，不得整体覆盖 prompts、params、排序等用户编辑字段。

screen 删除在一个服务端 DB transaction 内完成：CAS revision → append 新 snapshot（移除 screen）→ retired screen identity → 移除 screen committed refs / enqueue cleanup → commit。失败则旧 snapshot 与 screen identity 均保持有效。screenId 推荐 opaque UUID；如短期保留数字，退役表必须服务端持久化且唯一约束保护。

## 6. API 契约（均为新增建议，不是当前接口）

建议版本前缀 /api/v2/detail；旧接口先作为 adapter 保持兼容。

### 6.1 上传

POST /api/v2/detail-assets，multipart：
- Header Idempotency-Key
- Form operationId、role、scope=draft、file
- 一个 operation 对应一个文件；批量由客户端多个 operation 并行完成，明确部分成功。

处理中响应：
~~~json
{"ok":true,"operationId":"op_x","status":"processing","statusUrl":"/api/v2/detail-operations/op_x"}
~~~

成功响应：
~~~json
{"ok":true,"operationId":"op_x","status":"available","asset":{"assetId":"uuid","role":"product","state":"available","mimeType":"image/png","size":123456,"sha256":"hex","revision":1}}
~~~

相同 key/hash 返回原 operation；不同 hash 409。

### 6.2 操作状态

GET /api/v2/detail-operations/:operationId。返回 operationId、operationType、status、attempt、assetIds、result、errorCode、timestamps；必须 owner 授权。

### 6.3 业务快照

PUT /api/v2/detail-groups/:groupId/snapshot：

~~~json
{
  "operationId":"op_x",
  "idempotencyKey":"key_x",
  "baseRevision":7,
  "checksum":"sha256...",
  "snapshot":{"label":"group","params":{},"prompts":[],"parkedPrompts":[],"assetRefs":[]}
}
~~~

成功响应：
~~~json
{"ok":true,"operationId":"op_x","status":"committed","groupId":"group_x","revision":8,"checksum":"sha256...","committedAt":0}
~~~

服务端从 snapshot 提取并校验 asset refs，不信任客户端自行声明的 scope；asset 必须属于 owner、available，screen identity 未退役。

GET /api/v2/detail-groups/:groupId/snapshot 返回当前 revision、checksum、payload、ETag、asset manifest。

### 6.4 引用查询

- GET /api/v2/detail-assets/:assetId/references
- GET /api/v2/detail-groups/:groupId/references?revision=N

返回 dbRevision、全部 reference、状态、group/screen identity、revision；同一只读 transaction 读取。

### 6.5 释放

POST /api/v2/detail-assets/release：

~~~json
{
  "operationId":"op_release_x",
  "idempotencyKey":"release_key_x",
  "assetIds":["uuid_a","uuid_b"],
  "referenceSelector":{"type":"screen","groupId":"group_x","screenId":"screen_x"},
  "expectedGroupRevision":8
}
~~~

逐 asset 返回 released / retained_shared / cleanup_pending / retry_wait / rejected 和 cleanupId；重复 operation 重放同一结果。

### 6.6 GC 管理接口

仅管理员：
- POST /api/v2/admin/detail-assets/gc/dry-run
- POST /api/v2/admin/detail-assets/gc/:batchId/quarantine
- POST /api/v2/admin/detail-assets/gc/:batchId/execute
- GET /api/v2/admin/detail-cleanups?status=...

execute 默认关闭；需要管理员、二次确认和审计。普通客户端无权访问。

### 6.7 错误码

| HTTP | 错误码 | 语义/客户端动作 |
|---:|---|---|
| 400 | VALIDATION_FAILED | 修正参数 |
| 401/403 | UNAUTHORIZED / FORBIDDEN | 停止 |
| 404 | ASSET_NOT_FOUND | 不推断释放成功 |
| 409 | IDEMPOTENCY_KEY_REUSED | 同 key 不同 hash，停止复用 |
| 409 | REVISION_CONFLICT | 拉取并合并 |
| 409 | ASSET_STATE_CONFLICT | 查询状态 |
| 410 | ASSET_MISSING | DB 有记录但文件缺失，阻止使用 |
| 413 | ASSET_TOO_LARGE | 调整文件 |
| 422 | INVALID_REFERENCE | 修正引用身份 |
| 429 | RATE_LIMITED | 按 Retry-After 重试 |
| 503 | CLEANUP_LEDGER_UNAVAILABLE | 禁止物理删除，稍后重试 |
| 503 | OPERATION_RECONCILING | 查询 operation 状态 |

## 7. 关键时序

~~~mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant D as SQLite
  participant F as FileStore
  participant W as RecoveryWorker
  C->>A: upload(operationId, idempotencyKey)
  A->>D: insert operation(received)
  A->>F: write staging + hash + fsync
  A->>D: mark file_staged
  A->>F: atomic rename to final
  A->>D: TX asset + draft ref + available
  A-->>C: assetId + available
  Note over D,F: DB commit and filesystem rename are not one atomic transaction
  W->>D: find non-terminal operations
  W->>F: inspect staging/final and verify hash
  W->>D: reconcile or quarantine
~~~

~~~mermaid
sequenceDiagram
  participant C as Client
  participant I as IndexedDB
  participant A as API
  participant D as SQLite
  C->>I: persist pending snapshot + operationId
  C->>A: PUT snapshot(baseRevision, checksum)
  A->>D: BEGIN IMMEDIATE
  A->>D: validate assets + CAS revision
  A->>D: insert snapshot + refs + committed operation
  A->>D: COMMIT
  A-->>C: committed revision + checksum
  C->>I: mark acknowledged + update pointer
  Note over C,D: timeout => query same operationId, never invent another
~~~

~~~mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant D as SQLite
  participant W as CleanupWorker
  participant F as FileStore
  C->>A: release(operationId, selector, revision)
  A->>D: TX mark refs + asset delete_pending
  A->>D: TX insert cleanup job + result
  A-->>C: cleanup_pending or retained_shared
  W->>D: claim lease
  W->>F: rename final to quarantine
  W->>D: mark quarantined
  W->>F: unlink quarantine
  W->>D: mark completed + asset deleted
~~~

## 8. 锁与并发边界

1. DB 是唯一元数据协调点；JS 内存锁不能作为正确性保证。
2. SQLite 写事务短小，不跨上传流、AI 请求或大文件 hash。
3. operation lease 保护上传阶段；asset row revision/CAS 保护同一资产状态。
4. reference 写入与 asset state 校验在同一事务内。
5. worker 使用 UPDATE ... WHERE status/lease 条件原子 claim，更新行数必须为 1。
6. release 与 GC 竞争由 asset state CAS + transaction 串行化；GC 执行前重新检查 refs 和 operations。
7. 同机多进程可用 SQLite 锁；多主机改 PostgreSQL。
8. storage_key 由服务端生成；文件 exclusive create；assetId 不原地覆盖。
9. delete_pending 不接受新引用；Windows 文件占用等 unlink 错误进入 retry_wait。
10. revision 冲突返回 409，不允许 last-write-wins。

## 9. 崩溃与恢复矩阵

| 故障 | 持久证据 | 恢复动作 | 保护原则 |
|---|---|---|---|
| staging 写入中退出 | 非终态 operation | 校验临时文件，续写/隔离 | 不猜成功 |
| staging 完成未记 DB | operation + staging 命名 | hash 对账，补记或隔离 | 不盲删 |
| final rename 后 DB 未提交 | operation + final path | hash 验证后补登记 | 不丢文件 |
| DB commit 后响应丢失 | terminal operation result | 查询并重放 | 不重复创建 |
| DB 磁盘满 | transaction rollback | 不 available，告警 | 不删旧数据 |
| 文件系统只读 | FileStore error | retry_wait，禁止 commit | 不虚报成功 |
| unlink/rename 失败 | cleanup job | backoff，最终 quarantine | 账本保留 |
| worker 崩溃 | running lease | 到期重领 | 至少一次 + 幂等 |
| SQLite integrity 失败 | DB check | 停止写服务、恢复备份 | 不重建空库 |
| 文件缺失 | asset row | 标 missing、告警 | 不静默删记录 |
| 浏览器清理存储 | 服务端 snapshot | 重新下载 | 服务端权威 |
| restore 与编辑并发 | client revision/entity state | 只合并 File 派生字段 | 不覆盖编辑 |

### 9.1 启动恢复顺序

1. 打开 DB，检查 schema version、foreign keys、integrity。
2. 完成未结束 migration；失败则不开放素材写 API。
3. 扫描 operations 非终态并恢复上传。
4. cleanup worker 重领过期 lease。
5. 对账 assets 与文件存在性，标记 missing。
6. GC 仅生成 dry-run 候选，启动时绝不自动物理删除。
7. 必要恢复成功后开放写 API。
8. 每个恢复动作写 audit；绝不自动重放 AI 模型调用。

## 10. 迁移与向后兼容

采用 expand → backfill → verify → switch → contract。

**M0 准备：** 核实部署拓扑、owner/auth、数据目录、文件系统、备份；备份 index + 素材目录，记录 asset 数、bytes、hash、引用数。

**M1 只读导入：** 暂停素材写入或维护模式；导入 assets/references；逐文件 hash；缺失/孤儿进入异常清单，不自动删；数量、size、hash 不一致阻断切换。

**M2 新服务端事务 API：** SQLite 唯一权威；旧路由作为 adapter 调新 service；上传、attach、release 全部记录 journal/references/cleanup；先启用查询，不启用 GC execute。

**M3 业务快照服务端化：** 历史 group 生成 revision=1 snapshot；内容不完整时保留旧 localStorage 并人工恢复，禁止覆盖为空；双读校验后服务端成为恢复主源。

**M4 灰度：** shadow audit 对账；观察 unknown operation、cleanup backlog、revision conflict、missing assets；达阈值后禁用旧 JSON 写入，保留只读导出。

**M5 GC：** 至少两个清理周期 dry-run；quarantine 人工核对；零误删验收后单独授权有限 GC execute。

回滚不能简单回滚 DB revision。提供 SQLite snapshot 导出旧 JSON 工具；旧版本不得继续写旧 JSON 成为第二权威。DB 备份恢复必须同时恢复对应素材文件快照。

## 11. 安全与权限

- API 必须绑定 authenticated owner/workspace；若当前是单用户桌面版，也要稳定 installation owner 并限制本机 API 暴露。
- operationId/assetId 不是授权凭据；每次读/挂载/释放校验 owner。
- storage_key 由服务端生成；禁止客户端路径。
- MIME allowlist 外还要校验真实文件头。
- 限制大小、文件数、并发数、owner 配额。
- 日志不得记录 API key、图片二进制或完整敏感 payload。
- GC 管理 API 与普通素材 API 分离；管理员最小权限、二次确认、审计。
- 下载缓存策略必须符合 owner 权限；不可猜 ID 不等于授权。
- DB、WAL、备份、素材目录纳入访问控制和备份加密策略。

## 12. 日志、指标、告警、运维

结构化日志：operationId、operationType、ownerIdHash、assetId、groupId、screenId、from/to status、attempt、errorCode、durationMs、dbRevision、cleanupId、workerId；owner 脱敏。

指标：
- upload 各状态数量、unknown 数、耗时分位；
- DB busy/locked、事务耗时、WAL 大小、磁盘余量；
- available/missing/orphan 数量、reference 数；
- cleanup backlog、最老任务年龄、重试次数；
- GC dry-run 候选量、quarantine 恢复率；
- snapshot revision conflict、checksum mismatch、restore failure。

告警：
- unknown_reconcile 超过 5 分钟；
- cleanup 最老 pending 超过 15 分钟或 retry_wait 持续增长；
- committed ref 指向 missing asset（P0）；
- DB integrity 失败、磁盘空间不足、WAL checkpoint 异常；
- GC 候选异常增长；
- operation key/hash 冲突；
- checksum mismatch 或 revision 回退。

运维：
- 用 SQLite backup API 备份 DB，并备份素材目录及 hash manifest。
- 恢复演练必须验证 DB 与文件集合的同一时间点一致性。
- worker 可暂停，暂停不影响已提交业务读取。
- GC execute feature flag 默认关闭。
- 提供只读诊断命令，不默认修复。

## 13. 自动化故障/并发验收矩阵（34 项）

测试必须使用隔离临时目录和独立测试 DB，不得使用用户真实素材目录。每项同时断言 DB、文件、operation 结果和审计记录。

| ID | 故障/并发场景 | 预期 |
|---|---|---|
| TX-001 | 同 operationId/key/hash 并发上传 | 一个 assetId，结果一致 |
| TX-002 | 同 key 不同文件 hash | 409，原 operation 不变 |
| TX-003 | staging 写到一半 kill | 恢复/隔离，不变 available |
| TX-004 | staging 完成、DB 记录前 kill | hash 对账恢复 |
| TX-005 | final rename 后、DB commit 前 kill | 补登记或 quarantine，不丢文件 |
| TX-006 | DB commit 后丢 HTTP response | 查询返回同 assetId |
| TX-007 | 多文件批次部分失败 | 独立 operation 结果明确 |
| TX-008 | attach 与 release 并发 | 无 lost update/误删 |
| TX-009 | 相同引用并发 attach | 唯一约束去重 |
| TX-010 | shared ref 释放一条 | 另一引用仍可用，不入 cleanup |
| TX-011 | 最后一条引用释放 | delete_pending → cleanup → deleted |
| TX-012 | 相同 release operation 重试 | 重放原终态，不 404 猜成功 |
| TX-013 | 多 asset release 部分失败 | 逐 asset 结果可见 |
| TX-014 | DB transaction rollback | 不 unlink，asset 受保护 |
| TX-015 | unlink 权限拒绝/文件占用 | retry_wait，账本保留 |
| TX-016 | worker rename 后崩溃 | lease 到期重领并收敛 |
| TX-017 | 两 worker 同时 claim | 仅一个 lease owner |
| TX-018 | cleanup ledger 写失败 | 不执行物理删除 |
| TX-019 | DB 无记录的 orphan 文件 | dry-run 候选，保护期后 quarantine |
| TX-020 | GC 候选仍有 committed ref | 二次校验阻止 |
| TX-021 | 上传 active staging lease 时 GC | 不处理该资产 |
| TX-022 | DB 有 asset 但文件缺失 | 标 missing + 告警，不删引用 |
| TX-023 | quarantine restore | 文件/DB 恢复，审计完整 |
| TX-024 | 两客户端同 baseRevision 提交 | 一个成功，一个 409 |
| TX-025 | snapshot checksum 错误 | 422，不更新 current pointer |
| TX-026 | commit 后浏览器崩溃/响应丢失 | operation/snapshot 可恢复 |
| TX-027 | 清理 localStorage/IndexedDB | 服务端 snapshot 可重新下载 |
| TX-028 | restore 延迟期间编辑 prompt | 不覆盖用户编辑 |
| TX-029 | screen delete DB commit 前失败 | screen 未退役，无 cleanup |
| TX-030 | screenId 删除后并发重建 | 唯一约束禁止复用 |
| TX-031 | 两个 Node 进程竞争写同 asset | 无 lost update，busy retry 可控 |
| TX-032 | SQLite WAL crash/restart | integrity 通过，operation 可恢复 |
| TX-033 | 磁盘满/文件系统只读 | 不虚报成功，状态可恢复 |
| TX-034 | recovery 连续执行两次 | 幂等，不重复创建/清理 |

验收门槛：34 项全部通过；进程 kill/restart 覆盖 upload、commit、release、quarantine；多进程测试必须使用独立 Node 进程；任意 committed ref 丢失、误删、revision 回退零容忍；GC execute 在单独授权前关闭。

## 14. 分阶段实施与依赖

| 阶段 | 范围 | 退出条件 |
|---|---|---|
| TX-0 | 确认部署拓扑、owner/auth、文件系统、备份、SQLite 依赖 | SQLite 适用；否则切 PostgreSQL |
| TX-1 | SQLite migration/repository、assets/operations 表、JSON 导入 | 只读对账通过 |
| TX-2 | upload journal、staging/hash/recovery | TX-001..007 通过 |
| TX-3 | references、business snapshot、CAS、screen tombstone | TX-008..010、024..030 通过 |
| TX-4 | release journal、cleanup ledger、worker、quarantine | TX-011..018、023 通过 |
| TX-5 | 双向 reconciliation、GC dry-run/quarantine | TX-019..023 通过；另行授权执行 |
| TX-6 | 客户端 IndexedDB outbox、operation query、revision merge restore | API 稳定且 TX-026..030 通过 |
| TX-7 | 灰度、备份恢复演练、指标告警 | 观测与回滚演练达标 |

依赖：服务端 TX-1 至 TX-5 建立权威能力后，客户端 TX-6 才能启动；GC 物理删除是最后阶段并需独立授权。

## 15. 服务端与客户端责任边界

| 能力 | 服务端必须负责 | 客户端负责 | 不得交给客户端 |
|---|---|---|---|
| Upload journal | 状态、幂等、查询、恢复 | 生成 operationId/key、超时查询 | 判断服务端是否落盘 |
| Asset file | storage_key、校验、落盘、unlink | 选择文件、上传 | 任意路径、物理删除 |
| References | 全量引用、owner、revision、CAS | 提交引用意图、展示 | 权威引用计数 |
| Business commit | manifest、snapshot revision、提交结果 | IndexedDB pending、冲突 UI | 证明 localStorage 已持久化 |
| Release | release operation、shared ref、cleanup job | 发起释放、查询 | 404 推断成功 |
| Cleanup | durable ledger、worker lease、重试、审计 | 展示状态 | 后台重试和 GC |
| GC | 双向对账、dry-run、quarantine、删除授权 | 无 | 任何自动物理删除 |
| Snapshot | 权威 payload、revision、checksum、恢复 API | 本地缓存/outbox/merge | 唯一业务账本 |
| Screen identity | 退役表、唯一约束、删除事务 | 临时 UI ID、处理响应 | localStorage 全局唯一性 |

## 16. 未决风险登记

| ID | 未决项 | 处理要求 |
|---|---|---|
| R-01 | 实际单机/多进程/多主机拓扑未知 | 负责人确认；多主机则 PostgreSQL |
| R-02 | owner/auth 模型未证实 | 明确 owner 解析与授权中间件 |
| R-03 | Electron/浏览器是否共用数据目录未知 | 明确运行形态及写入者 |
| R-04 | Windows/macOS/Linux rename/fsync 语义需验证 | 平台故障注入 |
| R-05 | history result 图片生命周期不在本设计范围 | 明确独立保留契约 |
| R-06 | snapshot payload 体积未测量 | 采样并设配额 |
| R-07 | package lock 中 SQLite 依赖/许可证/打包兼容未核实 | TX-0 检查 |
| R-08 | DB 与文件备份一致性 | 恢复演练 |
| R-09 | 多客户端同时编辑 group | revision CAS + 冲突 UI |
| R-10 | GC 保护期与审批责任人未知 | 单独 policy 审批 |
| R-11 | 数字 screenId 迁移 opaque ID | 双字段迁移与唯一性验证 |
| R-12 | AI 规划请求重试语义 | 不随素材 operation 自动重放 AI |

假设：推荐方案假设首期单机本地可靠文件系统；如不是，必须切换方案。SQLite 与文件 rename/unlink 不能原子提交，journal/ledger 是必需恢复机制，不得声称 ACID 覆盖文件系统。

## 17. 最终设计结论

1. 当前可复用 assetId/安全路径、素材读写、基础引用模型、部分索引原子替换经验及 API 入口。
2. 当前 JSON index + 模块 Promise 锁不能作为完整事务安全架构的最终基础。
3. 推荐 SQLite + 本地文件 + operation journal + 权威 manifest/snapshot + cleanup ledger + recovery worker。
4. 先核实部署拓扑、身份模型和备份事实，再按 TX-1 至 TX-7 实施。
5. 本设计不授权编码；实施必须由负责人审阅后另行授权。
6. 不启动 D1-C2、安装包或客户端协调器编码。

## 附录 A：当前接口映射

| 当前接口 | 现状 | 迁移方向 |
|---|---|---|
| POST /api/detail-assets | 文件 + JSON index 同步创建 | v2 upload operation |
| POST /api/detail-assets/attach | 增加引用，无 journal | snapshot commit 内部处理；旧接口 adapter |
| POST /api/detail-assets/release | 移除引用后同步 unlink | release operation + cleanup worker |
| GET /api/detail-assets/:assetId | 返回二进制，不含完整 refs | 保留下载语义，增加 owner 授权 |
| POST /api/detail-prompts | draft → group attach → draft release 后响应 | 规划完成后发起业务 snapshot commit |

## 附录 B：源码证据索引

- server/core/detail-assets.js:16-23：模块级 Promise 锁。
- server/core/detail-assets.js:54-77：JSON index 读写与临时文件 rename。
- server/core/detail-assets.js:79-99：publicAsset 只公开代表性引用。
- server/core/detail-assets.js:101-145：assetId、先写文件后写索引、best-effort unlink。
- server/core/detail-assets.js:147-185：引用挂载。
- server/core/detail-assets.js:188-235：请求内去重、移除引用、索引先写后 unlink。
- server/core/detail-assets.js:237-259：按 assetId 读取。
- server/routes/assets.routes.js:55-77：上传；79-93：attach；95-109：release；111-125：文件下载。
- server/routes/detail.routes.js:51-68：创建 draft；123-138：group attach、draft release、响应。
- server/core/app-paths.js:63-65：素材目录和 index 路径。
- server/index.js:1-23：当前启动恢复入口。
- src/shared/app-defaults.js:24：DETAIL_GROUPS_KEY。
- src/lib/storage/json-storage.js:1-29：单 key localStorage 读写。
- src/features/detail/detail-group.js:350-420：sanitize 与 load。
- src/features/detail/detail-state.js:184-193：单屏快照提交；257-271：通用 Effect 写入；444-453：一键详情 state 更新；772-778：删除屏顺序；814-845：单屏参考图事务。
- src/features/detail/detail-screen-id.js:20-43：ID 生成与退役；75-83：删除快照构造。
- src/features/detail/detail-asset-persistence.mjs:1-58：draft key、upload/release/restore helper；182-245：异步 restore 回写。
