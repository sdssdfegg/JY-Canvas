// 详情创作工作区：一键策划编排（analyze → director → compile）。
// 纯编排层：复用现有 analyzeProductStrategy / directVisualPlan / compileScreenPlan，
// 本文件自身不含任何统一模型调用原语，不引入第二套模型体系。
//
// "生成分段提示词"一次点击走完三阶段：
//   1) 商品分析（复用统一文本模型调用 1 次）
//   2) 导演分屏（复用统一文本模型调用 1 次，产出结构化 ScreenSpec[]）
//   3) 确定性编译（零模型，产出每屏提示词）—— 界面展示 == 生成端发送
// 任一阶段失败立即返回 { ok:false, stage }，绝不产出 0 屏"成功"。

import { analyzeProductStrategy } from "./analyze-strategy.js";
import { directVisualPlan } from "./director-visual.js";
import { compileScreenPlan } from "./compile-screen.js";

function failure(stage, result, message) {
  return {
    ok: false,
    stage,
    message: message || (result && result.message) || "策划失败",
    errorClass: result && result.errorClass ? result.errorClass : null,
    suggestion: result && result.suggestion ? result.suggestion : "",
    upstreamStatus: result && result.upstreamStatus !== undefined ? result.upstreamStatus : null
  };
}

// 执行完整策划编排。返回结构化结果；调用方负责落库与超时控制。
export async function runFullPlanning({ project, apiKey, textModel, signal } = {}) {
  if (!project) return failure("load", null, "项目不存在");
  const stages = [];
  const startedAt = Date.now();

  // 阶段 1：商品分析
  let analyze;
  try {
    analyze = await analyzeProductStrategy({ project, apiKey, textModel, signal });
  } catch (error) {
    return failure("analyze", null, "商品分析异常: " + (error?.message || error));
  }
  stages.push({ stage: "analyze", ok: analyze.ok === true });
  if (!analyze.ok) return failure("analyze", analyze);

  // 把阶段 1 结果并入 project 上下文，供导演阶段读取（与分两步点击的落库语义一致）。
  const projectAfterAnalyze = {
    ...project,
    planning: {
      ...(project.planning || {}),
      analyze: analyze.analysis,
      appliedOptions: analyze.appliedOptions,
      globalLock: analyze.globalLock,
      industryId: analyze.industryId
    }
  };

  // 阶段 2：导演分屏
  let director;
  try {
    director = await directVisualPlan({ project: projectAfterAnalyze, apiKey, textModel, signal });
  } catch (error) {
    return failure("director", null, "导演分屏异常: " + (error?.message || error));
  }
  stages.push({ stage: "director", ok: director.ok === true });
  if (!director.ok) return failure("director", director);
  const screens = Array.isArray(director.screens) ? director.screens : [];
  // 防御：即使导演模块给出 0 屏，也不得作为"成功"返回。
  if (!screens.length) return failure("director", director, "导演未产出任何分屏，请补充商品资料后重试");

  const projectAfterDirector = {
    ...projectAfterAnalyze,
    planning: {
      ...projectAfterAnalyze.planning,
      screens,
      narrativeSummary: director.narrativeSummary,
      visualDNA: director.visualDNA
    }
  };

  // 阶段 3：确定性编译（零模型），产出每屏提示词。
  let compiled;
  try {
    compiled = compileScreenPlan(projectAfterDirector);
  } catch (error) {
    return failure("compile", null, "提示词编译异常: " + (error?.message || error));
  }
  stages.push({ stage: "compile", ok: true });
  const frozenPrompts = compiled && compiled.frozenPrompts ? compiled.frozenPrompts : {};
  const promptCount = Object.keys(frozenPrompts).length;
  if (!promptCount) return failure("compile", null, "提示词编译结果为空，不生成残缺方案");

  return {
    ok: true,
    stages,
    durationMs: Date.now() - startedAt,
    analysis: analyze.analysis,
    industryId: analyze.industryId,
    appliedOptions: analyze.appliedOptions,
    appliedOptionsComplete: analyze.appliedOptionsComplete,
    completeness: analyze.completeness,
    vision: analyze.vision || { attached: 0, degraded: false },
    screens,
    narrativeSummary: director.narrativeSummary,
    visualDNA: director.visualDNA,
    frozenPrompts,
    // 落库用的 planning 补丁（与现有白名单字段一致）。
    planningPatch: {
      analyze: analyze.analysis,
      appliedOptions: analyze.appliedOptions,
      globalLock: analyze.globalLock,
      industryId: analyze.industryId,
      screens,
      narrativeSummary: director.narrativeSummary,
      visualDNA: director.visualDNA,
      // 冻结提示词：与 /planning/freeze 落库字段一致，界面展示即生成端发送。
      frozenPrompts
    }
  };
}
