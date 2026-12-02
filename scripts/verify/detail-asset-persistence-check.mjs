import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink, access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";

const root = await mkdtemp(path.join(os.tmpdir(), "jy-detail-assets-"));
process.env.JINGYIN_RELEASE_ROOT = root;

let server;
let base = "";
let passed = 0;
const check = async (name, task) => {
  try {
    await task();
    passed += 1;
    console.log("PASS " + name);
  } catch (error) {
    console.error("FAIL " + name + ": " + (error?.stack || error));
    throw error;
  }
};

try {
  const expressModule = await import("express");
  const express = expressModule.default;
  globalThis.window = {
    location: { origin: "http://127.0.0.1", href: "http://127.0.0.1" },
    setTimeout,
    clearTimeout,
    addEventListener() {}
  };
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = (input, options) => nativeFetch(new URL(String(input), base || "http://127.0.0.1"), options);
  const { registerAssetsRoutes } = await import("../../server/routes/assets.routes.js");
  const { registerDetailRoutes } = await import("../../server/routes/detail.routes.js");
  const { restoreDetailAssetFile } = await import("../../src/features/detail/detail-asset-persistence.mjs");
  const {
    getDetailAssetRecord,
    readDetailAsset,
    attachDetailAssets,
    releaseDetailAssets
  } = await import("../../server/core/detail-assets.js");

  const app = express();
  app.use(express.json({ limit: "2mb" }));
  registerAssetsRoutes(app);
  registerDetailRoutes(app);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  base = "http://127.0.0.1:" + address.port;
  const productBytes = Buffer.from("detail-product-image-binary");
  const referenceBytes = Buffer.from("detail-reference-image-binary");

  const upload = async (role, scope, groupId, name, bytes) => {
    const form = new FormData();
    form.set("role", role);
    form.set("scope", scope);
    if (groupId) form.set("groupId", groupId);
    form.append("file", new Blob([bytes], { type: "image/png" }), name);
    const response = await fetch(base + "/api/detail-assets", { method: "POST", body: form });
    const payload = await response.json();
    return { response, payload };
  };

  const draftProduct = await upload("product", "draft", "", "product.png", productBytes);
  const draftReference = await upload("global-reference", "draft", "", "reference.png", referenceBytes);

  await check("本地详情策划请求将产品图与全局参考图归档到独立分组", async () => {
    const form = new FormData();
    form.set("payload", JSON.stringify({
      analysisMode: "local",
      workflow: "taobao-detail",
      productName: "测试清洁商品",
      category: "洗涤清洁",
      detailGroupIndex: 1,
      countMode: "fixed",
      count: 2,
      sellingPoints: ["用于自动化资产持久化测试"]
    }));
    form.append("productImage", new Blob([productBytes], { type: "image/png" }), "group-product.png");
    form.append("referenceImage", new Blob([referenceBytes], { type: "image/png" }), "group-reference.png");
    const response = await fetch(base + "/api/detail-prompts", { method: "POST", body: form });
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.equal(payload.ok, true);
    assert.ok(payload.group?.id);
    assert.equal(payload.group.assetRefs.product.length, 1);
    assert.equal(payload.group.assetRefs.reference.length, 1);
    for (const asset of [...payload.group.assetRefs.product, ...payload.group.assetRefs.reference]) {
      assert.equal(asset.scope, "group");
      assert.equal(asset.groupId, payload.group.id);
      assert.ok((await readDetailAsset(asset.assetId)).buffer.length > 0);
    }
    const ids = [...payload.group.assetRefs.product, ...payload.group.assetRefs.reference].map((asset) => asset.assetId);
    await releaseDetailAssets(ids, { scope: "group", groupId: payload.group.id });
  });

  await check("产品图上传获得稳定 assetId 与 product/draft 元数据", async () => {
    assert.equal(draftProduct.response.status, 200);
    assert.equal(draftProduct.payload.ok, true);
    const asset = draftProduct.payload.assets[0];
    assert.match(asset.assetId, /^[0-9a-f-]{36}$/i);
    assert.equal(asset.role, "product");
    assert.equal(asset.scope, "draft");
    assert.equal(asset.mimeType, "image/png");
    assert.equal(asset.size, productBytes.length);
  });

  await check("全局参考图上传获得 global-reference/draft 元数据", async () => {
    assert.equal(draftReference.response.status, 200);
    const asset = draftReference.payload.assets[0];
    assert.match(asset.assetId, /^[0-9a-f-]{36}$/i);
    assert.equal(asset.role, "global-reference");
    assert.equal(asset.scope, "draft");
    assert.equal(asset.name, "reference.png");
  });

  await check("资产二进制落盘并可按 assetId 读取", async () => {
    const assetId = draftProduct.payload.assets[0].assetId;
    const record = await getDetailAssetRecord(assetId);
    assert.ok(record.filePath.startsWith(path.join(root, "data", "detail-assets") + path.sep));
    const restored = await readDetailAsset(assetId);
    assert.deepEqual(restored.buffer, productBytes);
    assert.equal(restored.asset.assetId, assetId);
  });

  await check("GET 资产接口返回原始二进制与正确 MIME", async () => {
    const asset = draftReference.payload.assets[0];
    const response = await fetch(base + asset.url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), referenceBytes);
  });

  await check("客户端恢复 helper 将持久化二进制重建为可重新上传的 File", async () => {
    const asset = draftProduct.payload.assets[0];
    const restoredFile = await restoreDetailAssetFile(asset);
    assert.ok(restoredFile instanceof File);
    assert.equal(restoredFile.name, "product.png");
    assert.equal(restoredFile.type, "image/png");
    assert.deepEqual(Buffer.from(await restoredFile.arrayBuffer()), productBytes);
  });

  await check("同一资产可关联额外 group 引用", async () => {
    const assetId = draftProduct.payload.assets[0].assetId;
    const attached = await attachDetailAssets([assetId], { scope: "group", groupId: "group-A" });
    assert.equal(attached.length, 1);
    const result = await releaseDetailAssets([assetId], { scope: "draft" });
    assert.equal(result.deleted.length, 0);
    assert.equal(result.retained.length, 1);
    assert.equal((await readDetailAsset(assetId)).buffer.toString(), productBytes.toString());
  });

  await check("释放最后一个引用才删除资产文件", async () => {
    const assetId = draftProduct.payload.assets[0].assetId;
    const result = await releaseDetailAssets([assetId], { scope: "group", groupId: "group-A" });
    assert.deepEqual(result.deleted, [assetId]);
    await assert.rejects(() => getDetailAssetRecord(assetId), /detail_asset_not_found/);
  });

  await check("不同分组资产隔离且删除一个组不影响另一个组", async () => {
    const a = await upload("product", "group", "group-A", "a.png", Buffer.from("A"));
    const b = await upload("product", "group", "group-B", "b.png", Buffer.from("B"));
    const idA = a.payload.assets[0].assetId;
    const idB = b.payload.assets[0].assetId;
    assert.equal(a.payload.assets[0].groupId, "group-A");
    assert.equal(b.payload.assets[0].groupId, "group-B");
    await releaseDetailAssets([idA], { scope: "group", groupId: "group-A" });
    assert.equal((await readDetailAsset(idB)).buffer.toString(), "B");
    await releaseDetailAssets([idB], { scope: "group", groupId: "group-B" });
  });

  await check("并发上传不会覆盖索引或产生重复 assetId", async () => {
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) => (
      upload("global-reference", "draft", "", "parallel-" + index + ".png", Buffer.from("P" + index))
    )));
    const ids = results.map((item) => item.payload.assets[0].assetId);
    assert.equal(new Set(ids).size, 6);
    for (const id of ids) assert.ok((await readDetailAsset(id)).buffer.length > 0);
    await releaseDetailAssets(ids, { scope: "draft" });
  });

  await check("无效 assetId 与路径穿越请求被拒绝", async () => {
    const invalid = await fetch(base + "/api/detail-assets/not-an-id");
    assert.equal(invalid.status, 404);
    const traversal = await fetch(base + "/api/detail-assets/%2e%2e%2f..%2fetc%2fpasswd");
    assert.equal(traversal.status, 404);
  });

  await check("不支持的 MIME 上传失败且不创建资产", async () => {
    const form = new FormData();
    form.set("role", "product");
    form.set("scope", "draft");
    form.append("file", new Blob(["not-image"], { type: "application/pdf" }), "bad.pdf");
    const response = await fetch(base + "/api/detail-assets", { method: "POST", body: form });
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, /unsupported_detail_asset_mime_type/);
  });

  await check("索引存在但二进制缺失时返回明确 410", async () => {
    const uploaded = await upload("product", "draft", "", "missing.png", Buffer.from("MISSING"));
    const assetId = uploaded.payload.assets[0].assetId;
    const record = await getDetailAssetRecord(assetId);
    await unlink(record.filePath);
    const response = await fetch(base + uploaded.payload.assets[0].url);
    assert.equal(response.status, 410);
    await releaseDetailAssets([assetId], { scope: "draft" });
  });

  await check("历史生成结果目录与详情素材存储相互隔离（TX-1：权威存储为 SQLite）", async () => {
    const dataDir = path.join(root, "data");
    // TX-1：detail-assets 的权威存储已从 index.json 切到 server-tx.sqlite。
    await access(path.join(dataDir, "server-tx.sqlite"));
    const { openDatabase, closeDatabase } = await import("../../server/core/tx-db/database.js");
    const db = openDatabase({ databasePath: path.join(dataDir, "server-tx.sqlite"), runMigration: false });
    const state = db.prepare("SELECT status FROM json_migrations WHERE domain='detail-assets'").get();
    assert.equal(state?.status, "completed", "迁移状态应为 completed");
    const n = Number(db.prepare("SELECT COUNT(*) AS n FROM assets WHERE storage_key LIKE 'detail-assets/%' AND state='active'").get().n);
    assert.ok(n >= 1, "通过 API 创建的资产应存在于 SQLite");
    closeDatabase(db);
    await assert.rejects(() => access(path.join(dataDir, "history-images")));
  });

  await check("前端仅持久化 assetRefs，保留旧组无资产 ID 的兼容分支", async () => {
    const groupSource = await readFile(path.resolve("src/features/detail/detail-group.js"), "utf8");
    const stateSource = await readFile(path.resolve("src/features/detail/detail-state.js"), "utf8");
    const assetSource = await readFile(path.resolve("src/features/detail/detail-asset-persistence.mjs"), "utf8");
    assert.match(groupSource, /"assetRefs"/);
    assert.match(groupSource, /productFiles: \[\]/);
    assert.match(groupSource, /referenceFiles: \[\]/);
    assert.match(groupSource, /sanitizeDetailAssetRefs/);
    assert.match(stateSource, /detailAssetActions\.restore/);
    assert.match(stateSource, /group\.kind === "manual" \? detailProductFiles/);
    assert.match(assetSource, /restoreDetailAssetFile/);
    assert.match(assetSource, /DETAIL_DRAFT_ASSETS_KEY/);
  });

  console.log(JSON.stringify({ ok: true, total: passed, passed, failed: 0 }, null, 2));
} finally {
  if (server) {
    server.close();
    await once(server, "close");
  }
  await rm(root, { recursive: true, force: true });
}
