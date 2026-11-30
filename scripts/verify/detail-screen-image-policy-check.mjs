// 2026-11-30：按屏图片策略门禁——需求/场景主导屏（painReverse/useScenario）不以产品结构为主角。
//
// 锁死两件事：
//   ① detail-middleware 定义 SCENE_LED_MODULE_IDS（痛点反转/使用场景）并有 isSceneLedModule 判定；
//      —— 定义必须放本文件，不能进冻结词表 prompts/server/detail-skills.js（G-2 字节哈希门禁锁死）。
//   ② referencePlanForScreen / 最终 plan 消费该判定：scene-led 屏不放产品图、参考图优先，
//      且不再有"有产品图就强制塞 [0]"的无条件兜底。
//
// 纯静态源码断言，零上游、零 KEY，进 --fast。

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");

const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass: Boolean(pass), detail: String(detail) });
}

const mw = read("server/detail-middleware.js");
const skills = read("prompts/server/detail-skills.js");

// ① scene-led 集合定义放非冻结文件，且覆盖两个需求主导模块。
check("scene-led 集合定义在 middleware", mw.includes('const SCENE_LED_MODULE_IDS = new Set(["painReverse", "useScenario"])'));
check("有 isSceneLedModule 判定", /function isSceneLedModule\(moduleSkill\)[\s\S]{0,120}SCENE_LED_MODULE_IDS\.has/.test(mw));
check("冻结词表未被改(productImageMode)", !skills.includes("productImageMode"));

// ② referencePlanForScreen 按 scene-led 决定产品图（不再无条件 push(0)）。
const planFn = mw.slice(mw.indexOf("function referencePlanForScreen"), mw.indexOf("function buildImageSlots"));
check("referencePlanForScreen 用 sceneLed 判定", planFn.includes("const sceneLed = isSceneLedModule(moduleSkill)"));
check("产品图不再无条件注入", /if \(!sceneLed && productImages\.length > 0\) productIndexes\.push\(0\)/.test(planFn));
check("scene-led 屏参考图优先(前两张)", /sceneLed[\s\S]*referenceImages\.slice\(0, 2\)/.test(planFn));

// ③ 最终 plan：scene-led 屏清掉 AI 给的产品图索引；强制兜底加 !sceneLed 守卫。
check("scene-led 屏清除 AI 产品图索引", /sceneLed \? \[\] : \(aiScreen\.productFileIndexes/.test(mw));
check("强制兜底仅产品主导屏", /if \(!sceneLed && plan\.productFileIndexes\.length === 0 && productImages\.length > 0\)/.test(mw));
check("负向对照·旧无条件兜底已移除", !mw.includes("if (plan.productFileIndexes.length === 0 && productImages.length > 0) plan.productFileIndexes = [0];"));

// ④ A方案：资料不足时按指定屏数推演补全（Inferred），不再静默跳过空屏。
check("资料不足走 Inferred 推演", mw.includes('Inferred（基于品类与需求推演，非商品硬事实）'));
check("推演内容仅取模块 purpose", /inferredBasis = String\(moduleSkill\?\.purpose/.test(mw));
check("推演绕过泛化检测但保留硬事实校验", mw.includes('selling.startsWith("Inferred（")') && mw.includes("reason: \"inferred_strategy\""));
check("推演仅fixed生效(auto仍跳空屏)", /else if \(countMode === "fixed"\)[\s\S]{0,600}inferredBasis[\s\S]{0,300}else \{[\s\S]{0,120}isEmptyLocalScreen = true/.test(mw));

// ⑤ 2026-11-30 模块多样化 + 卖点去重（用户实测 8 屏里 02-07 全"核心卖点"、卖点同句）。
check("中段屏模块轮转收口", mw.includes("const usedModuleIds = new Set()") && mw.includes("DIVERSIFY_MODULE_ORDER")
  && /usedModuleIds\.has\(moduleSkill\.id\)[\s\S]{0,180}SCREEN_MODULES\[next\]/.test(mw));
check("卖点重复时按模块推演", (mw.match(/usedSellingPoints\.has\(/g) || []).length >= 2 && mw.includes("const usedSellingPoints = new Set()"));
const detailAi = read("server/detail-ai.js");
check("AI指令含moduleId不重复", detailAi.includes("同组 moduleId 不重复（除确需复现的角色）"));
const detailState = read("src/features/detail/detail-state.js");
check("前端显式空数组不放产品图", detailState.includes("return indexes.length === 0 ? [] : indexes.map"));

const failed = results.filter((r) => !r.pass);
for (const r of results) console.log(`${r.pass ? "✓" : "✗"} ${r.name}${r.detail ? "  —— " + r.detail : ""}`);
console.log(`\n[detail-screen-image-policy] ${results.length - failed.length}/${results.length} 通过`);
console.log(`ok=${failed.length === 0}`);
process.exitCode = failed.length === 0 ? 0 : 1;
