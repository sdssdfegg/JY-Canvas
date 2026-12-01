import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import {
  SCREEN_REFERENCE_DIMENSIONS, DEFAULT_SCREEN_REFERENCE_OVERRIDES,
  normalizeScreenReference, sanitizeScreenReferenceForStorage,
  compileScreenReferencePrompt, stripScreenReferenceGuidance
} from "../../src/features/detail/detail-screen-reference.mjs";

const root = await mkdtemp(path.join(os.tmpdir(), "jy-d1c-assets-"));
process.env.JINGYIN_RELEASE_ROOT = root;
let server;
let passed = 0;
const check = async (name, task) => {
  await task();
  passed += 1;
  console.log("PASS " + name);
};
try {
  const { default: express } = await import("express");
  const { registerAssetsRoutes } = await import("../../server/routes/assets.routes.js");
  const { readDetailAsset, getDetailAssetRecord, releaseDetailAssets } = await import("../../server/core/detail-assets.js");
  const { imageForwardUpload, IMAGE_UPLOAD_PARSE_CEILING } = await import("../../server/core/uploads.js");
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  registerAssetsRoutes(app);
  app.post("/test-image-forward", imageForwardUpload.array("image", IMAGE_UPLOAD_PARSE_CEILING), (req, res) => {
    res.json({
      files: (req.files || []).map((file) => ({ name: file.originalname, size: file.size, mimeType: file.mimetype })),
      referenceMeta: req.body?.referenceMeta || "[]"
    });
  });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const bytes = Buffer.from("screen-reference-image");
  const upload = async (role, scope, groupId, screenId, data = bytes) => {
    const form = new FormData();
    form.set("role", role);
    form.set("scope", scope);
    if (groupId) form.set("groupId", groupId);
    if (screenId !== undefined && screenId !== null) form.set("screenId", String(screenId));
    form.append("file", new Blob([data], { type: "image/png" }), "screen.png");
    const response = await fetch(base + "/api/detail-assets", { method: "POST", body: form });
    return { response, payload: await response.json() };
  };

  await check("七维契约字段与默认值固定", async () => {
    assert.deepEqual(SCREEN_REFERENCE_DIMENSIONS.map((item) => item.key), [
      "composition", "layoutHierarchy", "contentOrganization", "sceneAtmosphere",
      "colorPalette", "overallStyle", "lighting"
    ]);
    assert.deepEqual(DEFAULT_SCREEN_REFERENCE_OVERRIDES, {
      composition: true, layoutHierarchy: true, contentOrganization: true,
      sceneAtmosphere: false, colorPalette: false, overallStyle: false, lighting: false
    });
  });
  await check("旧数据缺失 screenReference 时按默认值加载", async () => {
    assert.deepEqual(normalizeScreenReference().overrides, DEFAULT_SCREEN_REFERENCE_OVERRIDES);
    assert.deepEqual(normalizeScreenReference().assetRefs, []);
  });
  await check("screen-reference 只允许 screen scope", async () => {
    const bad = await upload("screen-reference", "group", "g", "1");
    assert.equal(bad.response.status, 400);
    assert.match(bad.payload.message, /screen_reference_requires_screen_scope/);
  });
  await check("非法 role 被拒绝", async () => {
    const bad = await upload("unknown-role", "screen", "g", "1");
    assert.equal(bad.response.status, 400);
    assert.match(bad.payload.message, /invalid_detail_asset_role/);
  });
  await check("screen scope 缺 groupId 被拒绝", async () => {
    const bad = await upload("screen-reference", "screen", "", "1");
    assert.equal(bad.response.status, 400);
    assert.match(bad.payload.message, /detail_asset_group_id_required/);
  });
  await check("screen scope 缺 screenId 被拒绝", async () => {
    const bad = await upload("screen-reference", "screen", "g", "");
    assert.equal(bad.response.status, 400);
    assert.match(bad.payload.message, /detail_asset_screen_id_required/);
  });
  await check("product 与 global-reference 不能使用 screen scope", async () => {
    for (const role of ["product", "global-reference"]) {
      const bad = await upload(role, "screen", "g", "1");
      assert.equal(bad.response.status, 400);
      assert.match(bad.payload.message, /screen_scope_requires_screen_reference_role/);
    }
  });
  const owned = await upload("screen-reference", "screen", "group-A", "screen-42");
  assert.equal(owned.response.status, 200);
  const ownedId = owned.payload.assets[0].assetId;
  await check("合法上传保存 role、groupId、screenId 与二进制", async () => {
    const asset = owned.payload.assets[0];
    assert.equal(asset.role, "screen-reference");
    assert.equal(asset.scope, "screen");
    assert.equal(asset.groupId, "group-A");
    assert.equal(asset.screenId, "screen-42");
    assert.deepEqual((await readDetailAsset(asset.assetId, { groupId: "group-A", screenId: "screen-42" })).buffer, bytes);
  });
  await check("publicAsset 返回本资产所属屏幕身份", async () => {
    const { asset } = await getDetailAssetRecord(ownedId, { groupId: "group-A", screenId: "screen-42" });
    assert.equal(asset.screenId, "screen-42");
    assert.equal(asset.groupId, "group-A");
  });
  await check("读取单屏资产必须提供匹配 groupId/screenId", async () => {
    await assert.rejects(() => getDetailAssetRecord(ownedId), /detail_asset_reference_mismatch/);
    await assert.rejects(() => getDetailAssetRecord(ownedId, { groupId: "group-B", screenId: "screen-42" }), /detail_asset_reference_mismatch/);
    const response = await fetch(base + "/api/detail-assets/" + ownedId);
    assert.equal(response.status, 404);
    const valid = await fetch(base + "/api/detail-assets/" + ownedId + "?groupId=group-A&screenId=screen-42");
    assert.equal(valid.status, 200);
    assert.deepEqual(Buffer.from(await valid.arrayBuffer()), bytes);
  });
  await check("刷新恢复 helper 使用屏级身份查询并重建 File", async () => {
    const nativeFetch = globalThis.fetch;
    globalThis.window = { setTimeout, clearTimeout };
    globalThis.fetch = (input, options) => nativeFetch(new URL(String(input), base), options);
    try {
      const { restoreDetailAssetFile } = await import("../../src/features/detail/detail-asset-persistence.mjs");
      const file = await restoreDetailAssetFile(owned.payload.assets[0]);
      assert.ok(file instanceof File);
      assert.equal(file.name, "screen.png");
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
    } finally {
      globalThis.fetch = nativeFetch;
    }
  });
  await check("screen-reference 不能跨屏 attach", async () => {
    const response = await fetch(base + "/api/detail-assets/attach", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ assetIds: [ownedId], scope: "screen", groupId: "group-A", screenId: "screen-43" })
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, /screen_reference_identity_mismatch/);
  });
  await check("screen-reference 不能跨组 attach", async () => {
    const response = await fetch(base + "/api/detail-assets/attach", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ assetIds: [ownedId], scope: "screen", groupId: "group-B", screenId: "screen-42" })
    });
    assert.equal(response.status, 400);
  });
  await check("其他 scope 不能释放单屏资产", async () => {
    const response = await fetch(base + "/api/detail-assets/release", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ assetIds: [ownedId], scope: "group", groupId: "group-A" })
    });
    assert.equal(response.status, 400);
    assert.ok((await readDetailAsset(ownedId, { groupId: "group-A", screenId: "screen-42" })).buffer.length > 0);
  });
  await check("错误 screenId release 不影响原资产", async () => {
    const response = await fetch(base + "/api/detail-assets/release", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ assetIds: [ownedId], scope: "screen", groupId: "group-A", screenId: "other" })
    });
    assert.equal(response.status, 400);
    assert.ok((await readDetailAsset(ownedId, { groupId: "group-A", screenId: "screen-42" })).buffer.length > 0);
  });
  await check("精确屏级 release 才删除最后引用", async () => {
    const result = await releaseDetailAssets([ownedId], { scope: "screen", groupId: "group-A", screenId: "screen-42" });
    assert.deepEqual(result.deleted, [ownedId]);
    await assert.rejects(() => getDetailAssetRecord(ownedId), /detail_asset_not_found/);
  });
  await check("屏幕身份不能伪造为共享引用", async () => {
    const first = await upload("screen-reference", "screen", "group-A", "screen-1");
    const id = first.payload.assets[0].assetId;
    const response = await fetch(base + "/api/detail-assets/attach", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ assetIds: [id], scope: "screen", groupId: "group-A", screenId: "screen-2" })
    });
    assert.equal(response.status, 400);
    assert.ok((await readDetailAsset(id, { groupId: "group-A", screenId: "screen-1" })).buffer.length > 0);
    await releaseDetailAssets([id], { scope: "screen", groupId: "group-A", screenId: "screen-1" });
  });
  await check("覆盖配色时只允许配色维度覆盖，其余维度继承", async () => {
    const ref = normalizeScreenReference({ assetRefs: [{ assetId: "a" }], overrides: { colorPalette: true } });
    const prompt = compileScreenReferencePrompt("原始屏级提示词", ref);
    assert.match(prompt, /允许本屏参考图指导色调/);
    assert.match(prompt, /场景与氛围/);
    assert.match(prompt, /整体视觉风格/);
    assert.match(prompt, /光线与布光/);
    assert.equal((prompt.match(/【本屏视觉参考执行规则】/g) || []).length, 1);
  });
  await check("单独覆盖整体风格不会误开启色调和布光", async () => {
    const ref = normalizeScreenReference({ assetRefs: [{ assetId: "a" }], overrides: { overallStyle: true } });
    const prompt = compileScreenReferencePrompt("基础", ref);
    assert.match(prompt, /允许本屏参考图指导整体视觉风格/);
    assert.doesNotMatch(prompt, /允许本屏参考图指导色调/);
    assert.doesNotMatch(prompt, /允许本屏参考图指导光线/);
  });
  await check("默认仅前三维覆盖、后四维继承", async () => {
    const prompt = compileScreenReferencePrompt("base", { assetRefs: [{ assetId: "a" }] });
    assert.match(prompt, /构图关系与镜头视角/);
    assert.match(prompt, /排版、文字层级/);
    assert.match(prompt, /内容分区/);
    assert.match(prompt, /场景与氛围、色调与配色、整体视觉风格、光线与布光/);
  });
  await check("无单屏参考图时不追加规则、七维继承全局", async () => {
    assert.equal(compileScreenReferencePrompt("原始内容", { assetRefs: [] }), "原始内容");
  });
  await check("重复编译不会重复追加指导语", async () => {
    const ref = normalizeScreenReference({ assetRefs: [{ assetId: "a" }] });
    const onceText = compileScreenReferencePrompt("base", ref);
    assert.equal(compileScreenReferencePrompt(stripScreenReferenceGuidance(onceText), ref), onceText);
  });
  await check("用户原始提示词可完整恢复", async () => {
    const compiled = compileScreenReferencePrompt("用户自行编辑的提示词", { assetRefs: [{ assetId: "a" }] });
    assert.equal(stripScreenReferenceGuidance(compiled), "用户自行编辑的提示词");
  });
  await check("本地持久化只保存 assetRefs 和 overrides，不保存 File", async () => {
    const clean = sanitizeScreenReferenceForStorage({
      assetRefs: [{ assetId: "a", role: "screen-reference", scope: "screen", groupId: "g", screenId: "8", file: {} }],
      overrides: { colorPalette: true }, baseText: "base", file: new File(["x"], "x.png")
    });
    assert.equal(clean.assetRefs.length, 1);
    assert.equal(clean.overrides.colorPalette, true);
    assert.equal("file" in clean, false);
    assert.equal("file" in clean.assetRefs[0], false);
  });
  await check("真实 FormData 附件顺序与 referenceMeta 角色/index 对齐，且屏间隔离", async () => {
    const { buildDetailImageAttachments } = await import("../../src/features/upload/reference-upload.js");
    const product = new File(["p"], "product.png", { type: "image/png" });
    const global = new File(["g"], "global.png", { type: "image/png" });
    const screenA = new File(["a"], "screen-a.png", { type: "image/png" });
    const screenB = new File(["b"], "screen-b.png", { type: "image/png" });
    const a = buildDetailImageAttachments([product], [global], [screenA], "screen-A");
    const form = new FormData();
    a.files.forEach((file) => form.append("image", file, file.name));
    form.set("referenceMeta", JSON.stringify(a.referenceMeta));
    assert.deepEqual(form.getAll("image").map((file) => file.name), ["product.png", "global.png", "screen-a.png"]);
    assert.deepEqual(JSON.parse(form.get("referenceMeta")).map((item) => [item.role, item.index]), [
      ["product", 0], ["reference", 1], ["screen-reference", 2]
    ]);
    assert.equal(JSON.parse(form.get("referenceMeta"))[2].screenId, "screen-A");
    const received = await fetch(base + "/test-image-forward", { method: "POST", body: form });
    assert.equal(received.status, 200);
    const serverPayload = await received.json();
    assert.deepEqual(serverPayload.files.map((item) => item.name), ["product.png", "global.png", "screen-a.png"]);
    assert.deepEqual(JSON.parse(serverPayload.referenceMeta).map((item) => [item.role, item.index]), [
      ["product", 0], ["reference", 1], ["screen-reference", 2]
    ]);
    const b = buildDetailImageAttachments([product], [global], [screenB], "screen-B");
    assert.equal(b.files[2].name, "screen-b.png");
    assert.equal(b.referenceMeta[2].screenId, "screen-B");
    assert.equal(b.files.length, 3);
    assert.throws(() => buildDetailImageAttachments([product], [global], [screenA, screenB], "screen-A"), /单屏最多允许一张/);
  });
  await check("生图附件链路包含当前屏素材且没有静默 slice", async () => {
    const source = await readFile("src/features/detail/detail-state.js", "utf8");
    assert.match(source, /indexes\.length === 0 \? \[\]/);
    assert.match(source, /selectedScreenReferenceFiles/);
    assert.match(source, /buildDetailImageAttachments/);
    assert.doesNotMatch(source, /runFiles = .*\.slice\(0,\s*6\)/);
    assert.match(source, /form\.append\("image", file, file\.name\)/);
    assert.match(source, /maxInputImages/);
  });
  await check("屏级资产刷新恢复、组删除、屏删除代码路径已接入", async () => {
    const persistence = await readFile("src/features/detail/detail-asset-persistence.mjs", "utf8");
    const state = await readFile("src/features/detail/detail-state.js", "utf8");
    const groups = await readFile("src/features/detail/detail-group.js", "utf8");
    assert.match(persistence, /restoreScreenList/);
    assert.match(persistence, /scope: "screen", groupId: group\.id, screenId: prompt\.screen/);
    assert.match(state, /releaseDetailScreenReference\(groupId, deletingPrompt/);
    assert.match(groups, /parkedPrompts: \(source\.parkedPrompts/);
  });
  await check("异常多图屏级数据显式阻止，不静默截断", async () => {
    const state = await readFile("src/features/detail/detail-state.js", "utf8");
    const helper = await readFile("src/features/upload/reference-upload.js", "utf8");
    assert.match(state, /screenReference\?\.assetRefs\?\.length > 1/);
    assert.match(helper, /screens\.length > 1/);
    assert.match(helper, /单屏最多允许一张视觉参考图/);
  });
  await check("替换先完成新资产上传与状态绑定，再释放旧资产", async () => {
    const state = await readFile("src/features/detail/detail-state.js", "utf8");
    const start = state.indexOf("async function uploadScreenReference");
    const end = state.indexOf("function removeScreenReference", start);
    const block = state.slice(start, end);
    assert.ok(block.indexOf("await postForm") < block.indexOf("setDetailGroups(nextGroups)"));
    assert.ok(block.indexOf("setDetailGroups(nextGroups)") < block.indexOf("await postJson(\"/api/detail-assets/release\""));
    assert.match(block, /catch \(error\)/);
  });
  await check("自动详情 UI 有紧凑参考入口与七维设置弹窗，手动详情不显示", async () => {
    const ui = await readFile("src/features/detail/DetailView.jsx", "utf8");
    assert.match(ui, /detailScreenReferenceTrigger/);
    assert.match(ui, /aria-label="单屏视觉参考设置"/);
    assert.match(ui, /SCREEN_REFERENCE_DIMENSIONS\.map/);
    assert.match(ui, /activeDetailGroup\.kind !== "manual"/);
  });
  await check("提示词展示、复制与发送使用编译后的 prompt.text", async () => {
    const ui = await readFile("src/features/detail/DetailView.jsx", "utf8");
    const state = await readFile("src/features/detail/detail-state.js", "utf8");
    assert.match(ui, /value=\{prompt\.text\}/);
    assert.match(ui, /copyText\(prompt\.text/);
    assert.match(state, /form\.set\("prompt", prompt\.text\)/);
    assert.match(state, /prompt: prompt\.text/);
  });
  console.log(JSON.stringify({ ok: true, total: passed, passed, failed: 0 }, null, 2));
} finally {
  if (server) { server.close(); await once(server, "close"); }
  await rm(root, { recursive: true, force: true });
}
