import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { createMockVault, FAKE_CREDENTIAL_PREFIX } from "../../server/features/customer-resource-hub-b1/mock-vault.js";
import { createB1Prototype, listenWithFallback } from "../../server/features/customer-resource-hub-b1/prototype.js";

const results = [];
let passed = 0;
let failed = 0;
const groups = new Map();

async function check(group, name, fn) {
  try {
    await fn();
    passed += 1;
    groups.set(group, (groups.get(group) || 0) + 1);
    results.push({ group, name, status: "PASS" });
    process.stdout.write(`PASS [${group}] ${name}\n`);
  } catch (error) {
    failed += 1;
    results.push({ group, name, status: "FAIL", reason: error?.message || "unknown" });
    process.stdout.write(`FAIL [${group}] ${name}: ${error?.message || "unknown"}\n`);
  }
}

async function closeServer(server) {
  return new Promise(resolve => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

async function reservePort() {
  const server = createNetServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function request(port, path, {
  method = "GET", host = `127.0.0.1:${port}`, origin = `http://127.0.0.1:${port}`,
  fetchSite = "same-origin", cookie = "", csrf = "", body
} = {}) {
  return new Promise((resolve, reject) => {
    const headers = { origin, "sec-fetch-site": fetchSite, "sec-fetch-mode": "cors", connection: "close" };
    if (host !== "") headers.host = host;
    if (cookie) headers.cookie = cookie;
    if (csrf) headers["x-csrf-token"] = csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    const req = httpRequest({ hostname: "127.0.0.1", port, path, method, headers, setHost: host !== "" }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({
        response: {
          status: res.statusCode,
          headers: { get: name => {
            const value = res.headers[String(name).toLowerCase()];
            return Array.isArray(value) ? value.join("; ") : (value || null);
          } }
        },
        text
      }));
    });
    req.setTimeout(3000, () => req.destroy(new Error("HTTP_REQUEST_TIMEOUT")));
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

async function boot({ vault = createMockVault(), ttl = 300000, logger = () => {} } = {}) {
  const prototype = createB1Prototype({ vault, sessionTtlMs: ttl, logger });
  const port = await reservePort();
  prototype.server.listen(port, "127.0.0.1");
  await new Promise((resolve, reject) => prototype.server.once("listening", resolve).once("error", reject));
  return { ...prototype, port, close: () => closeServer(prototype.server) };
}

async function unlock(app) {
  const challengeResult = await request(app.port, "/__b1__/challenge");
  const challenge = JSON.parse(challengeResult.text).challenge;
  const unlocked = await request(app.port, "/__b1__/unlock", {
    method: "POST", csrf: challenge, body: { challenge, proof: app.bootstrapSecret }
  });
  const cookie = unlocked.response.headers.get("set-cookie")?.split(";")[0] || "";
  const csrf = JSON.parse(unlocked.text).csrfToken;
  return { status: unlocked.response.status, cookie, csrf };
}

async function main() {
  const app = await boot();
  const sentinel = `${FAKE_CREDENTIAL_PREFIX}B1_FAKE_TOKEN_SENTINEL_7f3a9c`;
  const logs = [];
  const logApp = await boot({ logger: item => logs.push(JSON.stringify(item)) });
  try {
    await check("Host / Origin", "合法本机 Host/Origin 通过", async () => {
      const r = await request(app.port, "/__b1__/challenge");
      assert.equal(r.response.status, 200);
    });
    await check("Host / Origin", "伪造 Host 被拒绝", async () => {
      const r = await request(app.port, "/__b1__/challenge", { host: "evil.example:1234" });
      assert.equal(r.response.status, 403);
      assert.match(r.text, /HOST_REJECTED/);
    });
    await check("Host / Origin", "缺失 Host 被拒绝", async () => {
      const r = await request(app.port, "/__b1__/challenge", { host: "" });
      assert.ok([400, 403].includes(r.response.status));
    });
    await check("Host / Origin", "错误端口 Host 被拒绝", async () => {
      const r = await request(app.port, "/__b1__/challenge", { host: `127.0.0.1:${app.port + 1}` });
      assert.equal(r.response.status, 403);
    });
    await check("Host / Origin", "错误 Origin 被拒绝", async () => {
      const r = await request(app.port, "/__b1__/challenge", { origin: "http://evil.example" });
      assert.equal(r.response.status, 403);
      assert.match(r.text, /ORIGIN_REJECTED/);
    });
    await check("Host / Origin", "缺失 Origin 被拒绝", async () => {
      const r = await request(app.port, "/__b1__/challenge", { origin: "" });
      assert.equal(r.response.status, 403);
    });
    await check("DNS Rebinding", "恶意域名即使请求目标为 loopback 仍拒绝", async () => {
      const r = await request(app.port, "/__b1__/challenge", { host: `rebind.attacker.test:${app.port}` });
      assert.equal(r.response.status, 403);
    });
    await check("DNS Rebinding", "Host 与 Origin 不一致被拒绝", async () => {
      const r = await request(app.port, "/__b1__/challenge", { origin: "http://127.0.0.1:1" });
      assert.equal(r.response.status, 403);
    });
    await check("DNS Rebinding", "伪造本机别名被拒绝", async () => {
      const r = await request(app.port, "/__b1__/challenge", { host: `localhost:${app.port}` });
      assert.equal(r.response.status, 403);
    });
    await check("CSRF / Fetch Metadata", "跨站 Fetch Metadata 被拒绝", async () => {
      const r = await request(app.port, "/__b1__/challenge", { fetchSite: "cross-site" });
      assert.equal(r.response.status, 403);
      assert.match(r.text, /FETCH_METADATA_REJECTED/);
    });
    await check("CSRF / Fetch Metadata", "缺失 Fetch Metadata 被拒绝", async () => {
      const r = await request(app.port, "/__b1__/challenge", { fetchSite: "" });
      assert.equal(r.response.status, 403);
    });
    await check("CSRF / Fetch Metadata", "合法 challenge 可建立一次性 CSRF nonce", async () => {
      const r = await request(app.port, "/__b1__/challenge");
      assert.equal(r.response.status, 200);
      assert.ok(JSON.parse(r.text).challenge);
    });
    await check("独立本机用户会话", "无会话访问 Vault 被拒绝", async () => {
      const r = await request(app.port, "/__b1__/vault/read", { method: "POST", body: { ref: "mock-vault:alpha" } });
      assert.equal(r.response.status, 401);
    });
    await check("独立本机用户会话", "伪造会话被拒绝", async () => {
      const r = await request(app.port, "/__b1__/vault/read", { method: "POST", cookie: "crh_b1_session=forged", body: { ref: "mock-vault:alpha" } });
      assert.equal(r.response.status, 401);
    });
    const session = await unlock(app);
    await check("独立本机用户会话", "独立 bootstrap proof 可建立 HttpOnly 会话", async () => {
      assert.equal(session.status, 200);
      assert.match(session.cookie, /^crh_b1_session=/);
      assert.ok(session.csrf);
    });
    await check("独立本机用户会话", "会话 Cookie 标记 HttpOnly 与 SameSite Strict", async () => {
      const challenge = await request(app.port, "/__b1__/challenge");
      const c = JSON.parse(challenge.text).challenge;
      const r = await request(app.port, "/__b1__/unlock", { method: "POST", csrf: c, body: { challenge: c, proof: app.bootstrapSecret } });
      const setCookie = r.response.headers.get("set-cookie") || "";
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Strict/);
    });
    await check("CSRF / Fetch Metadata", "缺失 CSRF nonce 被拒绝", async () => {
      const r = await request(app.port, "/__b1__/vault/save", { method: "POST", cookie: session.cookie, body: { ref: "mock-vault:alpha", value: sentinel } });
      assert.equal(r.response.status, 403);
    });
    await check("CSRF / Fetch Metadata", "错误 CSRF nonce 被拒绝", async () => {
      const r = await request(app.port, "/__b1__/vault/save", { method: "POST", cookie: session.cookie, csrf: "wrong", body: { ref: "mock-vault:alpha", value: sentinel } });
      assert.equal(r.response.status, 403);
    });
    await check("CSRF / Fetch Metadata", "CSRF nonce 重放被拒绝", async () => {
      const c = await request(app.port, "/__b1__/challenge");
      const nonce = JSON.parse(c.text).challenge;
      const first = await request(app.port, "/__b1__/unlock", { method: "POST", csrf: nonce, body: { challenge: nonce, proof: "wrong" } });
      const second = await request(app.port, "/__b1__/unlock", { method: "POST", csrf: nonce, body: { challenge: nonce, proof: app.bootstrapSecret } });
      assert.equal(first.response.status, 401);
      assert.equal(second.response.status, 401);
    });
    await check("独立本机用户会话", "不同会话不能互相使用", async () => {
      const other = await unlock(app);
      const r = await request(app.port, "/__b1__/vault/save", { method: "POST", cookie: other.cookie, csrf: session.csrf, body: { ref: "mock-vault:alpha", value: sentinel } });
      assert.equal(r.response.status, 403);
    });
    await check("独立本机用户会话", "会话 Cookie 跨原型实例重放被拒绝", async () => {
      const r = await request(logApp.port, "/__b1__/vault/read", {
        method: "POST", cookie: session.cookie, csrf: session.csrf,
        body: { ref: "mock-vault:alpha" }
      });
      assert.equal(r.response.status, 401);
    });
    await check("Vault", "Mock Vault 保存虚构凭据并轮换一次性 CSRF nonce", async () => {
      const previousCsrf = session.csrf;
      const r = await request(app.port, "/__b1__/vault/save", { method: "POST", cookie: session.cookie, csrf: previousCsrf, body: { ref: "mock-vault:alpha", value: sentinel } });
      assert.equal(r.response.status, 200);
      const nextCsrf = JSON.parse(r.text).csrfToken;
      assert.ok(nextCsrf && nextCsrf !== previousCsrf);
      const replay = await request(app.port, "/__b1__/vault/save", { method: "POST", cookie: session.cookie, csrf: previousCsrf, body: { ref: "mock-vault:alpha", value: sentinel } });
      assert.equal(replay.response.status, 403);
      session.csrf = nextCsrf;
    });
    await check("Vault", "Vault 读取不向浏览器返回 Token 原文", async () => {
      const r = await request(app.port, "/__b1__/vault/read", { method: "POST", cookie: session.cookie, csrf: session.csrf, body: { ref: "mock-vault:alpha" } });
      assert.equal(r.response.status, 200);
      assert.equal(r.text.includes(sentinel), false);
      session.csrf = JSON.parse(r.text).csrfToken;
    });
    await check("Vault", "删除操作成功", async () => {
      const r = await request(app.port, "/__b1__/vault/delete", { method: "POST", cookie: session.cookie, csrf: session.csrf, body: { ref: "mock-vault:alpha" } });
      assert.equal(r.response.status, 200);
      assert.equal(JSON.parse(r.text).deleted, true);
      session.csrf = JSON.parse(r.text).csrfToken;
    });
    await check("Vault", "真实格式凭据拒绝写入", async () => {
      const r = await request(app.port, "/__b1__/vault/save", { method: "POST", cookie: session.cookie, csrf: session.csrf, body: { ref: "mock-vault:real", value: "sk-real-looking-not-allowed" } });
      assert.equal(r.response.status, 503);
      assert.match(r.text, /VAULT_FIXTURE_ONLY/);
    });
    await check("Token 泄露", "日志只记录安全事件码，不包含虚构 Token", async () => {
      const c = await request(logApp.port, "/__b1__/challenge");
      const nonce = JSON.parse(c.text).challenge;
      const s = await request(logApp.port, "/__b1__/unlock", { method: "POST", csrf: nonce, body: { challenge: nonce, proof: logApp.bootstrapSecret } });
      const cookie = s.response.headers.get("set-cookie")?.split(";")[0] || "";
      const csrf = JSON.parse(s.text).csrfToken;
      await request(logApp.port, "/__b1__/vault/save", { method: "POST", cookie, csrf, body: { ref: "mock-vault:alpha", value: sentinel } });
      assert.equal(logs.join("\n").includes(sentinel), false);
    });
    await check("Token 泄露", "浏览器响应不包含虚构 Token", async () => {
      const r = await request(logApp.port, "/__b1__/vault/read", { method: "POST", cookie: (await unlock(logApp)).cookie, csrf: "invalid", body: { ref: "mock-vault:alpha" } });
      assert.equal(r.text.includes(sentinel), false);
    });
    await check("Token 泄露", "请求 URL 查询参数中的虚构 Token 不会被错误响应回显", async () => {
      const r = await request(logApp.port, `/__b1__/not-found?token=${encodeURIComponent(sentinel)}`);
      assert.equal(r.response.status, 404);
      assert.equal(r.text.includes(sentinel), false);
    });
    await check("Token 泄露", "Vault 异常响应不包含 Token 或异常堆栈", async () => {
      const broken = await boot({ vault: createMockVault({ writeFails: true }) });
      try {
        const s = await unlock(broken);
        const r = await request(broken.port, "/__b1__/vault/save", {
          method: "POST", cookie: s.cookie, csrf: s.csrf,
          body: { ref: "mock-vault:alpha", value: sentinel }
        });
        assert.equal(r.response.status, 503);
        assert.equal(r.text.includes(sentinel), false);
        assert.equal(r.text.includes("MockVaultError"), false);
        assert.equal(r.text.includes("stack"), false);
      } finally { await broken.close(); }
    });

    const expiredApp = await boot({ ttl: 1 });
    try {
      const expired = await unlock(expiredApp);
      await new Promise(resolve => setTimeout(resolve, 10));
      await check("独立本机用户会话", "过期会话 Cookie 重放被拒绝", async () => {
        const r = await request(expiredApp.port, "/__b1__/vault/read", { method: "POST", cookie: expired.cookie, csrf: expired.csrf, body: { ref: "mock-vault:alpha" } });
        assert.equal(r.response.status, 401);
      });
    } finally { await expiredApp.close(); }

    await check("Vault", "初始化失败时 fail closed", async () => {
      const broken = await boot({ vault: createMockVault({ initializeFails: true }) });
      try {
        const s = await unlock(broken);
        const r = await request(broken.port, "/__b1__/vault/save", { method: "POST", cookie: s.cookie, csrf: s.csrf, body: { ref: "mock-vault:alpha", value: sentinel } });
        assert.equal(r.response.status, 503);
      } finally { await broken.close(); }
    });
    await check("Vault", "读取失败时 fail closed", async () => {
      const broken = await boot({ vault: createMockVault({ readFails: true }) });
      try {
        const s = await unlock(broken);
        const r = await request(broken.port, "/__b1__/vault/read", { method: "POST", cookie: s.cookie, csrf: s.csrf, body: { ref: "mock-vault:alpha" } });
        assert.equal(r.response.status, 503);
      } finally { await broken.close(); }
    });
    await check("Vault", "写入失败时 fail closed", async () => {
      const broken = await boot({ vault: createMockVault({ writeFails: true }) });
      try {
        const s = await unlock(broken);
        const r = await request(broken.port, "/__b1__/vault/save", { method: "POST", cookie: s.cookie, csrf: s.csrf, body: { ref: "mock-vault:alpha", value: sentinel } });
        assert.equal(r.response.status, 503);
      } finally { await broken.close(); }
    });
    await check("Vault", "删除失败时 fail closed", async () => {
      const broken = await boot({ vault: createMockVault({ deleteFails: true }) });
      try {
        const s = await unlock(broken);
        const r = await request(broken.port, "/__b1__/vault/delete", { method: "POST", cookie: s.cookie, csrf: s.csrf, body: { ref: "mock-vault:alpha" } });
        assert.equal(r.response.status, 503);
      } finally { await broken.close(); }
    });
    await check("动态端口", "随机可用端口绑定 loopback", async () => {
      const p = await reservePort();
      const result = await listenWithFallback(() => createB1Prototype({ vault: createMockVault() }).server, p, 0);
      try {
        assert.equal(result.address, "127.0.0.1");
        const good = await request(result.port, "/__b1__/challenge");
        assert.equal(good.response.status, 200);
      } finally {
        await closeServer(result.server);
      }
    });
    await check("动态端口", "端口占用后递增 fallback", async () => {
      const p = await reservePort();
      const blocker = createNetServer();
      await new Promise((resolve, reject) => blocker.listen(p, "127.0.0.1", resolve).once("error", reject));
      try {
        const result = await listenWithFallback(() => createB1Prototype({ vault: createMockVault() }).server, p, 2);
        assert.equal(result.port, p + 1);
        const good = await request(result.port, "/__b1__/challenge");
        assert.equal(good.response.status, 200);
        await closeServer(result.server);
      } finally { await closeServer(blocker); }
    });
    await check("动态端口", "fallback 后原型仍按新端口校验 Host/Origin", async () => {
      const p = await reservePort();
      const blocker = createNetServer();
      await new Promise((resolve, reject) => blocker.listen(p, "127.0.0.1", resolve).once("error", reject));
      try {
        const prototype = createB1Prototype({ vault: createMockVault() });
        const result = await listenWithFallback(() => prototype.server, p, 2);
        try {
          const good = await request(result.port, "/__b1__/challenge");
          assert.equal(good.response.status, 200);
          const bad = await request(result.port, "/__b1__/challenge", {
            host: `127.0.0.1:${p}`, origin: `http://127.0.0.1:${p}`
          });
          assert.equal(bad.response.status, 403);
        } finally { await closeServer(result.server); }
      } finally { await closeServer(blocker); }
    });

    await check("Token 泄露", "虚构 Token 标记未进入生产原型源码", async () => {
      const fs = await import("node:fs/promises");
      const source = await fs.readFile(new URL("../../server/features/customer-resource-hub-b1/prototype.js", import.meta.url), "utf8");
      assert.equal(source.includes("B1_FAKE_TOKEN_SENTINEL_7f3a9c"), false);
      assert.equal(source.includes("localStorage"), false);
      assert.equal(source.includes("sessionStorage"), false);
    });
  } finally {
    await app.close();
    await logApp.close();
  }

  const summary = {
    total: results.length, passed, failed,
    groups: [...new Set(results.map(item => item.group))].map(group => ({
      group, total: results.filter(item => item.group === group).length,
      passed: results.filter(item => item.group === group && item.status === "PASS").length,
      failed: results.filter(item => item.group === group && item.status === "FAIL").length
    })),
    results
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (failed) process.exitCode = 1;
}

import { createServer as HttpServer, request as httpRequest } from "node:http";
main().catch(error => {
  process.stderr.write(`B1_VERIFY_FATAL: ${error?.message || "unknown"}\n`);
  process.exitCode = 1;
});
