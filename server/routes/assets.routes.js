// 历史图 / 参考图路由（V11-RF-207）
//
// 约定见 `system.routes.js` 文件头（批次 4 模板单，V11-RF-201），本文件照抄。
//
// 依赖注入表（本模块用到的每个外部符号 → 来源）：
//   app                                                                      ← 形参
//   historyImagePath / referenceAssetPath                                    ← server/core/asset-urls.js
//   streamLocalImageFile                                                    ← server/core/local-image-stream.js
//
// 🔴 **路径穿越防护在 core 层，不在本文件** —— 这是本单最容易误判的地方：
//    `:filename` 的清洗（`sanitizeFilePart` / `path.basename` 口径）由
//    `core/asset-urls.js` 的 historyImagePath / referenceAssetPath 完成；
//    本文件只是把 `req.params.filename` 原样交给它们，**不做任何自己的拼接或放行**。
//    搬动本文件时**不得改动 core/asset-urls.js**，也不得在这里"顺手加一层"解析
//    （加不加都会改变既有的拒绝口径）。
//
// 逐字保留：
//   - 两条 404 文案各自不同：`历史图片不存在` / `reference_asset_not_found`
//     （**不得合并成一个**）。
//
// 📌 历史/参考图两条 GET 路由只做「按 filename 取流」，不拼接、不放行；
//    路径穿越防护在 core 层，本文件原样透传 `req.params.filename`。
import {
  historyImagePath,
  referenceAssetPath,
} from "../core/asset-urls.js";
import { streamLocalImageFile } from "../core/local-image-stream.js";
import { upload } from "../core/uploads.js";
import {
  attachDetailAssets,
  createDetailAsset,
  getDetailAssetRecord,
  releaseDetailAssets
} from "../core/detail-assets.js";

export function registerAssetsRoutes(app) {
  app.get("/api/history-image/:filename", async (req, res) => {
    try {
      const file = historyImagePath(req.params.filename);
      await streamLocalImageFile(req, res, file);
    } catch {
      res.status(404).json({ ok: false, message: "历史图片不存在" });
    }
  });

  app.get("/api/reference-asset/:filename", async (req, res) => {
    try {
      const file = referenceAssetPath(req.params.filename);
      await streamLocalImageFile(req, res, file);
    } catch {
      res.status(404).json({ ok: false, message: "reference_asset_not_found" });
    }
  });
  // 一键详情原始素材持久化。磁盘路径只由服务端 assetId + 受控扩展名生成。
  app.post("/api/detail-assets", upload.array("file", 12), async (req, res) => {
    const files = Array.isArray(req.files) ? req.files : [];
    const role = String(req.body?.role || "");
    const scope = String(req.body?.scope || "draft");
    const groupId = req.body?.groupId ? String(req.body.groupId) : null;
    const screenId = req.body?.screenId ?? null;
    const created = [];
    try {
      if (files.length === 0) return res.status(400).json({ ok: false, message: "detail_asset_file_required" });
      for (const file of files) {
        created.push(await createDetailAsset(file, { role, scope, groupId, screenId }));
      }
      return res.json({ ok: true, assets: created });
    } catch (error) {
      if (created.length) {
        await releaseDetailAssets(created.map((asset) => asset.assetId), { scope, groupId, screenId }).catch(() => {});
      }
      return res.status(400).json({
        ok: false,
        message: error instanceof Error ? error.message : "detail_asset_upload_failed"
      });
    }
  });

  app.post("/api/detail-assets/attach", async (req, res) => {
    try {
      const assets = await attachDetailAssets(req.body?.assetIds, {
        scope: req.body?.scope || "group",
        groupId: req.body?.groupId,
        screenId: req.body?.screenId
      });
      return res.json({ ok: true, assets });
    } catch (error) {
      return res.status(400).json({
        ok: false,
        message: error instanceof Error ? error.message : "detail_asset_attach_failed"
      });
    }
  });

  app.post("/api/detail-assets/release", async (req, res) => {
    try {
      const result = await releaseDetailAssets(req.body?.assetIds, {
        scope: req.body?.scope,
        groupId: req.body?.groupId,
        screenId: req.body?.screenId
      });
      return res.json({ ok: true, ...result });
    } catch (error) {
      return res.status(400).json({
        ok: false,
        message: error instanceof Error ? error.message : "detail_asset_release_failed"
      });
    }
  });

  app.get("/api/detail-assets/:assetId", async (req, res) => {
    try {
      const { asset, filePath } = await getDetailAssetRecord(req.params.assetId, {
        groupId: req.query?.groupId,
        screenId: req.query?.screenId
      });
      await streamLocalImageFile(req, res, filePath, {
        contentType: asset.mimeType,
        cacheControl: "private, max-age=31536000, immutable"
      });
    } catch (error) {
      const status = error?.message === "detail_asset_file_missing" ? 410 : 404;
      res.status(status).json({ ok: false, message: error?.message || "detail_asset_not_found" });
    }
  });

}
