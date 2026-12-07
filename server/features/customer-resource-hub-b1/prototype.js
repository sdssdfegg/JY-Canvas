import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

const LOOPBACK_HOST = "127.0.0.1";
const COOKIE_NAME = "crh_b1_session";
const SESSION_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_TTL_MS = 60 * 1000;
const MAX_BODY_BYTES = 4096;

function randomToken() {
  return randomBytes(32).toString("base64url");
}

function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function loopbackAddress(value) {
  if (typeof value !== "string") return false;
  const normalized = value.startsWith("::ffff:") ? value.slice(7) : value;
  return normalized === "127.0.0.1" || normalized === "::1";
}

function readCookie(header, name) {
  if (typeof header !== "string") return "";
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) {
      const error = new Error("BODY_TOO_LARGE");
      error.code = "BODY_TOO_LARGE";
      throw error;
    }
  }
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    const error = new Error("INVALID_JSON");
    error.code = "INVALID_JSON";
    throw error;
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function expectedOrigin(port) {
  return `http://127.0.0.1:${port}`;
}

function validateBoundary(req, port, { requireFetchMetadata = true } = {}) {
  const host = req.headers.host;
  const origin = req.headers.origin;
  const expectedHost = `${LOOPBACK_HOST}:${port}`;
  const expected = expectedOrigin(port);

  // Host is an exact IP-literal + actual bound port. Hostnames are rejected,
  // including attacker-controlled DNS names resolving to loopback.
  if (typeof host !== "string" || host !== expectedHost) return "HOST_REJECTED";
  if (isIP(LOOPBACK_HOST) !== 4) return "HOST_REJECTED";
  if (!loopbackAddress(req.socket.localAddress)) return "TARGET_NOT_LOOPBACK";
  if (!loopbackAddress(req.socket.remoteAddress)) return "CLIENT_NOT_LOOPBACK";
  if (typeof origin !== "string" || origin !== expected) return "ORIGIN_REJECTED";

  if (requireFetchMetadata) {
    if (req.headers["sec-fetch-site"] !== "same-origin") return "FETCH_METADATA_REJECTED";
    const mode = req.headers["sec-fetch-mode"];
    if (mode && !["cors", "same-origin"].includes(mode)) return "FETCH_METADATA_REJECTED";
  }
  return "";
}

function parseCookieHeader(req) {
  return readCookie(req.headers.cookie, COOKIE_NAME);
}

/**
 * Isolated B1-only HTTP prototype. Nothing imports this from server/app.js;
 * no production listener, routes, settings, storage, or feature flags are touched.
 *
 * The bootstrap secret is exposed only through this in-process harness return
 * value for deterministic tests. It is never served over HTTP. This does not
 * prove an OS-backed human identity ceremony; that remains a B1 limitation.
 */
export function createB1Prototype({ vault, now = () => Date.now(), logger = () => {}, sessionTtlMs = SESSION_TTL_MS } = {}) {
  if (!vault || typeof vault.initialize !== "function") throw new TypeError("Mock Vault is required");

  const bootstrapSecret = randomToken();
  const challenges = new Map();
  const sessions = new Map();
  const audit = [];
  let vaultReady = false;

  const safeLog = (event, code) => {
    const item = Object.freeze({ event, code, at: now() });
    audit.push(item);
    try { logger(item); } catch { /* logging must never leak request data */ }
  };

  async function ensureVault() {
    if (vaultReady) return true;
    try {
      await vault.initialize();
      vaultReady = true;
      return true;
    } catch {
      vaultReady = false;
      return false;
    }
  }

  const server = createServer(async (req, res) => {
    const port = server.address()?.port;
    const boundaryError = validateBoundary(req, port);
    if (boundaryError) {
      safeLog("request_rejected", boundaryError);
      sendJson(res, 403, { error: boundaryError });
      return;
    }

    const url = new URL(req.url || "/", expectedOrigin(port));
    if (url.pathname === "/__b1__/challenge" && req.method === "GET") {
      const challenge = randomToken();
      challenges.set(challenge, now() + CHALLENGE_TTL_MS);
      sendJson(res, 200, { challenge, expiresInMs: CHALLENGE_TTL_MS });
      return;
    }

    if (url.pathname === "/__b1__/unlock" && req.method === "POST") {
      let body;
      try { body = await readJson(req); } catch {
        sendJson(res, 400, { error: "INVALID_REQUEST" });
        return;
      }
      const expiry = challenges.get(body.challenge);
      challenges.delete(body.challenge);
      const csrfValid = typeof body.challenge === "string"
        && Number.isFinite(expiry) && expiry >= now()
        && safeEqual(req.headers["x-csrf-token"], body.challenge);
      const proofValid = safeEqual(body.proof, bootstrapSecret);
      if (!csrfValid || !proofValid) {
        safeLog("unlock_rejected", "SESSION_PROOF_REJECTED");
        sendJson(res, 401, { error: "SESSION_PROOF_REJECTED" });
        return;
      }
      const sessionId = randomToken();
      const csrfToken = randomToken();
      sessions.set(sessionId, { expiresAt: now() + sessionTtlMs, csrfToken });
      sendJson(res, 200, { csrfToken, expiresInMs: sessionTtlMs }, {
        "Set-Cookie": `${COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/__b1__; Max-Age=${Math.floor(sessionTtlMs / 1000)}`
      });
      return;
    }

    if (url.pathname.startsWith("/__b1__/vault/") && req.method === "POST") {
      const sessionId = parseCookieHeader(req);
      const session = sessions.get(sessionId);
      if (!session || session.expiresAt <= now()) {
        if (sessionId) sessions.delete(sessionId);
        safeLog("vault_rejected", "SESSION_INVALID");
        sendJson(res, 401, { error: "SESSION_INVALID" });
        return;
      }
      let body;
      try { body = await readJson(req); } catch {
        sendJson(res, 400, { error: "INVALID_REQUEST" });
        return;
      }
      if (!safeEqual(req.headers["x-csrf-token"], session.csrfToken)) {
        safeLog("vault_rejected", "CSRF_REJECTED");
        sendJson(res, 403, { error: "CSRF_REJECTED" });
        return;
      }
      // Consume the CSRF nonce on every authenticated Vault operation. A
      // replay of the previous nonce is rejected even while the session lives.
      const nextCsrfToken = randomToken();
      session.csrfToken = nextCsrfToken;
      const csrfPayload = { csrfToken: nextCsrfToken };

      if (!(await ensureVault())) {
        safeLog("vault_unavailable", "VAULT_UNAVAILABLE");
        sendJson(res, 503, { error: "VAULT_UNAVAILABLE", ...csrfPayload });
        return;
      }

      const action = url.pathname.slice("/__b1__/vault/".length);
      try {
        if (action === "save") {
          await vault.save(body.ref, body.value);
          sendJson(res, 200, { saved: true, ...csrfPayload });
          return;
        }
        if (action === "read") {
          await vault.read(body.ref);
          // Secret material is intentionally never returned to the browser.
          sendJson(res, 200, { available: true, ...csrfPayload });
          return;
        }
        if (action === "delete") {
          const result = await vault.delete(body.ref);
          sendJson(res, 200, { ...result, ...csrfPayload });
          return;
        }
        sendJson(res, 404, { error: "NOT_FOUND", ...csrfPayload });
      } catch (error) {
        const code = typeof error?.code === "string" && /^VAULT_[A-Z_]+$/.test(error.code)
          ? error.code : "VAULT_OPERATION_FAILED";
        safeLog("vault_operation_failed", code);
        sendJson(res, 503, { error: code, ...csrfPayload });
      }
      return;
    }

    sendJson(res, 404, { error: "NOT_FOUND" });
  });

  return Object.freeze({
    server,
    bootstrapSecret,
    audit: () => audit.slice(),
    sessionCount: () => sessions.size
  });
}

/** Bind only IPv4 loopback. Every retry creates a fresh server with port-bound policy. */
export async function listenWithFallback(createServerForAttempt, startPort, fallbackLimit = 5) {
  for (let offset = 0; offset <= fallbackLimit; offset += 1) {
    const port = startPort + offset;
    const server = createServerForAttempt();
    const result = await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve(server.address());
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, LOOPBACK_HOST);
    }).catch((error) => ({ error }));

    if (!result.error) return { server, port: result.port, address: result.address };
    // A failed EADDRINUSE bind never entered the listening state; do not call
    // close() on an unbound server (Node reports ERR_SERVER_NOT_RUNNING).
    if (result.error.code !== "EADDRINUSE" || offset === fallbackLimit) throw result.error;
  }
  throw new Error("B1_LISTEN_FAILED");
}

export const B1_CONSTANTS = Object.freeze({
  LOOPBACK_HOST,
  COOKIE_NAME,
  SESSION_TTL_MS,
  CHALLENGE_TTL_MS
});
