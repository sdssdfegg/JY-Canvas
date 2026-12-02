// 一键跑完全部验证脚本（`npm test` / `pnpm test` 的入口）。
//
// 为什么需要它：这些脚本以前只能手工逐个敲，等于"测试写了但没人跑"。
// 现在有一个统一入口：顺序执行、汇总结果、任何一个失败就以非 0 退出（能被 CI 拦住）。
//
// 用法：
//   node scripts/verify/run-all.mjs                 # 全部
//   node scripts/verify/run-all.mjs --only history  # 只跑名字含 history 的
//   node scripts/verify/run-all.mjs --skip-launcher # 跳过启动器检查（会起子进程，较慢）
//   node scripts/verify/run-all.mjs --json          # 输出机器可读结果
//   node scripts/verify/run-all.mjs --list          # 只打印这次会跑哪些脚本，不执行
//   node scripts/verify/run-all.mjs --jobs 4        # 并发调度（默认 1=纯串行；仅互不踩共享资源的脚本并发，
//                                                   #   ROOT/data 与端口撞车组仍串行，判定语义零变化）
//   node scripts/verify/run-all.mjs --fast          # 只跑纯源码/逻辑快速子集（给提交前钩子用，
//                                                   #   避开需起服务/VAE/网络 mock 的慢脚本）
//
// 注意：部分脚本需要本地 8787 在跑才能验证浏览器行为；不在跑时会自行跳过浏览器部分，
// 不影响整体通过（会在结果里标注 skipped）。

import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const VERIFY_DIR = path.join(ROOT, "scripts", "verify");
const NODE = process.execPath; // 用当前运行时，保证与跑脚本的是同一个 node

/**
 * 执行顺序有意设计：先便宜且纯逻辑的，再跑要起进程/浏览器、较慢的，
 * 这样出错时能最快给出反馈。
 *
 * 说明：`crop-geometry-page.js` 与 `error-boundary-page.jsx` 是**浏览器侧模块**
 * （由其它脚本或手工 import 到页面里跑），不是可独立执行的脚本，因此不在本列表内。
 *
 * 每个脚本都自带测试实例（自己起服务、自己的沙盒数据目录、跑完自己收），
 * 所以这里顺序执行即可，不依赖你本机 8787 上是否开着开发服务。
 */
const ORDER = [
  "run-node-check",
  "image-host-allowlist-check",
  // 2026-09-30：把 `V11维护文档/02-重复功能同步登记表.md` 里可机器判定的两条搬进门禁。
  // 两个都是纯源码/纯逻辑检查，跑得很快，所以排在起进程的那批脚本之前。
  // shared-ui-duplication：跨文件同名组件的棘轮（存量记账、新增即失败；
  //   另外额外报告同名两份实现是否已经分叉）。
  "shared-ui-duplication-check",
  // V4.0 规范（2026-10-13）：文档绝对路径卫生 —— 扫描 README / docs / 根目录 md
  // 里写死的本机绝对路径，显形并计数（warn-only，退出码恒 0；是否升级硬门禁见 P1-002-B 评估单）。
  // 与 docs-path-check.mjs 的「告警型、退出码恒 0、不判红」口径一致，避免双真相源。
  // 纯文本扫描，跑得飞快，排在起进程的那批之前。
  "docs-path-check",
  // V121（2026-10-19）：封装种子机制静态门禁——release-seed.js 导出三函数、storage-store 链路含
  // importReleaseSeed、白名单/剥凭据字段清单与执行单 §1.2 一致、仅空库守卫+一次性标记、构建脚本
  // JINGYIN_SEED_FILE 复制点早于 generate-static-assets。纯源码静态断言、<1s、不依赖运行服务。
  "release-seed-check",
  // V123（2026-10-21）：封装自动同步门禁——api/seed.js 薄封装 + release-seed.js 无裸 fetch +
  // server 路由非 public 守卫 + app.js 注册 + secure-win-release 默认读取仓库 seed/manifest.json +
  // （若仓库已生成）seed/manifest.json 过 schema 校验。纯源码静态断言、<1s、不依赖运行服务。
  "release-seed-sync-check",
  // V122（2026-10-20）：验证基建防复发门禁 —— 凡 spawn server/index.js 的测试实例脚本必须显式
  // NODE_ENV: "development"（对 dist/.release-mode 免疫），并反向断言 server/index.js 的
  // marker→production 逻辑仍在。纯静态、<1s、不依赖运行服务，进提交钩子快速子集（--fast 33→34）。
  "verify-dev-mode-check",
  // V75（2026-10-17）：旧按钮类棘轮门禁 —— 扫 src/**/*.jsx 旧类用量 + src/**/*.css 旧类行首定义，
  // 存量记账、只拦新增（与 hardcoded-color 同款棘轮）。纯源码扫描，跑得飞快，排在这批纯扫描里。
  "legacy-button-ratchet-check",
  // V74（2026-10-17）：硬编码 hex 颜色棘轮门禁 —— 扫 src/**/*.css 统计 hex 颜色数，
  // 存量记账、只拦新增（某文件 hex 数 > 基线即判红；< 基线只报 improved；基线陈旧判 stale）；
  // 不扫 .jsx 内联 style（动态色合法）。纯源码扫描，跑得飞快（<1s），排在这批纯扫描里。
  "hardcoded-color-check",
  // V178（2026-11-07）：单主题语义令牌覆盖护栏 —— 静态、零依赖叶子，只读
  // src/styles/tokens.css，断言 :root 默认暗色（单主题）的颜色语义
  // 令牌键集合齐全（缺/多一键即判红）。纯文本解析 <1s，不进浏览器，进提交钩子快速子集。
  "theme-token-parity-check",
  // V180（2026-11-07）：硬编码颜色棘轮自测护栏 —— 在 mkdtemp 临时目录构造 6 个场景，复制修复后的
  // 真实 hardcoded-color-check.mjs 后用 spawnSync 跑它，断言 exit code 与 JSON report 字段，结束
  // rmSync 清理。纯进程内 + 6 次快子进程（<1s），不碰真实 src/ 与基线数字，进提交钩子快速子集。
  "hardcoded-color-ratchet-selftest",
  // V11-RF-019 交付物：前端跨文件同名**顶层函数**棘轮（camelCase 函数，与上面组件的
  //   PascalCase 判据互补；两者允许重叠，如 ReferenceThumbTray 两边都命中，重叠不代表冲突）。
  //   提取逻辑收在 lib/frontend-sources.mjs，与审计脚本共用一份，避免两套正则各自漂移。
  //   额外带「扫描范围漂移」自检：基线口径与当前口径不一致即判红（98/104/22 三次数字反复
  //   的根因就是口径漂移静默改了结论）。存量 22 条记账、新增即失败。纯源码检查，跑得快。
  "frontend-duplication-check",
  // P7-1（2026-10-16）：API 分层门禁 —— AGENTS.md 第 5 条「不要在页面组件里散写 fetch」
  // 的机器版。扫 src/** 里绕过 src/api/** 准入层的裸 `fetch(` 调用，基线棘轮
  // （存量 9 条记账、新增即失败、修好了不刷基线判 stale）。纯源码扫描，跑得飞快，
  // 与上面两个 duplication 检查同族，排在同一梯队。
  "api-layering-check",
  // P7-2（2026-10-16）：死导出门禁 —— 挑出「写了却没人用」的导出
  // （无人具名 import、模块没被整包引入、自己文件里也没在用）。同样走基线棘轮，
  // 存量 11 条记账、新增即失败、清理了不刷基线判 stale。纯源码扫描（复用
  // lib/frontend-sources.mjs 的文件列表，口径与 019 一致），无子进程，跑得飞快。
  "dead-export-check",
  // P7-3（2026-10-16）：体量棘轮 —— 给「文件行数」和「单函数行数」装只许降、不许升的闸。
  // Perf/体量退化此前是全仓唯一没有门禁亮灯的维度：加功能时在某个大文件里多写 80 行，
  // 评审看不出来，半年后又是一颗巨石。上升判红（逼你确认一次，必要就 --update 写明理由），
  // 下降只报告。超过绝对上限（文件 2500 / 函数 600 行）进 overBudget **只报告不拦**：
  // 那是「要不要开拆分单」的决策信息，不该冒充回归。纯源码扫描，无子进程。
  "size-ratchet-check",
  // P7-5（2026-10-16）：依赖方向白名单 —— 回答「板块 A 能不能 import 板块 B」。
  // 与上面几条同属静态解析，但不重复做环检测（那是 source-hygiene 的活儿）：
  // 环检测是底线（出环就崩），方向门禁管的是"合法却该被审视"的边 ——
  // `outfit → auth`、`reference-remix → detail` 这类不会崩，但会把板块长期焊死。
  // 存量 24 个方向记账、出现新方向判红（必须写明 reason）、方向消失判 stale。
  // `src/shared/**` 不计（共享层本就给所有 feature 用）。
  "dependency-direction-check",
  // P7-4（2026-10-16）：产物体积预算 —— 给 vite build 产物设硬上限（单 chunk ≤ 300 kB、
  // 合计 ≤ 1120 kB）。体量棘轮管的是源码行数，这条管的是"打包后要下多少字节"：
  // 误引入一个大依赖时光看源码 diff 是看不出来的，只有产物 size 会说话。
  // **刻意不进 --fast / pre-commit**：它依赖 dist/ 构建产物，而 dist/ 不入库 ——
  // 提交前若刚改完源码没重新 build，量到的就是过期数字（脚本会标注 staleBuild），
  // 拿过期数字卡提交既不负责也容易被人当成噪声关掉。归全量 `npm test` / CI
  // （CI 里先 build 再 check，顺序天然正确）。dist 不存在时跳过且退出 0。
  "bundle-budget-check",
  // 2026-10-03 新增：源码字节卫生（NUL / 控制字符 / 非法 UTF-8）。
  // 起因是 RF-078-b 给 outfit-workflow.jsx 的注释混进二进制垃圾 —— 运行无感
  // （build/ESLint 全绿）却让 grep 把整块巨石判为 binary，审计能力静默失效。
  // 无基线无棘轮，纯字节扫描，跑得飞快。
  "source-hygiene-check",
  // BUG02（2026-10-16）：渲染期 TDZ 门禁 —— 用 espree 扫 App() 渲染期前向引用（const/let），
  // 拦住「build 通过但首次渲染必崩」的合入。纯解析、无子进程、无基线（门槛 0），进提交钩子。
  "main-render-tdz-check",
  // 阶段最终验收：分屏稳定 ID 单调不复用 + 已删除屏旧异步结果丢弃（模拟延迟，无真实模型）。
  "detail-screen-id-check",
  "detail-count-sync-check",
  // 按屏图片策略：需求/场景主导屏不放产品图、参考图优先（2026-11-30）。
  "detail-screen-image-policy-check",
  // D1-B：详情素材服务端持久化、资产引用保护、路径安全与前端引用契约（HTTP 集成测试，无真实模型）。
  "detail-asset-persistence-check",
  "detail-screen-reference-check",
  // SERVER-TX-IMPLEMENT-R1A：服务端资产事务基础设施 A–P 16 项（node:sqlite，
  // 独立临时 DB，不触碰用户 data 目录）。纯进程内、无需起服务，ORDER/FAST_ORDER 双登记。
  "server-tx-db-check",
  // SERVER-TX-R1B：本地安装身份基础设施专项（真 Worker 并发初始化 + ownerId 校验）。
  "server-tx-r1b-identity-check",
  // SERVER-TX-R1B-R2：确定性屏障竞争测试 + 系统错误分类（真实 initialize 流程注入点）。
  "server-tx-r1b-barrier-check",
  // SERVER-TX-R1C：本地数据备份与恢复基础设施专项（临时目录，真实备份-破坏-恢复-对比）。
  "server-tx-r1c-backup-check",
  // SERVER-TX-R1C-HARDENING：P0 默认参数/路径穿越 + P1 素材一致性补强。
  "server-tx-r1c-hardening-check",
  // SERVER-TX-R1C-SYMLINK：备份目录符号链接安全（真实攻击 + 平台能力受限时注入验证）。
  "server-tx-r1c-symlink-check",
  // SERVER-TX-TX1：JSON→SQLite 真实迁移专项（A-P，临时目录，真实备份-破坏-恢复对比）。
  "server-tx-tx1-migration-check",
  // SERVER-TX-TX1-FORCE-CLAIM：force 不得绕过未超时 migrating 的并发测试。
  "server-tx-tx1-force-claim-check",
  // auth-key-parity：前后端 KEY 清洗规则逐用例一致（登记表第 13 行"后续可抽共享测试用例"）。
  // runtime-config-baseline：守住 server/core/runtime-config.js 的默认值
  // （超时 / 并发 / 缓存策略都是历史实测调校出来的，改了不报错、只改出图行为，
  //   所以必须能被自动发现）。跑得很快，排在起进程的那批之前。
  "runtime-config-baseline-check",
  "auth-key-parity-check",
  // V11-RF-101 硬性交付物：出图并发状态只能各有一处定义点（在 server/core/image-concurrency.js 内）；
  // 复用 V11-RF-010 的真相源收集器，将来 routes/** 自建第二份会被自动抓红。纯源码检查，跑得快。
  "state-singleton-check",
  // V11-RF-016 交付物：服务端跨文件同名顶层函数棘轮（存量记账、新增即失败、违规点名两处文件:行号）；
  // 复用 V11-RF-010 的真相源收集器，将来 routes/shared/** 复制一份会被自动抓红。纯源码检查，跑得快。
  "server-duplication-check",
  // V11-RF-011 交付物：app-paths 的 rootDir 在源码兜底分支必须等于仓库根，
  // 且 dataDir/日志目录/uploadTempDir 都落在 rootDir 下；JINGYIN_RELEASE_ROOT 仍最高优先。
  // 纯进程内断言（不 spawn），跑得快，排在起进程的那批之前。
  "app-paths-check",
  // V11-RF-018 交付物：相对导入路径存在性门禁（血案直接解药 ——
  // RF-116 把 app-bootstrap 搬进 core/ 后写成 ./static-assets.generated.js，
  // 启动直接 ERR_MODULE_NOT_FOUND，而当时所有门禁都抓不到）。
  // 只扫 server/** 源码里写死的 import/export/import() 字面量说明符，
  // 复用 RF-010 的真相源收集器，将来 server/routes/** 写错同样自动点名。
  // 无基线无棘轮：坏路径任何时刻都是错。纯源码检查，跑得很快。
  "import-path-check",
  "history-repair-check",
  "history-integrity-check",
  "local-edit-ratio-check",
  "local-edit-base-file-check",
  // 2026-10-27：标注式 AI 编辑坐标内核验收（纯逻辑、<1s、不碰 ROOT/data），
  // 守「缩放/弹窗尺寸变化后标注坐标不变」与四种形状绘制坐标正确。
  "annotation-geometry-check",
  // V143（2026-10-28）：AI 无限画布 Agent 无头验收 —— 动作白名单 fail-closed、ref 代号解析、
  // 前后端动作契约一致、服务端规划器（fetch 桩：json_object 降级重试 / Markdown 围栏解析 / 缺 Key 拒绝）。
  // 纯逻辑 <1s，不起服务、不联网、不扣费（端到端出图仍需真实 Key，留给浏览器实测）。
  "ai-canvas-agent-check",
  // V143（2026-10-29）：画布 Agent 的**路由级**验收（起最小 express 实例、真实 HTTP 打进去）——
  // 补单元测试够不到的两层：路由是否真挂上、响应字段是否传全（prompter 的 prompts 曾漏传）。
  // 数据走临时沙盒（JINGYIN_RELEASE_ROOT），不碰用户 data/，纯进程内 <1s。
  "ai-canvas-agent-route-check",
  // V143（2026-10-28）：AI 无限画布**工作流引擎**无头验收 —— 拓扑排序（线性链/菱形/环/自环/
  // 重复边/悬空边）、有环拒绝执行（防无限循环）、gen→gen 链式多轮输入解析。纯逻辑 <1s。
  "ai-canvas-workflow-check",
  // V144（2026-10-29）：画布节点类型体系 + 数据总线 + fail-closed 连线校验（纯逻辑 <1s）。
  "ai-canvas-nodes-check",
  // V144（2026-10-29）：outfit 节点 payload 构造对齐校验（防丢参）（<1s）。
  "ai-canvas-node-outfit-check",
  // V143（2026-10-29）：生成结果**版本管理**验收 —— 追加/上限丢最旧/空地址判失败/
  // 下标越界夹取/切换版本/版本摘要，外加「store 必须走 appendVersion」源码钉桩。纯逻辑 <1s。
  "ai-canvas-versions-check",
  // V143（2026-10-29）：画布持久化**失败可见化**验收 —— 各浏览器配额错误识别、中文处置建议、
  // 占用估算，外加两条钉桩：必须用能带回异常的写入函数 + 必须有防「写→dispatch→再写」循环守卫。
  "ai-canvas-storage-guard-check",
  // V143（2026-10-29）：画布**导入/导出**验收 —— 往返无损、七类不可信输入拒绝、
  // 脏节点与悬空边丢弃并计数、id 重生成防撞车、体量上限、缺字段兜底。纯逻辑 <1s。
  "ai-canvas-transfer-check",
  // V143（2026-10-29）：生成节点**出图参数**（模型/尺寸/比例）验收 —— 三级优先级、
  // 逐字段独立回退、脏值当未设置，外加钉桩：选项须与服务端 CHANNEL_IMAGE_SIZES / 模型
  // ratios 一致（服务端对不支持取值是静默降级而非报错，只能在这一侧钉死）。纯逻辑 <1s。
  "ai-canvas-params-check",
  // V157 后续修复（2026-11-01）：画布生成「结果地址提取」无头验收——钉 images[0] 走 imageSourceFromResult，
  // 不再误读 first.url（扁平字段恒为 undefined → 抛"图片地址为空"）。纯逻辑 <1s。
  "ai-canvas-generation-result-check",
  // 2026-11-01：画布 Agent 面板新增「生图模型 + 渠道」下拉，并套用到新建生成节点——验收 applyCanvasAgentPlan
  // 写入 model/channelId + orchestrator 透传（<1s）。
  "ai-canvas-agent-genmodel-check",
  "resize-long-edge-check",
  "generation-error-check",
  "reference-gate-check",
  // 2026-10-07：V39 引入的参考生图策略验收脚本，纯逻辑、跑得快，需登记进顺序表，
  // 否则 run-all-check 的「顺序表覆盖所有磁盘脚本」断言会点名漏登。
  "reference-policy-verify",
  "batch-prompt-passthrough-check",
  "connection-test-check",
  "http-mock-check",
  "generation-failure-path-check",
  "outfit-defer-autosave-check",
  "pro-wire-check",
  "error-boundary-check",
  // 2026-09-29：TT Image 2.5 的 Subdirect 线路改走 JSON + image_urls
  // （中转计费表达式只解析 JSON 请求体，multipart 读不到 channelId 会落默认档）。
  // 该脚本是这条链路的请求形状断言，之前漏登记在顺序表里，run-all-check 会点名。
  "tt25-subdirect-wire-check",
  "routing-check",
  "ui-duplication-check",
  "modal-shell-check",
  // 2026-10-16：前端专项F 收尾（统筹补注册）——批量底栏高度一致性浏览器实测
  // （依次切 5 板块 + 新建页，.rightTools top 极差 ≤2px、无「已切换到」toast）。
  // 浏览器类只进全量，不进 --fast。
  "composer-stable-height-check",
  "quickgen-prompt-passthrough-check",
  // V206（2026-11-11）：快捷生成切换 OOM 修复门禁——CachedImage 预加载须「视口门控 + 全局并发上限(≤4)」
  // 且去掉强制 decode()；画廊首屏渲染须限量（visibleTail + slice）+ 加载更多，且数据层不得截断
  // （loadHistoryResults / storage-store / /api/history 不得 slice）。纯源码静态断言 <1s（FAST_ORDER 同时登记）。
  "quickgen-image-budget-check",
  // 2026-09-26：批量换装结构化意图 + 唯一精简提示词编译器。
  // 前者是纯逻辑断言（七种部位组合 / 层级 / 穿法 / 事实过滤 / 字符数）；
  // 后者用本地 mock 上游钉住"结构化意图真的进了发给模型的最终提示词"。
  "outfit-intent-check",
  "outfit-intent-request-check",
  // 2026-09-26：精修页「结果图中线剪裁成两张」（3.0 同口径的开关 + 两张半图真的落盘）。
  "white-refine-split-check",
  // 2026-09-26：服装精修结构化意图（对称/衣摆/版型/用户补充）+ 唯一精简提示词编译器。
  "retouch-intent-check",
  "retouch-intent-request-check",
  // 2026-10-16：前端专项E 收尾（统筹补注册）——「正反」开关 UI 联动浏览器实测
  // （起服务 + tabbit：开→插入【正反视图】段+比例 4:3、关→移除+恢复开启前比例）。
  // 浏览器类只进全量，不进 --fast。
  "retouch-frontback-check",
  // 2026-10-16：详情 v2 视觉风格包「关闭（off）」选项。纯逻辑：规则层 off 短路
  // （stylePackForGroup → pack:null、buildSkillPackV2 → null、buildStylePackRound 判空）+
  // 中间件集成（v2-off 含主图首屏无风格锁/无变体、stylePack 缺省、与 v1 输出等价）+
  // auto/S1–S8/平台禁配回落回归 + 源码钉桩（detail-ai 判空 / middleware 归一 / 前端放行 off）。
  "detail-stylepack-off-check",
  // V202（2026-11-10）：详情创作阶段 3B 三道新门禁——纯逻辑、零模型、零上游，进提交钩子快速子集。
  "mode-c-purity-check",
  "option-effect-check",
  "frozen-prompt-parity-check",
  // V202（2026-11-10）：详情创作 B4 质检上限门禁——MAX_AUTO_FIX=1、循环以常量为界、模型调用封顶 ≤2 次，进提交钩子快速子集。
  "qc-ceiling-check",
  // V209（2026-11-12）：详情创作参数链断点门禁——参考图链路 / textModel 透传 / 质检行业边界全链不丢，纯逻辑+源码静态断言，零上游，进提交钩子快速子集。
  "planning-parameter-chain-check",
  // S0（2026-11-14）：修正 V210 遗留登记缺陷 —— 该脚本自 V210 起在 FAST_ORDER 重复两次、
  // ORDER 零登记，导致全量 npm run test 根本不跑它、--fast 计数虚高 1。
  "planning-timeout-feedback-check",
  // S0（2026-11-14）：底层阻断清零四道门禁（纯逻辑 / 沙盒 data 根 / 零上游零 KEY，
  // 每条断言带负向对照 + indexOf>=0 锚点守卫），ORDER 与 FAST_ORDER 双数组同时登记。
  "s0-vision-input-check",
  "s0-module-resolution-check",
  "s0-no-recharge-check",
  "s0-prompt-guard-baseline-check",
  // V212（2026-11-13）：基础参数面板 → 参数链 → frozenPrompt 门禁——证明左列 15 控件 + 4 文本域真进
  // TRACED_OPTION_KEYS → appliedOptions → globalLock → ScreenSpec → frozenPrompt（basicParams 优先、回退 productData.fields），
  // 改一个选项编译提示词必变；纯逻辑、零模型、零上游，进提交钩子快速子集。
  "detail-studio-basic-params-chain-check",
  // V214（2026-11-14）：可选详情内容板块全链路门禁——前端序列化 → payload 条件注入 →
  // AI 白名单与指令 → middleware 兜底映射与每屏 text；含负向对照、运行时实证与基线棘轮。
  "detail-sections-chain-check",
  // V2 S1-a（2026-11-15）：规划链门禁先行——A 组现行不变量 / B 组 Skill 真实进模型请求体
  // （fetch 内存探针捕获 textPayload）/ C 组 S1-b 前瞻契约基线棘轮 / G-2 与种子字节哈希硬锁。
  "detail-v2-planning-chain-check",
  // V2-AGENT-EXECUTION-CLOSURE P1：SKILL.md 正文↔runtime directive 一致性门禁——关键专业锚点双命中 +
  // 模拟遗漏同步负向对照，防"正文升级、运行时仍旧规则"；纯静态零上游，双数组登记。
  "detail-v2-skill-directive-sync-check",
  // S2-C / V2-ARCH（2026-11-18）：四层控制框架工程链门禁——控制报告产出 / 四字段贯通证据 /
  // 占位态不固化 / 单一决策源 / 编译审计基线 + 5 组真实篡改负向对照；纯运行时零上游，双数组登记。
  "detail-v2-control-chain-check",
  // V219 / S2-A（2026-11-17）：阶段 A 专业资产门禁——8 Skill + Agent 三件套 + 2 Schema + 注册表 +
  // 测试集齐备、G-2/v2/活壳/skillModuleV2 字节哈希硬锁、≥3 负向对照，纯静态零上游，双数组登记。
  "detail-v2-assets-check",
  // V218（2026-11-16）：一键详情工程线 P0/P1 固化门禁——Vite mock React hooks 真实驱动
  // useDetailState（并发连点锁 / abort 复位 / catch 补拉）+ postForm parity + prompt 白名单 +
  // 会话态契约 + 4 条负向对照，零上游零 KEY，ORDER 与 FAST_ORDER 双数组同时登记。
  "detail-v2-engineering-chain-check",
  // V212-R1（2026-11-13）：生图结果回写状态机端到端门禁——registerBatch→begin→result 三终态 +
  // 旧 canTransition guard 静态判红 + ≥7 条负向对照；沙盒 data 根、零上游，进 --fast 快速子集。
  "detail-studio-generation-writeback-check",
  // DETAIL-STUDIO-FRAMEWORK：工作区入口 + 一键策划真实数据流（mock 上游、临时目录）。
  "detail-studio-framework-check",
  // V212-R1（2026-11-13）：生图 FormData 字段集同构 / deferAutoSave 数据边界 / 结果目录隔离 /
  // 结果可见性门禁——共享构造器 vs 一键详情 vs 服务端单屏编辑逐项比对 + 动态 FormData 构造，
  // 纯静态与 Node 原生 API、零上游，进 --fast 快速子集。
  "detail-studio-image-form-parity-check",
  // V202（2026-11-10）：阶段 3B B5 行业策略包门禁——cleaning 不误判为 home + 三包四字段齐备 + 覆盖层不覆盖 BASE，进提交钩子快速子集。
  "industry-strategy-match-check",
  // V205（2026-11-11）：阶段 3C 专业能力内容层资产契约门禁——行业四字段/案例库/禁词表/platform/参考图角色齐备，纯逻辑零上游，进提交钩子快速子集。
  "skill-asset-contract-check",
  // V204（2026-11-11）：阶段 5 单屏隔离门禁——编辑第 5 屏只产该屏 1 任务、其他屏 task 数不变、
  // planning 未重跑（frozenPrompts 字节不变）、缺 versionId 被拒、同屏同 versionId 幂等跳过。纯逻辑、沙盒 data 根（--fast 59→60）。
  "screen-edit-isolation-check",
  // V204（2026-11-11）：阶段 5 版本幂等门禁——同屏连续两次生成（同提示词、不同 versionId）产出
  // 两任务/两版本/两图、不命中旧账本、缺 versionId 被拒。纯逻辑、沙盒 data 根（--fast 60→61）。
  "version-idempotency-check",
  // V208（2026-11-12）：Tool 抽象底座 parity 门禁——7 个 Tool 元数据齐全 + 确定性 Tool
  // 直接调用 vs dispatchTool 字节一致 + 4 条负向对照。纯逻辑、沙盒 data 根、零上游（--fast 71→72）。
  "tool-parity-check",
  // V203（2026-11-11，V204 任务 5 固化）：通用任务核心 task-store-core 六机制单测（写临时目录、零上游）。
  "v203-core-smoke",
  // V203（2026-11-11，V204 任务 5 固化）：编排层幂等/失败隔离/有限重试/不确定请求/断点恢复/取消
  // 验收（mock generator、沙盒 data 根、零端口、<1s），与上面核心单测同族，排在此处。
  "v203-orchestrator-smoke",
  // 2026-10-16：上条的浏览器实测（起服务 + tabbit 真实浏览器）：v1 禁用 / v2 出现 off 选项 /
  // 选中 off / 保存预设刷新回载仍 off / 切回 v1 仍禁用。不起服务的进不了 --fast，只进全量表。
  "detail-stylepack-off-browser-check",
  // V157（2026-11-01）：画布生成节点 Inspector 浏览器实测（起服务 + tabbit 真实浏览器）：
  // 选中节点后属性面板内 模型/渠道/尺寸/比例 四控件均真实可见（几何断言，非"元素存在"），
  // 切换模型渠道列表变化，且节点卡片 NodeBody 内已无可编辑下拉（旧溢出裁剪缺陷已消除）。
  // 浏览器类只进全量，不进 --fast。
  "ai-canvas-inspector-browser-check",
  "lint-ratchet-check",
  "run-all-check",
  "check-launcher",
  // V186（2026-11-07）：跨应用令牌契约护栏（纯文本静态断言 <1s），进提交钩子快速子集（--fast 56→57）。
  "token-contract-check",
  // V194（2026-11-08）：侧栏折叠交互契约静态护栏（纯文本静态断言 <1s，零依赖叶子），进提交钩子快速子集（--fast 57→58）。
  "sidebar-collapse-check",
  // V195（2026-11-08）：其余模块模板接入契约与棘轮防反弹静态护栏（纯文本静态断言 <1s，零依赖叶子），进提交钩子快速子集（--fast 58→59）。
  "module-template-check"
];

/**
 * 快速子集（`--fast`）：只跑纯源码 / 纯逻辑、用 `spawn`（非 `spawnSync`）且不需要起本地服务、
 * 不做 VAE / 网络 mock 的脚本。用于提交前钩子——全量 run-all 在本仓库要跑 ~8 分钟
 * （generation-failure-path / pro-wire / http-mock / connection-test 等会起子进程或做重活），
 * 不适合卡在每次 commit 上；而且 `lint-ratchet-check` / `run-all-check` 内部走 `spawnSync`，
 * 在个别环境（含本沙箱）会偶发 EBUSY，故不放进提交钩子，改由完整 `npm run check` / CI 覆盖。
 * 这里的每一项都是「改完代码立刻能发现回归」的廉价门禁；慢脚本与 lint/元检查留给 CI。
 * 注意：FAST_ORDER 只挑快且稳定的脚本，新增快速脚本时同步加进来。
 */
const FAST_ORDER = [
  "run-node-check",
  "image-host-allowlist-check",
  "shared-ui-duplication-check",
  "frontend-duplication-check",
  // P7-1 API 分层门禁：纯源码扫描 + 基线棘轮，无子进程、无需起服务（<1s），
  // 改一行 fetch 就能立刻发现，正合提交钩子的定位。
  "api-layering-check",
  // P7-2 死导出门禁：同样是纯源码扫描 + 基线棘轮，无子进程（<1s）。api-layering 拦的是
  // 「绕过准入层」，这条拦的是「导出没人用」，两者都是靠自律撑不住的规则，一起进提交钩子。
  "dead-export-check",
  // P7-3 体量棘轮：同样是纯源码扫描（行数 + 花括号配平），无子进程。进提交钩子是有意的——
  // 「只许降不许升」只有卡在写代码的那一刻才有约束力，攒到 CI 再报就已经长回去了。
  "size-ratchet-check",
  // P7-5 依赖方向：静态解析 import 说明符 + 白名单比对，无子进程（<1s）。
  // 它的价值窗口就是"写那行新 import 的一刻"——等到 CI 再报，横向依赖已经落地一个月了。
  "dependency-direction-check",
  "source-hygiene-check",
  // BUG02 渲染期 TDZ 门禁：纯解析、无子进程（<1s），改一行就崩的 TDZ 立刻发现，正合提交钩子。
  "main-render-tdz-check",
  "detail-screen-id-check",
  "detail-count-sync-check",
  "detail-screen-image-policy-check",
  "server-tx-db-check",
  "server-tx-r1b-identity-check",
  "server-tx-r1b-barrier-check",
  "server-tx-r1c-backup-check",
  "server-tx-r1c-hardening-check",
  "server-tx-r1c-symlink-check",
  "server-tx-tx1-migration-check",
  "server-tx-tx1-force-claim-check",
  "runtime-config-baseline-check",
  "auth-key-parity-check",
  "state-singleton-check",
  "server-duplication-check",
  "app-paths-check",
  // P1-3（2026-10-26）：generation.jsonl 扩展字段 + KEY 脱敏兜底，纯进程内断言 <1s，进提交钩子快速子集。
  "generation-log-fields-check",
  // P1-4（2026-10-26）：换装任务状态机纯函数验收，纯进程内断言 <1s，进提交钩子快速子集。
  "state-machine-check",
  // P1-5（2026-10-26）：统一执行入口编排验收（纯进程内、注入假 dispatch），进提交钩子快速子集。
  "tryon-execution-check",
  // P1-6（2026-10-26）：启动恢复 + 路由内嵌写入验收（假存储注入，不碰用户数据）。
  "tryon-recovery-check",
  // P1-7（2026-10-26）：分层 Prompt 模板挂载 + 版本冻结验收（临时沙盒，不污染用户 data/）。
  "tryon-prompt-template-check",
  // P1-8（2026-10-27）：结构化提示词 v3（部位化保持不变 + 掩膜区域约束）验收，纯进程内（--fast 40→41）。
  "tryon-prompt-template-v3-check",
  "import-path-check",
  "docs-path-check",
  // V121（2026-10-19）：封装种子机制静态门禁，纯源码静态断言 <1s，进提交钩子快速子集（--fast 32→33）。
  "release-seed-check",
  // V123（2026-10-21）：封装自动同步门禁，纯源码静态断言 <1s，进提交钩子快速子集（--fast 34→35）。
  "release-seed-sync-check",
  // V122（2026-10-20）：测试实例 dev 模式静态门禁，纯源码静态断言 <1s，进提交钩子快速子集（--fast 33→34）。
  "verify-dev-mode-check",
  // V75（2026-10-17）：旧按钮类棘轮门禁，纯 JSX/CSS 扫描 <1s，正合提交钩子。
  "legacy-button-ratchet-check",
  // V74（2026-10-17）：硬编码 hex 颜色棘轮门禁，纯 CSS 扫描 <1s，正合提交钩子。
  "hardcoded-color-check",
  // V178（2026-11-07）：单主题语义令牌覆盖护栏，纯源码静态断言 <1s，进提交钩子快速子集。
  "theme-token-parity-check",
  // V180（2026-11-07）：硬编码颜色棘轮自测护栏，纯进程内 + 6 次快子进程（<1s），进提交钩子快速子集。
  "hardcoded-color-ratchet-selftest",
  "reference-gate-check",
  "reference-policy-verify",
  "tt25-subdirect-wire-check",
  "routing-check",
  "ui-duplication-check",
  "quickgen-prompt-passthrough-check",
  // V206（2026-11-11）：快捷生成切换 OOM 修复门禁——CachedImage 预加载须「视口门控 + 全局并发上限(≤4)」
  // 且去掉强制 decode()；画廊首屏渲染须限量（visibleTail + slice）+ 加载更多，且数据层不得截断
  // （loadHistoryResults / storage-store / /api/history 不得 slice）。纯源码静态断言 <1s（FAST_ORDER 同时登记）。
  "quickgen-image-budget-check",
  "outfit-intent-check",
  "retouch-intent-check",
  "detail-stylepack-off-check",
  // V202（2026-11-10）：阶段 3B 三道新门禁（纯逻辑、零上游，进 --fast 快速子集）。
  "mode-c-purity-check",
  "option-effect-check",
  "frozen-prompt-parity-check",
  // V202（2026-11-10）：阶段 3B B4 质检上限门禁（纯逻辑、零上游，进 --fast 快速子集）。
  "qc-ceiling-check",
  // V209（2026-11-12）：详情创作参数链断点门禁（纯逻辑+源码静态断言、零上游，进 --fast 快速子集）。
  "planning-parameter-chain-check",
  // V212（2026-11-13）：基础参数面板 → 参数链 → frozenPrompt 门禁（纯逻辑、零上游，进 --fast 快速子集）。
  "detail-studio-basic-params-chain-check",
  // V214（2026-11-14）：可选详情内容板块全链路门禁（纯逻辑、零上游、进 --fast 快速子集）。
  "detail-sections-chain-check",
  // V2 S1-a（2026-11-15）：规划链门禁（纯逻辑、fetch 内存探针零上游、进 --fast 快速子集）。
  "detail-v2-planning-chain-check",
  // P1 正文↔directive 一致性（纯静态零上游、进 --fast 快速子集）。
  "detail-v2-skill-directive-sync-check",
  // S2-C / V2-ARCH（2026-11-18）：四层控制框架工程链门禁（运行时探针零上游、进 --fast 快速子集）。
  "detail-v2-control-chain-check",
  // V219 / S2-A（2026-11-17）：阶段 A 专业资产门禁（纯静态、零上游、进 --fast 快速子集）。
  "detail-v2-assets-check",
  // V218（2026-11-16）：一键详情工程线 P0/P1 固化门禁（Vite mock hooks 真运行时、零上游、进 --fast）。
  "detail-v2-engineering-chain-check",
  // V212-R1（2026-11-13）：生图结果回写状态机端到端门禁（沙盒、零上游、进 --fast 快速子集）。
  "detail-studio-generation-writeback-check",
  "detail-studio-framework-check",
  // V212-R1（2026-11-13）：form 同构 / deferAutoSave / 结果目录隔离门禁（零上游、进 --fast 快速子集）。
  "detail-studio-image-form-parity-check",
  // V210（2026-11-12）：导演分屏链路稳定性与可观测性门禁（规划调用元数据日志零敏感字段 +
  // 三失败场景 errorClass + max_tokens/超时分档 + 前端等待计时/置顶 banner/重试，进 --fast 快速子集）。
  "planning-timeout-feedback-check",
  // S0（2026-11-14）：底层阻断清零四道门禁（同 ORDER，进提交前快速子集）。
  "s0-vision-input-check",
  "s0-module-resolution-check",
  "s0-no-recharge-check",
  "s0-prompt-guard-baseline-check",
  // V202（2026-11-10）：阶段 3B B5 行业策略包门禁（纯逻辑、零上游，进 --fast 快速子集）。
  "industry-strategy-match-check",
  // V205（2026-11-11）：阶段 3C 专业能力内容层资产契约门禁（纯逻辑、零上游，进 --fast 快速子集）。
  "skill-asset-contract-check",
  // V204（2026-11-11）：阶段 5 单屏隔离 + 版本幂等两道门禁（纯逻辑、沙盒 data 根，进 --fast 快速子集）。
  "screen-edit-isolation-check",
  "version-idempotency-check",
  // V208（2026-11-12）：Tool 抽象底座 parity 门禁（纯逻辑、沙盒 data 根、零上游，进 --fast 快速子集）。
  "tool-parity-check",
  // V203（2026-11-11，V204 任务 5 固化）：核心单测 + 编排层验收（纯逻辑、沙盒 data 根、零端口、<1s），进 --fast 快速子集。
  "v203-core-smoke",
  "v203-orchestrator-smoke",
  "generation-error-check",
  "history-integrity-check",
  "local-edit-ratio-check",
  "white-refine-split-check",
  // 2026-10-27：标注式 AI 编辑坐标内核验收（纯逻辑 <1s），进提交钩子快速子集。
  "annotation-geometry-check",
  // V143（2026-10-28）：AI 无限画布 Agent 无头验收（纯逻辑 + fetch 桩 <1s），进提交钩子快速子集（--fast 42→43）。
  "ai-canvas-agent-check",
  // V143（2026-10-29）：画布 Agent 路由级验收（真实 HTTP + 临时沙盒 <1s），进提交钩子快速子集（--fast 44→45）。
  "ai-canvas-agent-route-check",
  // V143（2026-10-28）：画布工作流引擎无头验收（纯逻辑 <1s），进提交钩子快速子集（--fast 43→44）。
  "ai-canvas-workflow-check",
  // V144（2026-10-29）：画布节点类型体系 + 数据总线 + fail-closed 连线校验（纯逻辑 <1s）（--fast 49→50）。
  "ai-canvas-nodes-check",
  // V144（2026-10-29）：outfit 节点 payload 构造对齐校验（防丢参）（<1s）（--fast 50→51）。
  "ai-canvas-node-outfit-check",
  // V143（2026-10-29）：生成结果版本管理验收（纯逻辑 <1s），进提交钩子快速子集（--fast 45→46）。
  "ai-canvas-versions-check",
  // V143（2026-10-29）：画布持久化失败可见化验收（纯逻辑 <1s），进提交钩子快速子集（--fast 46→47）。
  "ai-canvas-storage-guard-check",
  // V143（2026-10-29）：画布导入/导出验收（纯逻辑 <1s），进提交钩子快速子集（--fast 47→48）。
  "ai-canvas-transfer-check",
  // V143（2026-10-29）：生成节点出图参数验收（纯逻辑 <1s），进提交钩子快速子集（--fast 48→49）。
  "ai-canvas-params-check",
  // V157（2026-11-01）：画布生成节点「属性面板（Inspector）」无头验收——节点只读摘要 +
  // 渠道随模型过滤 + 改动经 resolveGenerationParams 闭环写回；钉桩防"又堆回节点里"倒退（<1s）。
  "ai-canvas-inspector-check",
  // V157 后续修复（2026-11-01）：画布生成结果地址提取验收（<1s），进 --fast 子集。
  "ai-canvas-generation-result-check",
  // 2026-11-01：画布 Agent 面板「生图模型 + 渠道」下拉套用验收（<1s），进 --fast 子集。
  "ai-canvas-agent-genmodel-check",
  // V186（2026-11-07）：跨应用令牌契约护栏（纯文本静态断言 <1s），进提交钩子快速子集（--fast 56→57）。
  "token-contract-check",
  // V194（2026-11-08）：侧栏折叠交互契约静态护栏（纯文本静态断言 <1s，零依赖叶子），进提交钩子快速子集（--fast 57→58）。
  "sidebar-collapse-check",
  // V195（2026-11-08）：其余模块模板接入契约与棘轮防反弹静态护栏（纯文本静态断言 <1s，零依赖叶子），进提交钩子快速子集（--fast 58→59）。
  "module-template-check"
];

/**
 * 只读取证 / 诊断工具：**不做断言**、恒以 0 退出，输出取决于跑的时候日志里恰好有什么。
 * 它们不适合当回归门禁（永远绿，等于没测），所以不进 ORDER，也不由 run-all 执行。
 * 需要时直接跑：node scripts/verify/speed-investigation.mjs
 */
const TOOLS = [
  "speed-investigation",
  // SERVER-TX-R1A：Worker Thread 辅助模块，只由 server-tx-db-check.mjs 以
  // `new Worker(workerScript, ...)` 方式加载执行，本身不是独立测试。
  // 直接当脚本跑会因 parentPort 为 null 而在 postMessage 处报错；
  // 放进 TOOLS 让 discoverRunnable→orderScripts 排除它（run-all-check 的
  // 「顺序表覆盖所有磁盘脚本」断言已允许 TOOLS 成员不进 ORDER）。
  "server-tx-concurrent-worker",
  // SERVER-TX-R1B：安装身份并发初始化 Worker 辅助模块，同上理由不独立执行。
  "server-tx-r1b-identity-worker",
  // SERVER-TX-R1B lock lifecycle：测试专用协调 Worker，同上理由不独立执行。
  "server-tx-r1b-lock-coord-worker",
  // SERVER-TX-R1B-R2：确定性屏障测试 Worker，同上理由不独立执行。
  "server-tx-r1b-barrier-worker",
  // V11-RF-055 交付物：前端「块级克隆」advisory 档（只报不记账，恒以 0 退出）。
  // 放在 TOOLS 而不是 ORDER，理由与上面一致：它**不做断言**（不参与 ok、不写进
  // duplicateCount、不进基线、不影响 lint 棘轮），进断言顺序表只会让每次 run-all
  // 多印 ~54 块在册债务的噪声，且会扰动"27/38"这个大家都在比对的基线计数。
  // 排产前手工跑：node scripts/verify/block-clone-advisory.mjs
  "block-clone-advisory"
];

/**
 * 并发调度分类（V81）：哪些脚本必须串行、哪些可进并发池。
 *
 * 调研（§3.1）结论 —— 全量套件的共享可变资源只有一处：`ROOT/data/history.json`（以及浏览器类共用的 tabbit profile）。
 *   - 7 支浏览器脚本（tabbit）跑的是真实 app（不能带沙盒 root，Vite 的 root 就是它），**真实写入** `ROOT/data/history.json` + 共用单一 tabbit profile（开关态跨次残留）；
 *   - `pro-wire-check` / `outfit-defer-autosave-check` / `history-repair-check` 各自起 `SANDBOX_ROOT` 服务（写**沙盒** data，不碰 `ROOT/data`），
 *     但都读并断言「真实 `ROOT/data/history.json` 未被改动」；`history-integrity-check` 只读并校验真实 data 完好。
 *   - 因此这 4 支（读/断言真实 data 不变）+ 7 支浏览器（真实写 data）必须同一时刻最多 1 支在跑，否则断言会被彼此的写入误伤 / 互相污染。
 * 因此「触碰 ROOT/data 的脚本」必须同一时刻最多跑 1 支 —— 这一条同时覆盖了
 * §2 的「tabbit 共享 profile 互相污染」与 §3.1 的「data/ 写」两个硬约束，合称为 `rootdata` 串行 lane（容量 1）。
 *
 * 其余脚本互不踩共享资源，可进并发池（全局并发度 = --jobs）：
 *   - 纯源码/纯逻辑扫描（无端口、无 data 写）；
 *   - 走 `SANDBOX_ROOT`（JINGYIN_RELEASE_ROOT=SANDBOX_ROOT）的端口类：端口按脚本唯一分配、
 *     vite 预构建缓存按端口分目录，与 `ROOT/data` 完全隔离。
 *
 * 另设端口撞车组（COLLISION_GROUPS）：同组脚本占用同一端口，组内同一时刻最多 1 支（容量见 SCHED_RESOURCES）。
 * 已知唯一撞车为 8888（outfit-intent-request 与 outfit-defer-autosave 共用）——outfit-intent-request 并不在
 * rootdata lane（它走 SANDBOX_ROOT 端口隔离），所以必须由撞车组单独约束，否则 --jobs 下两者可同时占用
 * 8888 导致其一起服失败；本组在 SCHED_RESOURCES 里容量为 1，与 rootdata（outfit-defer-autosave 已在其中）共同兜底。
 */
const ROOT_DATA_SCRIPTS = new Set([
  // 浏览器类（tabbit 单一 profile + 真实 app → ROOT/data）
  "composer-stable-height-check",
  "detail-stylepack-off-browser-check",
  "error-boundary-check",
  "local-edit-base-file-check",
  "modal-shell-check",
  "resize-long-edge-check",
  "retouch-frontback-check",
  // 服务端：各自起 SANDBOX_ROOT 服务（写沙盒 data），但都读/断言真实 ROOT/data/history.json 未被改；history-integrity 只读校验
  "pro-wire-check",
  "outfit-defer-autosave-check",
  "history-integrity-check",
  "history-repair-check"
]);
const COLLISION_GROUPS = {
  "8888": ["outfit-intent-request-check", "outfit-defer-autosave-check"]
};
/** 某脚本占用的调度资源（key → 容量见 SCHED_RESOURCES）。空数组 = 仅受全局 --jobs 限制。 */
function resourcesFor(name) {
  const r = [];
  if (ROOT_DATA_SCRIPTS.has(name)) r.push("rootdata");
  for (const [key, members] of Object.entries(COLLISION_GROUPS)) {
    if (members.includes(name)) r.push(`group:${key}`);
  }
  return r;
}
/** 串行 lane / 撞车组的容量（其余资源容量 = 全局 --jobs）。 */
const SCHED_RESOURCES = { rootdata: 1, "group:8888": 1 };

/** 可直接执行的脚本（.mjs）；.js/.jsx 是浏览器侧模块，由脚本内部或手工加载。 */
function discoverRunnable() {
  if (!existsSync(VERIFY_DIR)) return [];
  return readdirSync(VERIFY_DIR)
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => name.replace(/\.mjs$/, ""));
}

/**
 * `__` 开头的是测试夹具 / 临时脚本（run-all-check 会临时丢一个必失败的夹具进来）。
 * 它们**默认不跑**：夹具是给元测试用的，不该进正式门禁；
 * 而且夹具清理失败时（Windows 句柄延迟）残留一个必失败文件，
 * 会把下一次 `npm test` 整体带崩——这种自毒效果必须避免。
 * 但 `--only __xxx` 明确点名时仍然可选中，否则元测试没法验证"失败会传播"。
 */
const isFixture = (name) => name.startsWith("__");

/**
 * run-all 自己永远不参与执行：`discoverRunnable()` 会扫到它，
 * 一旦当成普通脚本跑，就是 run-all 跑 run-all，再各自跑一遍全部脚本——
 * 递归爆炸（这个坑在接入时被 `--list` 抓到了）。`--only run-all` 也不放行。
 */
const isSelf = (name) => name === "run-all";

function orderScripts(all) {
  const runnable = all.filter((name) => !TOOLS.includes(name) && !isSelf(name));
  const known = ORDER.filter((name) => runnable.includes(name));
  const extra = runnable.filter((name) => !ORDER.includes(name));
  return [...known, ...extra];
}

const args = process.argv.slice(2);
const onlyIndex = args.indexOf("--only");
const only = onlyIndex > -1 ? String(args[onlyIndex + 1] || "").trim() : "";
const skipLauncher = args.includes("--skip-launcher");
const fast = args.includes("--fast");
const asJson = args.includes("--json");
const listOnly = args.includes("--list");

// --jobs N：并发调度的最大全局并发度（V81）。默认 1 = 与改造前纯串行逐字节一致；
// N>1 时把互不踩共享资源的脚本放进并发池，ROOT/data 与端口撞车组各自串行（见 SCHED_RESOURCES / COLLISION_GROUPS）。
const jobsIndex = args.indexOf("--jobs");
let jobs = 1;
if (jobsIndex > -1) {
  const raw = String(args[jobsIndex + 1] || "").trim();
  const parsed = Number.parseInt(raw, 10);
  if (Number.isInteger(parsed) && parsed >= 1) {
    jobs = parsed;
  } else {
    console.error("--jobs 后面要跟一个 ≥1 的整数，例如 --jobs 4");
    process.exit(2);
  }
}

if (onlyIndex > -1 && !only) {
  console.error("--only 后面要跟名字片段，例如 --only history");
  process.exit(2);
}

const discovered = discoverRunnable();
// 默认只跑正式脚本（排除夹具）；`--only` 明确点名时可以选到夹具，
// 但无论如何都排除 run-all 自己（见 isSelf）。
let scripts = orderScripts(only ? discovered.filter((name) => !isSelf(name)) : discovered.filter((name) => !isFixture(name)));
if (only) scripts = scripts.filter((name) => name.includes(only));
if (skipLauncher) scripts = scripts.filter((name) => name !== "check-launcher");
// --fast：只保留 FAST_ORDER 里的快速脚本（提交前钩子用）。与 --only 可叠加。
if (fast) scripts = FAST_ORDER.filter((name) => scripts.includes(name));

if (scripts.length === 0) {
  console.error(`没有匹配的验证脚本（--only ${only || "-"}）`);
  process.exit(2);
}

// --list：只打印这次会跑哪些脚本，不执行。给人看，也让元测试能便宜地断言选择逻辑。
if (listOnly) {
  console.log(scripts.join("\n"));
  process.exit(0);
}

function runOne(name) {
  const file = path.join(VERIFY_DIR, `${name}.mjs`);
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn(NODE, [file], { cwd: ROOT, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => {
      resolve({ name, ok: false, ms: Date.now() - startedAt, exitCode: -1, stdout, stderr: String(error?.message || error), summary: "" });
    });
    child.on("close", (code) => {
      resolve({
        name,
        ok: code === 0,
        ms: Date.now() - startedAt,
        exitCode: code,
        stdout,
        stderr,
        summary: summarize(name, stdout, stderr)
      });
    });
  });
}

/** 从脚本输出里摘一行摘要，方便一眼看出跑了多少项。 */
function summarize(name, stdout, stderr) {
  const text = `${stdout}\n${stderr}`;
  const jsonMatch = /"passed":\s*(\d+)[\s\S]{0,200}?"total":\s*(\d+)/.exec(text);
  if (jsonMatch) return `passed ${jsonMatch[1]}/${jsonMatch[2]}`;
  const countMatch = /失败 (\d+) 项 \/ 共 (\d+) 项/.exec(text);
  if (countMatch) return `失败 ${countMatch[1]} / 共 ${countMatch[2]} 项`;
  const targetMatch = /目标 (\d+) 个，失败 (\d+) 个/.exec(text);
  if (targetMatch) return `目标 ${targetMatch[1]} 个 / 失败 ${targetMatch[2]} 个`;
  const okFail = /"ok":\s*(true|false)/.exec(text);
  if (okFail) return `ok=${okFail[1]}`;
  if (/skipped/.test(text)) return "部分跳过（浏览器未运行）";
  return "";
}

/**
 * 资源受限的并发调度（--jobs N，N>1）：在「判定语义零变化、输出顺序一致、默认串行行为不变」前提下，
 * 把互不踩共享资源的脚本放进并发池（全局并发度 = jobs），把 `rootdata`（触碰 ROOT/data，含浏览器类与
 * 数据断言类）与端口撞车组各自放进容量为 1 的串行 lane。
 *
 * 资源模型：每个脚本声明它占用的资源（见 resourcesFor）；某资源当前在飞的脚本数达到其容量即阻塞新启动。
 * 全局在飞数受 jobs 限制。N=1 时全局容量 1 → 退化为纯串行。
 * 不会死锁：并发池脚本只受全局容量约束，任何在飞脚本完成都会释放全局槽，池脚本即可补位。
 */
async function runPooled(names, jobs) {
  const tasks = names.map((name, index) => ({ index, name, resources: resourcesFor(name) }));
  const remaining = tasks.slice();
  const inFlight = new Map();
  const out = new Array(tasks.length);
  const active = { total: 0, res: new Map() };

  const canStart = (task) => {
    if (active.total >= jobs) return false;
    for (const res of task.resources) {
      const cap = SCHED_RESOURCES[res] ?? Number.POSITIVE_INFINITY;
      if ((active.res.get(res) || 0) >= cap) return false;
    }
    return true;
  };
  const start = (task) => {
    active.total += 1;
    for (const res of task.resources) active.res.set(res, (active.res.get(res) || 0) + 1);
    process.stderr.write(`▶ ${task.name} … `);
    const promise = runOne(task.name).then((result) => {
      active.total -= 1;
      for (const res of task.resources) active.res.set(res, (active.res.get(res) || 0) - 1);
      out[task.index] = result;
      inFlight.delete(task);
      process.stderr.write(`${result.ok ? "通过" : "失败"} (${result.ms} ms)\n`);
      return result;
    });
    inFlight.set(task, promise);
    return promise;
  };

  while (remaining.length > 0 || inFlight.size > 0) {
    for (let i = 0; i < remaining.length; ) {
      if (canStart(remaining[i])) {
        const task = remaining[i];
        remaining.splice(i, 1);
        start(task);
      } else {
        i += 1;
      }
    }
    if (inFlight.size > 0) {
      await Promise.race(inFlight.values());
    } else {
      break; // 无在飞且仍有 remaining —— 仅防御性兜底（正常不会触发）
    }
  }
  return out;
}

// V122（2026-10-20）：构建发布包后 dist/.release-mode 会残留（secure-win-release.mjs 写入）。
// 它经 server/index.js:13-21 把「任何起 server/index.js 的测试实例」强制成 production，
// 导致依赖前端动态 import 的探针脚本整批失败。各实例脚本已显式 NODE_ENV=development 免疫；
// 此处仅做早期诊断与提示，**不自动移动/删除**（用户可能有正在跑的 release 实例；且属用户工作区
// 状态，按用户态纪律不代管），也不影响退出码。
if (existsSync(path.join(ROOT, "dist", ".release-mode"))) {
  process.stdout.write(
    "\n[run-all] ⚠️  检测到 dist/.release-mode（发布模式标记，secure-win-release.mjs 构建时写入）。\n" +
    "  它会被 server/index.js 当作 production 信号，把本轮起 server 的测试实例强制成 production，\n" +
    "  可能造成依赖前端动态 import 的探针脚本失败（local-edit / resize / modal-shell /\n" +
    "  composer-stable-height / retouch-frontback / detail-stylepack-off-browser 等）。\n" +
    "  若刚跑过构建，请清理该标记（移除此文件）；测试实例脚本本身已显式 NODE_ENV=development 免疫（V122）。\n\n"
  );
}

const results = [];
const overallStart = Date.now();
if (jobs > 1) {
  // 并发调度：结果表仍按原 ORDER 顺序呈现（与串行一致），实时进度走 stderr 不污染 stdout/--json。
  results.push(...await runPooled(scripts, jobs));
  for (const result of results) {
    process.stdout.write(`${result.name}: ${result.ok ? "通过" : "失败"} (${result.ms} ms)${result.summary ? "  " + result.summary : ""}\n`);
  }
  for (const result of results) {
    if (!result.ok) {
      const tail = `${result.stdout}\n${result.stderr}`.split(/\r?\n/).filter(Boolean).slice(-14);
      process.stdout.write(`  失败详情（${result.name}，末 14 行）：\n${tail.map((line) => "    " + line).join("\n")}\n`);
    }
  }
} else {
  for (const name of scripts) {
    process.stdout.write(`▶ ${name} … `);
    // 顺序执行便于定位失败点（且部分脚本要占用端口，不能并发）
    const result = await runOne(name);
    results.push(result);
    process.stdout.write(`${result.ok ? "通过" : "失败"} (${result.ms} ms)${result.summary ? "  " + result.summary : ""}\n`);
    if (!result.ok) {
      const tail = `${result.stdout}\n${result.stderr}`.split(/\r?\n/).filter(Boolean).slice(-14);
      process.stdout.write(`  失败详情（末 14 行）：\n${tail.map((line) => "    " + line).join("\n")}\n`);
    }
  }
}

const failed = results.filter((item) => !item.ok);
const totalMs = Date.now() - overallStart;
const summaryLine = `[run-all] ${results.length} 个脚本：通过 ${results.length - failed.length}，失败 ${failed.length}，用时 ${(totalMs / 1000).toFixed(1)}s`;

if (asJson) {
  console.log(JSON.stringify({
    ok: failed.length === 0,
    scripts: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    totalMs,
    entries: results.map((item) => ({ name: item.name, ok: item.ok, ms: item.ms, summary: item.summary, exitCode: item.exitCode }))
  }, null, 2));
} else {
  console.log("");
  console.log(summaryLine);
  if (failed.length > 0) {
    console.log(`[run-all] 失败脚本：${failed.map((item) => item.name).join(", ")}`);
  }
}

process.exitCode = failed.length === 0 ? 0 : 1;
