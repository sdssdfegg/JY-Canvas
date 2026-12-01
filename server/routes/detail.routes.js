// 一键详情／主图提示词组路由（V11-RF-209）
//
// 约定见 `system.routes.js` 文件头（批次 4 模板单，V11-RF-201），本文件照抄。
//
// 依赖注入表（本模块用到的每个外部符号 → 来源）：
//   app                                                            ← 形参
//   upload                                                         ← server/core/uploads.js
//   resolveApiKey / imageFailureMessage                            ← server/core/image-error-policy.js
//   channelBaseCandidates                                          ← server/core/image-channel-candidates.js
//   writeGenerationLog                                             ← server/core/generation-logger.js
//   createDetailAiPlan                                             ← server/detail-ai.js
//   buildDetailPromptGroup as buildDetailPromptGroupV2             ← server/detail-middleware.js
// ⇒ **没有任何符号来自 index.js 作用域**。
//   upload 是 multer 共享件，只 import 不重写（模块内零 multer(）。
//   两个 detail-* 符号走 server/ 直连（它们本身是活壳转发层的入口，
//   详见 detail-skills.js / outfit-skill.js 文件头注释）。
//
// 逐字保留（执行单 §6）：
//   - 上传字段：productImage(maxCount 6) / referenceImage(maxCount 6)，
//     以及 files 合并时打的 `detailRole` / `detailIndex` 标记；
//   - `resolveApiKey` 校验与「无 KEY 时静默降级为 local」分支；
//   - `createDetailAiPlan` 的调用参数与 **aiError 的错误公开口径**
//     （走 imageFailureMessage，504 超时 / 502 其余），不得改成裸 message；
//   - 响应结构 `{ ok:true, group }` 与失败 `{ ok:false, message }`（前端按字段取用）；
//   - `analysisMode` 的回填逻辑：`aiPlan?.ok ? "ai" : "local"`。
//
// 🔴 **禁止**（执行单 §6 硬性）：
//   - 不得改动 `prompts/server/detail-skills.js`（G-2 历史决策：
//     一键详情/主图**保留完整规则集**）；
//   - 不得复活已删除的 `buildDetailPromptGroup`（见 `版本记录.md:182`）——
//     本文件只用 V2（detail-middleware.js 的那份）；
//   - 不得顺手删除 `server/detail-skills.js`——它是**活壳**
//     （detail-ai.js:8 / detail-middleware.js:12 引用它）。
//
import { upload } from "../core/uploads.js";
import { createDetailAsset, attachDetailAssets, releaseDetailAssets } from "../core/detail-assets.js";
import {
  resolveApiKey,
  imageFailureMessage,
} from "../core/image-error-policy.js";
import { channelBaseCandidates } from "../core/image-channel-candidates.js";
import { writeGenerationLog } from "../core/generation-logger.js";
import { createDetailAiPlan } from "../detail-ai.js";
import { buildDetailPromptGroup as buildDetailPromptGroupV2 } from "../detail-middleware.js";

export function registerDetailRoutes(app) {
  app.post("/api/detail-prompts", upload.fields([
    { name: "productImage", maxCount: 6 },
    { name: "referenceImage", maxCount: 6 }
  ]), async (req, res) => {
    let stagedAssetIds = [];
    let stagedAssetGroupId = "";
    try {
      const payload = req.body?.payload
        ? JSON.parse(req.body.payload)
        : (req.body || {});
      const files = [
        ...((req.files?.productImage || []).map((file, index) => ({ ...file, detailRole: "product", detailIndex: index }))),
        ...((req.files?.referenceImage || []).map((file, index) => ({ ...file, detailRole: "reference", detailIndex: index })))
      ];
      // 先把上传原图安全落盘为 draft 资产，再调用策划服务；素材落盘失败时不先消耗模型请求。
      for (const file of files) {
        const asset = await createDetailAsset(file, {
          role: file.detailRole === "product" ? "product" : "global-reference",
          scope: "draft"
        });
        stagedAssetIds.push(asset.assetId);
      }
      const apiKey = resolveApiKey(payload.apiKey);
      let aiPlan = null;
      let aiError = "";

      if (String(payload.analysisMode || "ai") === "ai" && apiKey) {
        try {
          aiPlan = await createDetailAiPlan({
            input: payload,
            files,
            apiKey,
            baseUrls: channelBaseCandidates()
          });
          await writeGenerationLog({
            time: new Date().toISOString(),
            ok: true,
            stage: "detail-ai-plan",
            model: aiPlan.model,
            usedBaseUrl: aiPlan.usedBaseUrl,
            mode: aiPlan.mode,
            timing: aiPlan.timing,
            attempts: aiPlan.attempts
          });
        } catch (error) {
          const rawAiError = error?.name === "AbortError"
            ? "详情 AI 分析超时"
            : error instanceof Error ? error.message : String(error);
          aiError = imageFailureMessage(error?.name === "AbortError" ? 504 : 502, rawAiError, payload, []);
          await writeGenerationLog({
            time: new Date().toISOString(),
            ok: false,
            stage: "detail-ai-plan",
            error: rawAiError,
            publicError: aiError
          });
        }
      }

      const group = await buildDetailPromptGroupV2(
        {
          ...payload,
          analysisMode: aiPlan?.ok ? "ai" : "local"
        },
        files,
        {
          aiPlan: aiPlan?.plan || null,
          aiMeta: aiPlan ? {
            model: aiPlan.model,
            mode: aiPlan.mode,
            timing: aiPlan.timing
          } : null,
          aiError
        }
      );
      // 原始素材已经在 AI 调用前落盘；现在绑定真实分组引用，再释放临时 draft 引用。
      stagedAssetGroupId = String(group?.id || "");
      if (stagedAssetIds.length && !stagedAssetGroupId) throw new Error("detail_asset_group_id_missing");
      const attachedAssets = stagedAssetIds.length
        ? await attachDetailAssets(stagedAssetIds, { scope: "group", groupId: stagedAssetGroupId })
        : [];
      group.assetRefs = {
        product: attachedAssets.filter((asset) => asset.role === "product"),
        reference: attachedAssets.filter((asset) => asset.role === "global-reference")
      };
      if (stagedAssetIds.length) {
        await releaseDetailAssets(stagedAssetIds, { scope: "draft" });
      }
      // S1-b：planning 作为响应独立顶层字段返回（与 group 平级），绝不挂进 group，
      // 避免污染预设/分组/历史数据并被发布种子扩散（执行单 §5.3）。
      const planning = aiPlan?.plan?.planning ?? null;
      res.json({ ok: true, group, planning });
    } catch (error) {
      if (stagedAssetIds.length) {
        if (stagedAssetGroupId) {
          await releaseDetailAssets(stagedAssetIds, { scope: "group", groupId: stagedAssetGroupId }).catch(() => {});
        }
        await releaseDetailAssets(stagedAssetIds, { scope: "draft" }).catch(() => {});
      }
      res.status(400).json({
        ok: false,
        message: error instanceof Error ? error.message : "详情提示词生成失败"
      });
    }
  });
}
