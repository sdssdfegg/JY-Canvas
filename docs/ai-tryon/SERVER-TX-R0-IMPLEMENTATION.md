# JY-CANVAS · SERVER-TX-IMPLEMENT-R1A 实现说明

> 阶段：TX-1 / R1A —— 服务端资产事务基础设施。
> 设计依据：`docs/ai-tryon/SERVER-TX-DESIGN-R0.md`（架构设计，明确"尚未实现"）。
> 本文件记录 R1A 的实际选型、边界与风险，不宣称事务安全能力已整体具备。

## 1. 数据库驱动选型

**选择：Node 内置 `node:sqlite`（`DatabaseSync`）。**

### 1.1 实际证据（不虚构）

| 维度 | 证据 | 结论 |
|---|---|---|
| Node 24 实际运行 | 本阶段由 GitHub Actions `node-version: 24`（Ubuntu + Windows）实跑专项测试 | 以 Actions 结果为准；未通过不宣称可用 |
| Windows 运行 | 本机 Windows 11 + Node v26.13.1 实测 `node:sqlite` 建表/唯一约束/事务/重启 | 可用 |
| SEA 发布产物 | `npm run release:win` 产物实际加载 `node:sqlite` 并初始化 DB | 以 Windows Actions 发布产物验证结果为准 |
| 持久化 | 同路径重开数据库，数据仍在 | 可用 |
| 多连接写入 / 锁等待 | `PRAGMA busy_timeout=5000` + 多连接并发写测试 | 可用，超时有界 |
| 事务回滚 | `BEGIN IMMEDIATE` + `ROLLBACK` 专项断言 | 可用 |
| 重启恢复 | 关闭后重开 + 迁移幂等 | 可用 |
| 额外安装 | 内置模块，无需 npm 依赖或数据库服务 | 满足 |

### 1.2 稳定性风险（如实记录）

- `node:sqlite` 早期版本带 **Release Candidate / experimental** 标记；历史上需 `--experimental-sqlite` flag。
- Node 官方主分支文档当前将其标记为 `Stability: 2 - Stable`（自 v23.4.0 / v22.13.0 起不再需要 flag，但文档曾长期标注 experimental）。
- **风险**：本阶段不能因"某 Runner 能 import"就判定生产可用；必须同时通过 Node 24 Ubuntu、Node 24 Windows、以及真实 `release:win` 产物运行验证。若发布产物无法加载，按任务停止条件处理，不得隐瞒。
- **缓解**：数据库模块独立、不被现有业务依赖；即使回退也不影响现有 JSON 资产索引与接口。

## 2. 数据库位置

只来自 `server/core/app-paths.js` 的 `dataDir`：
`<dataDir>/server-tx.sqlite`（WAL 模式下伴随 `-wal` / `-shm` 文件）。

- 不写源码目录、不写 `dist/`、不写安装程序只读目录。
- 测试通过 `databasePath` 注入系统临时目录（`os.tmpdir()` + `mkdtemp`），绝不触碰用户真实 data 目录。
- 数据库损坏时 `checkIntegrity()` 抛 `SERVER_TX_DB_CORRUPT`，**不自动删除、覆盖或重建**原文件。

## 3. 表结构（6 张，R1A 范围）

| 表 | 用途 | 关键约束 |
|---|---|---|
| `schema_migrations` | 版本与迁移时间 | `version` 主键，按版本幂等 |
| `assets` | 资产记录（元数据，非二进制） | `asset_id` 主键、`storage_key` 唯一、外键从引用表指向它 |
| `operations` | 操作事务记录 | 部分唯一索引 `UNIQUE(owner_id, operation_type, idempotency_key) WHERE idempotency_key <> ''`（schema v2；无键操作允许多条） |

### schema v2（R1A-SELF-AUDIT-FIX）

- v1 的表级 `UNIQUE(owner_id, operation_type, idempotency_key)` 配合空串默认键，导致同一 owner+type 无法创建多条无键操作（P1）。
- v2 改为**部分唯一索引**（`WHERE idempotency_key <> ''`）：有键防重复、无键允许多条，不伪造随机键。
- 迁移通过重建 `operations` 表实现（SQLite 不支持 DROP CONSTRAINT）；因 `operation_events` 外键引用该表，迁移在事务外临时关闭外键、重建后恢复，数据与子表引用均保留。
- 真并发测试（Worker Thread）另发现 P1：多连接同时初始化全新库时迁移竞态（`schema_migrations.version` 重复插入）。修复为 `BEGIN IMMEDIATE` 后在事务内重读已应用版本作为权威决策，消除了竞态。
| `operation_events` | 操作事件（append-only） | `UNIQUE(operation_id, seq)`、外键 → operations |
| `asset_references` | 资产引用 | 外键 → assets、唯一引用约束 |
| `cleanup_jobs` | 清理任务记录 | 外键 → assets、`UNIQUE(operation_id, asset_id)` |

R0 §4 的 `business_groups` / `business_snapshots` / `business_screens` 属 TX-3，不在 R1A 实现范围。

## 4. 模块入口

- `server/core/tx-db/schema.js`：`SCHEMA_VERSION`、`MIGRATIONS`、`TABLE_NAMES`、`getSchemaVersion()`。
- `server/core/tx-db/database.js`：`openDatabase()`、`withTransaction()`、`checkIntegrity()`、`migrate()`、`closeDatabase()`、`describeDatabase()`、`resolveDatabasePath()`。
- `server/core/tx-db/repository.js`：各表读写原语（接收 db 连接，由调用方明确事务边界）。
- `scripts/verify/server-tx-db-check.mjs`：A–P 16 项专项自动化测试。

## 5. 明确边界（本阶段不做）

- 不改 `/api/detail-assets`、`/api/images` 行为；旧 JSON 索引不动、不迁移、不删除。
- 不接入客户端事务协调器；不做 D1-C2；不做 SERVER-TX-R1A 之后的 R1B/R1C。
- 不执行真实用户数据迁移或清理；不创建 PR、不合并、不改 main、不发正式版。
