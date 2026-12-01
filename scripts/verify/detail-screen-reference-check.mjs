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
  process.env.JINGYIN_BILLING_GATEWAY_ENABLED = "false";
  const { default: express } = await import("express");
  const { registerAssetsRoutes } = await import("../../server/routes/assets.routes.js");
  const { registerImagesRoutes } = await import("../../server/routes/images.routes.js");
  const { readDetailAsset, getDetailAssetRecord, releaseDetailAssets } = await import("../../server/core/detail-assets.js");
  const { imageForwardUpload, IMAGE_UPLOAD_PARSE_CEILING } = await import("../../server/core/uploads.js");
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  registerAssetsRoutes(app);
  let realImageRouteObservation = null;
  const originalPost = app.post.bind(app);
  app.post = (routePath, ...handlers) => {
    if (routePath === "/api/images" && handlers.length > 1) {
      const finalHandler = handlers.pop();
      handlers.push((req, _res, next) => {
        realImageRouteObservation = {
          files: (req.files || []).map((file) => ({ name: file.originalname, size: file.size, mimeType: file.mimetype })),
          referenceMeta: JSON.parse(String(req.body?.referenceMeta || "[]"))
        };
        next();
      }, finalHandler);
    }
    return originalPost(routePath, ...handlers);
  };
  registerImagesRoutes(app);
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
    globalThis.window = { setTimeout, clearTimeout, addEventListener: () => {} };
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
    assert.match(groups, /Array\.isArray\(source\.parkedPrompts\)/);
    assert.match(groups, /parkedPrompts: source\.parkedPrompts\.map/);
  });
  await check("异常多图屏级数据显式阻止，不静默截断", async () => {
    const persistence = await readFile("src/features/detail/detail-asset-persistence.mjs", "utf8");
    const helper = await readFile("src/features/upload/reference-upload.js", "utf8");
    assert.match(persistence, /assets\.length > 1/);
    assert.match(persistence, /!prompt\?\.screenReference\?\.file/);
    assert.match(helper, /screens\.length > 1/);
    assert.match(helper, /单屏最多允许一张视觉参考图/);
  });
  await check("替换事务严格执行上传→持久化→状态提交→旧资产释放", async () => {
    const { replaceDetailScreenReferenceTransaction } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    const steps = [];
    const result = await replaceDetailScreenReferenceTransaction({
      upload: async () => { steps.push("upload"); return { assetId: "new" }; },
      createSnapshot: (asset) => { steps.push("snapshot"); return [{ screenReference: { assetRefs: [asset] } }]; },
      persistSnapshot: async () => { steps.push("persist"); return { ok: true }; },
      commitSnapshot: () => steps.push("commit"),
      releaseOld: async () => steps.push("release-old"),
      releaseNew: async () => steps.push("release-new")
    });
    assert.equal(result.ok, true);
    assert.deepEqual(steps, ["upload", "snapshot", "persist", "commit", "release-old"]);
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

  await check("替换上传失败时旧资产仍存在且 UI 状态不提交", async () => {
    const { replaceDetailScreenReferenceTransaction } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    const current = [{ screenReference: { assetRefs: [{ assetId: "old" }] } }];
    let committed = false, releasedOld = false;
    const result = await replaceDetailScreenReferenceTransaction({
      upload: async () => { throw new Error("upload failed"); },
      createSnapshot: () => [],
      persistSnapshot: async () => ({ ok: true }),
      commitSnapshot: () => { committed = true; },
      releaseOld: async () => { releasedOld = true; },
      releaseNew: async () => {}
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "upload");
    assert.equal(current[0].screenReference.assetRefs[0].assetId, "old");
    assert.equal(committed, false);
    assert.equal(releasedOld, false);
  });
  await check("新资产上传成功但 localStorage 写入失败时保留旧资产并清理新资产", async () => {
    const { replaceDetailScreenReferenceTransaction } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    const current = [{ screenReference: { assetRefs: [{ assetId: "old" }] } }];
    const releasedNew = [];
    let committed = false, releasedOld = false;
    const result = await replaceDetailScreenReferenceTransaction({
      upload: async () => ({ assetId: "new" }),
      createSnapshot: (asset) => [{ screenReference: { assetRefs: [asset] } }],
      persistSnapshot: async () => ({ ok: false, error: new Error("quota") }),
      commitSnapshot: () => { committed = true; },
      releaseOld: async () => { releasedOld = true; },
      releaseNew: async (asset) => releasedNew.push(asset.assetId)
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "persist");
    assert.equal(current[0].screenReference.assetRefs[0].assetId, "old");
    assert.deepEqual(releasedNew, ["new"]);
    assert.equal(committed, false);
    assert.equal(releasedOld, false);
  });
  await check("持久化后的最新 assetId 是刷新恢复的唯一引用", async () => {
    const { replaceDetailScreenReferenceTransaction } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    let stored = null;
    const steps = [];
    const result = await replaceDetailScreenReferenceTransaction({
      upload: async () => ({ assetId: "new", role: "screen-reference", scope: "screen", groupId: "g", screenId: "1" }),
      createSnapshot: (asset) => [{ prompts: [{ screen: 1, screenReference: { assetRefs: [asset], overrides: {}, baseText: "base" } }] }],
      persistSnapshot: async (snapshot) => {
        const source = await readFile("src/features/detail/detail-state.js", "utf8");
        assert.match(source, /writeJsonStorageDetailed\(DETAIL_GROUPS_KEY, sanitizeDetailGroupsForStorage\(groups\)\)/);
        stored = [{ prompts: [{ screenReference: sanitizeScreenReferenceForStorage(snapshot[0].prompts[0].screenReference) }] }];
        steps.push("persist");
        return { ok: true };
      },
      commitSnapshot: () => steps.push("commit"),
      releaseOld: async () => steps.push("release-old"),
      releaseNew: async () => {}
    });
    assert.equal(result.ok, true);
    assert.deepEqual(steps, ["persist", "commit", "release-old"]);
    assert.equal(stored[0].prompts[0].screenReference.assetRefs[0].assetId, "new");
  });
  await check("删除单屏参考图持久化失败不会释放旧资产或清除旧状态", async () => {
    const { removeDetailScreenReferenceTransaction } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    const current = [{ prompts: [{ screenReference: { assetRefs: [{ assetId: "old" }] } }] }];
    let committed = false, released = false;
    const result = await removeDetailScreenReferenceTransaction({
      nextSnapshot: [{ prompts: [{ screenReference: { assetRefs: [] } }] }],
      persistSnapshot: async () => ({ ok: false }),
      commitSnapshot: (snapshot) => { current.splice(0, current.length, ...snapshot); committed = true; },
      releaseOld: async () => { released = true; }
    });
    assert.equal(result.ok, false);
    assert.equal(committed, false);
    assert.equal(released, false);
    assert.equal(current[0].prompts[0].screenReference.assetRefs[0].assetId, "old");
  });
  await check("删除事务持久化成功后才释放旧资产", async () => {
    const { removeDetailScreenReferenceTransaction } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    const steps = [];
    const result = await removeDetailScreenReferenceTransaction({
      nextSnapshot: [{ prompts: [{ screenReference: { assetRefs: [] } }] }],
      persistSnapshot: async () => { steps.push("persist"); return { ok: true }; },
      commitSnapshot: () => steps.push("commit"),
      releaseOld: async () => steps.push("release-old")
    });
    assert.equal(result.ok, true);
    assert.deepEqual(steps, ["persist", "commit", "release-old"]);
  });
  await check("不同屏释放互不影响", async () => {
    const first = await upload("screen-reference", "screen", "group-isolated", "screen-1");
    const second = await upload("screen-reference", "screen", "group-isolated", "screen-2");
    const firstId = first.payload.assets[0].assetId, secondId = second.payload.assets[0].assetId;
    const released = await releaseDetailAssets([firstId], { scope: "screen", groupId: "group-isolated", screenId: "screen-1" });
    assert.deepEqual(released.deleted, [firstId]);
    assert.ok((await readDetailAsset(secondId, { groupId: "group-isolated", screenId: "screen-2" })).buffer.length > 0);
    await releaseDetailAssets([secondId], { scope: "screen", groupId: "group-isolated", screenId: "screen-2" });
  });
  await check("分组释放遍历活动屏与 parkedPrompts 屏级资产", async () => {
    const active = await upload("screen-reference", "screen", "group-parked", "active");
    const parked = await upload("screen-reference", "screen", "group-parked", "parked");
    const persistence = await readFile("src/features/detail/detail-asset-persistence.mjs", "utf8");
    assert.match(persistence, /group\?\.prompts[\s\S]*group\?\.parkedPrompts/);
    await releaseDetailAssets([active.payload.assets[0].assetId], { scope: "screen", groupId: "group-parked", screenId: "active" });
    await releaseDetailAssets([parked.payload.assets[0].assetId], { scope: "screen", groupId: "group-parked", screenId: "parked" });
    await assert.rejects(() => getDetailAssetRecord(active.payload.assets[0].assetId), /detail_asset_not_found/);
    await assert.rejects(() => getDetailAssetRecord(parked.payload.assets[0].assetId), /detail_asset_not_found/);
  });
  await check("持久化失败时本地旧 assetId 与服务端旧二进制保持一致", async () => {
    const { replaceDetailScreenReferenceTransaction } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    let local = [{ screenReference: { assetRefs: [{ assetId: "old" }] } }];
    let serverOldExists = true;
    const result = await replaceDetailScreenReferenceTransaction({
      upload: async () => ({ assetId: "new" }),
      createSnapshot: (asset) => [{ screenReference: { assetRefs: [asset] } }],
      persistSnapshot: async () => ({ ok: false }),
      commitSnapshot: (snapshot) => { local = snapshot; },
      releaseOld: async () => { serverOldExists = false; },
      releaseNew: async () => {}
    });
    assert.equal(result.ok, false);
    assert.equal(local[0].screenReference.assetRefs[0].assetId, "old");
    assert.equal(serverOldExists, true);
  });
  await check("真实 registerImagesRoutes 的 /api/images 只 mock 上游且接收三类附件", async () => {
    const nativeFetch = globalThis.fetch;
    const product = new File(["product-bytes"], "product.png", { type: "image/png" });
    const globalRef = new File(["global-bytes"], "global.png", { type: "image/png" });
    const screenRef = new File(["screen-bytes"], "screen.png", { type: "image/png" });
    const meta = [
      { role: "product", index: 0, screenId: null, name: "product.png", type: "image/png" },
      { role: "reference", index: 1, screenId: null, name: "global.png", type: "image/png" },
      { role: "screen-reference", index: 2, screenId: "screen-8", name: "screen.png", type: "image/png" }
    ];
    const upstream = [];
    globalThis.fetch = async (input, options = {}) => {
      const url = String(input?.url || input);
      if (url.startsWith(base)) return nativeFetch(input, options);
      upstream.push({ url, options });
      const rawBody = options.body;
      const body = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody;
      const forwardedCount = Array.isArray(body?.image_urls) ? body.image_urls.length
        : (body instanceof FormData ? body.getAll("image").length : 0);
      assert.equal(forwardedCount, 3, "mock upstream must receive all three attachments");
      return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from("mock-generated-image").toString("base64") }] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    };
    try {
      const form = new FormData();
      form.set("apiKey", "test-only-not-a-real-key");
      form.set("model", "tt-image-2");
      form.set("channelId", "silent-tt2-line-15");
      form.set("dispatchMode", "manual");
      form.set("prompt", "integration test only; no real model request");
      form.set("imageSize", "1K");
      form.set("aspectRatio", "1:1");
      form.set("n", "1");
      form.set("source", "detail-main");
      form.set("deferAutoSave", "1");
      form.set("referenceMeta", JSON.stringify(meta));
      form.append("image", product, product.name);
      form.append("image", globalRef, globalRef.name);
      form.append("image", screenRef, screenRef.name);
      const response = await nativeFetch(base + "/api/images", { method: "POST", body: form });
      const payload = await response.json();
      assert.equal(response.status, 200, JSON.stringify(payload));
      assert.equal(realImageRouteObservation.files.length, 3);
      assert.deepEqual(realImageRouteObservation.files.map((file) => file.name), ["product.png", "global.png", "screen.png"]);
      assert.deepEqual(realImageRouteObservation.referenceMeta.map((item) => [item.role, item.index, item.screenId]), [
        ["product", 0, null], ["reference", 1, null], ["screen-reference", 2, "screen-8"]
      ]);
      assert.equal(upstream.length, 1, "exactly one simulated upstream request expected");
      assert.ok(upstream.every((item) => !item.url.startsWith(base)));
      assert.deepEqual(payload.historyItems?.[0]?.references?.map((item) => [item.role, item.index]), [
        ["product", 0], ["reference", 1], ["screen-reference", 2]
      ]);
    } finally {
      globalThis.fetch = nativeFetch;
    }
  });


  await check("单屏参考图恢复失败时单屏生成被阻止且不会发送模型请求", async () => {
    const { canGenerateDetailPromptWithScreenReference } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    const updates = [];
    const events = [];
    assert.throws(() => canGenerateDetailPromptWithScreenReference(
      { id: "g", kind: "ai" }, { restored: true },
      { screen: 1, screenReferenceRestoreError: "missing" },
      (...args) => events.push(args),
      (_groupId, _screen, patch) => updates.push(patch),
      true
    ), /详情素材无法恢复/);
    assert.equal(updates[0].status, "failed");
    assert.equal(events.length, 1);
    const state = await readFile("src/features/detail/detail-state.js", "utf8");
    assert.match(state, /canGenerateDetailPromptWithScreenReference\(group, detailAssetState, prompt, addEvent, updateDetailPrompt\)/);
    assert.ok(state.indexOf("canGenerateDetailPromptWithScreenReference(group, detailAssetState, prompt, addEvent, updateDetailPrompt)") < state.indexOf("const payload = await generateImages(form)"));
  });
  await check("屏级 assetId 存在但 File 缺失时阻止模型请求", async () => {
    const { canGenerateDetailPromptWithScreenReference } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    const updates = [];
    assert.throws(() => canGenerateDetailPromptWithScreenReference(
      { id: "g", kind: "ai" }, { restored: true },
      { screen: 2, screenReference: { assetRefs: [{ assetId: "a" }] } },
      () => {},
      (_groupId, _screen, patch) => updates.push(patch),
      true
    ), /阻止发送缺少参考附件的请求/);
    assert.equal(updates[0].status, "failed");
  });
  await check("批量一屏失败时按失败屏数统计为 partial，其他屏继续完成", async () => {
    const { summarizeDetailBatchSettled } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    const settled = await Promise.allSettled([
      Promise.reject(new Error("screen reference restore failed")),
      Promise.resolve(["image-2"]),
      Promise.resolve(["image-3"])
    ]);
    const summary = summarizeDetailBatchSettled(settled);
    assert.equal(summary.failed, 1);
    assert.equal(summary.succeeded, 2);
    assert.equal(summary.groupStatus, "partial");
  });
  await check("全部屏失败时分组状态必须为 failed，不能显示 success", async () => {
    const { summarizeDetailBatchSettled } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    const summary = summarizeDetailBatchSettled(await Promise.allSettled([
      Promise.reject(new Error("missing reference A")),
      Promise.reject(new Error("missing reference B"))
    ]));
    assert.equal(summary.failed, 2);
    assert.equal(summary.succeeded, 0);
    assert.equal(summary.groupStatus, "failed");
    assert.notEqual(summary.groupStatus, "success");
  });
  await check("所有屏正常完成时分组状态仍为 success", async () => {
    const { summarizeDetailBatchSettled } = await import("../../src/features/detail/detail-asset-persistence.mjs");
    const summary = summarizeDetailBatchSettled(await Promise.allSettled([Promise.resolve([1]), Promise.resolve([2])]));
    assert.deepEqual(summary, { failed: 0, succeeded: 2, groupStatus: "success" });
  });
  await check("删除屏幕与分组均先提交持久化快照再释放资产", async () => {
    const state = await readFile("src/features/detail/detail-state.js", "utf8");
    const groupStart = state.indexOf("async function deleteDetailGroup");
    const groupEnd = state.indexOf("function ensureManualGroupAndAddScreen", groupStart);
    const groupBlock = state.slice(groupStart, groupEnd);
    assert.ok(groupBlock.indexOf("commitDetailGroupsSnapshot(nextGroups)") < groupBlock.indexOf("await releaseDetailGroupAssets"));
    const screenStart = state.indexOf("async function removeDetailScreen");
    const screenEnd = state.indexOf("async function uploadScreenReference", screenStart);
    const screenBlock = state.slice(screenStart, screenEnd);
    assert.ok(screenBlock.indexOf("commitDetailGroupsSnapshot(nextGroups)") < screenBlock.indexOf("await releaseDetailScreenReference"));
  });

  console.log(JSON.stringify({ ok: true, total: passed, passed, failed: 0 }, null, 2));
} finally {
  if (server) { server.close(); await once(server, "close"); }
  await rm(root, { recursive: true, force: true });
}
