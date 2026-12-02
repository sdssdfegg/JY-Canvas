// DETAIL-STUDIO-FRAMEWORK 专项：详情创作工作区框架 + 一键策划真实数据流。
// 用 mock fetch 拦截 /chat/completions（零 KEY、零费用），验证：
//   - 前端入口已接入（懒加载 + 导航）；
//   - runFullPlanning 编排 analyze→director→compile 产出真实分屏结果与每屏提示词；
//   - 界面展示 = 生成端发送 = 落库冻结（parity）；
//   - 项目创建/保存/重开持久化；空结果/失败显式报错，不产出 0 屏"成功"。
// 全部在独立临时目录（子进程 JINGYIN_RELEASE_ROOT），不碰真实用户 dataDir。

import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const execFileAsync = promisify(execFile);

const verifyDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(verifyDir, "..", "..");
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jy-ds-framework-"));

let passed = 0;
const failed = [];
const check = async (name, task) => {
  try { await task(); passed += 1; console.log("PASS " + name); }
  catch (error) { failed.push(name); console.error("FAIL " + name + ": " + (error?.stack || error)); }
};
const read = (rel) => readFile(path.join(repoRoot, rel), "utf8");

async function runChild(releaseRoot, script) {
  const { stdout, stderr } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot, env: { ...process.env, JINGYIN_RELEASE_ROOT: releaseRoot }, timeout: 120000, maxBuffer: 8e6
  });
  const line = stdout.split("\n").find((l) => l.startsWith("RESULT_JSON="));
  if (!line) throw new Error("no RESULT_JSON: " + stdout.slice(0, 600) + " / " + stderr.slice(0, 600));
  return JSON.parse(line.slice("RESULT_JSON=".length));
}

// 生成 mock fetch + 真实编排的子进程脚本。
// analyze/director 的 system prompt 含不同关键词，用其判定返回哪份结构化 JSON。
function makePlanningScript({ name, sellingPoints, screenCount, outRoot, mode = "ok" }) {
  const analyzeData = {
    facts: [
      { key: "品类", value: name, grade: "user", source: "productData", field: "name" },
      { key: "材质", value: "人体工学网布", grade: "inferred", source: "model", field: "material" }
    ],
    consumerLogic: { targetAudience: "久坐办公人群", painPoints: ["久坐腰酸"], purchaseMotivations: ["支撑好"], purchaseAnxieties: ["耐用性"], conversionLogic: "人体工学+质保" },
    decisionLogic: "支撑与舒适优先", sellingPoints, infoGaps: [], completeness: 0.9, storyDirection: "先痛点后卖点"
  };
  const directorData = {
    narrativeSummary: "从痛点到卖点的叙事", visualDNA: "干净电商风",
    screens: Array.from({ length: screenCount }, (_, i) => ({
      id: "screen-" + (i + 1), index: i, role: i === 0 ? "hero" : "detail",
      moduleName: i === 0 ? "核心卖点总览" : "卖点详情",
      goal: "第" + (i + 1) + "屏：传达" + (sellingPoints[i % sellingPoints.length]),
      composition: { layout: "center", visualWeight: 0.6, referenceNeed: "product" },
      copy: { headline: name + "·" + (sellingPoints[i % sellingPoints.length]), subcopy: "真实副文案" + (i + 1), tags: ["卖点"] },
      productFacts: [{ key: "品类", value: name, grade: "user", source: "productData", field: "name" }]
    }))
  };
  const analyzeStr = JSON.stringify(JSON.stringify(analyzeData));
  const directorStr = JSON.stringify(JSON.stringify(directorData));
  return `
    import path from "node:path";
    process.env.JINGYIN_RELEASE_ROOT = ${JSON.stringify(outRoot)};
    const calls = [];
    globalThis.fetch = async (url, options) => {
      const body = JSON.parse(String(options && options.body || "{}"));
      const sys = String((body.messages || []).find((m) => m.role === "system")?.content || "");
      const isDirector = /导演|director|ScreenSpec|分屏/i.test(sys);
      calls.push({ url: String(url), isDirector });
      let content;
      if (${JSON.stringify(mode)} === "empty-director") {
        content = isDirector ? JSON.stringify({ screens: [], narrativeSummary: "", visualDNA: "" }) : ${analyzeStr};
      } else {
        content = isDirector ? ${directorStr} : ${analyzeStr};
      }
      const upstreamBody = JSON.stringify({ choices: [{ message: { content } }] });
      return {
        ok: true, status: 200,
        text: async () => upstreamBody,
        json: async () => JSON.parse(upstreamBody)
      };
    };
    const { createDetailStudioProject, getDetailStudioProject, updateDetailStudioProject } = await import("./server/features/detail-studio/store/project-store.js");
    const { runFullPlanning } = await import("./server/features/detail-studio/planning/run-planning.js");
    const project = await createDetailStudioProject({ name: ${JSON.stringify(name)}, mode: "auto", productData: { fields: { name: ${JSON.stringify(name)} }, text: ${JSON.stringify(name)} } });
    const out = await runFullPlanning({ project, apiKey: "mock-key", textModel: "mock-model" });
    let persisted = null;
    if (out.ok) {
      persisted = await updateDetailStudioProject(project.id, { planning: out.planningPatch });
      // 重新打开，验证持久化
      const reopened = await getDetailStudioProject(project.id);
      console.log("RESULT_JSON=" + JSON.stringify({
        ok: out.ok, stage: out.stage, stages: out.stages,
        screenCount: out.screens ? out.screens.length : 0,
        promptCount: out.frozenPrompts ? Object.keys(out.frozenPrompts).length : 0,
        screenTitles: (out.screens || []).map((s) => s.copy && s.copy.headline),
        screenGoals: (out.screens || []).map((s) => s.goal),
        frozenPrompts: out.frozenPrompts,
        persistedFrozen: persisted && persisted.planning && persisted.planning.frozenPrompts,
        reopenedFrozen: reopened && reopened.planning && reopened.planning.frozenPrompts,
        reopenedScreens: reopened && reopened.planning && (reopened.planning.screens || []).length,
        calls: calls.length, assistantCalls: calls.filter((c) => c.isDirector).length
      }));
    } else {
      console.log("RESULT_JSON=" + JSON.stringify({ ok: out.ok, stage: out.stage, message: out.message, screenCount: 0, calls: calls.length }));
    }
  `;
}

try {
  // ===== 入口接线（静态断言）=====
  await check("入口 main.jsx 懒加载 detail-studio + activeView 分支", async () => {
    const main = await read("src/main.jsx");
    assert.match(main, /React\.lazy\(\(\) => import\("\.\/features\/detail-studio\/components\/DetailStudioView\.jsx"\)\)/);
    assert.match(main, /activeView === "detail-studio"/);
    assert.match(main, /<LazyDetailStudio\s*\/>/);
  });
  await check("导航 navItems 含 detail-studio 独立入口", async () => {
    const store = await read("src/features/storage/storage-store.js");
    assert.match(store, /id: "detail-studio"/);
    assert.match(store, /label: "详情创作"/);
  });

  // ===== 一键策划编排接线（静态）=====
  await check("一键策划：端点 + 编排模块 + 前端动作全接通", async () => {
    const routes = await read("server/routes/detail-studio.routes.js");
    assert.match(routes, /planning\/run/);
    assert.match(routes, /runFullPlanning/);
    const orchestrator = await read("server/features/detail-studio/planning/run-planning.js");
    assert.match(orchestrator, /analyzeProductStrategy/);
    assert.match(orchestrator, /directVisualPlan/);
    assert.match(orchestrator, /compileScreenPlan/);
    assert.doesNotMatch(orchestrator, /postChatCompletion/, "编排层不得重复实现 LLM 调用");
    const api = await read("src/api/detail-studio.js");
    assert.match(api, /runDetailStudioPlanning/);
    const state = await read("src/features/detail-studio/state/use-detail-studio-state.js");
    assert.match(state, /const runPlanning = useCallback/);
    const panel = await read("src/features/detail-studio/planning/PlanningPanel.jsx");
    assert.match(panel, /state\.runPlanning\(\)/);
    assert.match(panel, /最终生图提示词/);
  });

  // ===== 真实 LLM 链路（mock 上游，端到端编排）=====
  await check("办公椅：一键策划产出真实分屏标题/营销任务/文案/提示词", async () => {
    const outRoot = path.join(tempRoot, "chair");
    await (await import("node:fs/promises")).mkdir(outRoot, { recursive: true });
    const res = await runChild(outRoot, makePlanningScript({
      name: "办公椅", sellingPoints: ["人体工学支撑", "透气网布", "静音滚轮"], screenCount: 3, outRoot
    }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.screenCount, 3);
    assert.equal(res.promptCount, 3);
    assert.equal(res.calls, 2, "analyze + director 各 1 次模型调用");
    assert.match(res.screenTitles[0], /办公椅/);
    assert.match(res.screenGoals[0], /人体工学支撑/, "营销任务来自真实策划数据");
    assert.ok(Object.values(res.frozenPrompts).every((p) => String(p).length > 0), "每屏提示词非空");
  });

  await check("不同品类：另一商品也能产出真实分屏结果", async () => {
    const outRoot = path.join(tempRoot, "mug");
    await (await import("node:fs/promises")).mkdir(outRoot, { recursive: true });
    const res = await runChild(outRoot, makePlanningScript({
      name: "保温杯", sellingPoints: ["24小时保温", "食品级不锈钢"], screenCount: 2, outRoot
    }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.screenCount, 2);
    assert.match(res.screenTitles[0], /保温杯/);
  });

  await check("多项卖点：卖点全部进入分屏数据", async () => {
    const outRoot = path.join(tempRoot, "multi");
    await (await import("node:fs/promises")).mkdir(outRoot, { recursive: true });
    const points = ["卖点A", "卖点B", "卖点C", "卖点D", "卖点E"];
    const res = await runChild(outRoot, makePlanningScript({
      name: "多功能商品", sellingPoints: points, screenCount: 5, outRoot
    }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.screenCount, 5);
    const joined = res.screenGoals.join("|");
    for (const p of points) assert.ok(joined.includes(p), "卖点应进入分屏: " + p);
  });

  await check("提示词真实性：展示 = 生成端发送 = 落库冻结 = 重开持久", async () => {
    const outRoot = path.join(tempRoot, "parity");
    await (await import("node:fs/promises")).mkdir(outRoot, { recursive: true });
    const res = await runChild(outRoot, makePlanningScript({
      name: "办公椅", sellingPoints: ["支撑"], screenCount: 1, outRoot
    }));
    assert.equal(res.ok, true);
    assert.deepEqual(res.frozenPrompts, res.persistedFrozen, "生成端提示词 == 落库冻结值");
    assert.deepEqual(res.frozenPrompts, res.reopenedFrozen, "落库值 == 重新打开值（持久化）");
    assert.equal(res.reopenedScreens, 1, "重开后分屏结果仍在");
  });

  await check("空结果显式失败：导演 0 屏不得返回成功", async () => {
    const outRoot = path.join(tempRoot, "empty");
    await (await import("node:fs/promises")).mkdir(outRoot, { recursive: true });
    const res = await runChild(outRoot, makePlanningScript({
      name: "办公椅", sellingPoints: ["支撑"], screenCount: 1, outRoot, mode: "empty-director"
    }));
    assert.equal(res.ok, false, "0 屏必须失败");
    assert.equal(res.stage, "director");
    assert.match(res.message, /未产出任何分屏|分屏列表为空|未生成任何屏/, "必须明确告知 0 屏失败: " + res.message);
  });

  console.log(`\n[ds-framework] 阶段1 通过 ${passed} / 失败 ${failed.length}`);
} catch (error) {
  console.error("[ds-framework] 顶层错误:", error?.stack || error);
  process.exitCode = 1;
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n[ds-framework] 最终通过 ${passed} / 失败 ${failed.length}`);
if (failed.length) {
  console.error("[ds-framework] 失败项: " + failed.join(", "));
  process.exitCode = 1;
}
