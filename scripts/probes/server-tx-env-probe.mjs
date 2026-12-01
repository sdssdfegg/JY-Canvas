import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";

const results = [];
const root = await mkdtemp(path.join(tmpdir(), "jy-canvas-server-tx-probe-"));
const dbPath = path.join(root, "windows path test", "probe.sqlite");
await mkdir(path.dirname(dbPath), { recursive: true });

function record(name, status, details = {}) {
  const item = { name, status, ...details };
  results.push(item);
  console.log("PROBE_RESULT " + JSON.stringify(item));
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function probe(name, fn) {
  try { record(name, "PASS", (await fn()) ?? {}); }
  catch (error) { record(name, "FAIL", { error: String(error?.stack || error), code: error?.code ?? null }); }
}

console.log("=== SERVER-TX-ENV-PROBE-R0 ===");
console.log("node:", process.version);
console.log("process.platform:", process.platform);
console.log("process.arch:", process.arch);
console.log("execPath:", process.execPath);
console.log("temporaryRoot:", root);
console.log("databasePath:", dbPath);

await probe("sqlite_module_import", async () => ({ module: "node:sqlite", DatabaseSync: typeof DatabaseSync, nodeVersion: process.version }));
await probe("create_table_insert_query", async () => {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS probe_items (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO probe_items(value) VALUES (?)").run("hello-node24");
    const row = db.prepare("SELECT value FROM probe_items ORDER BY id DESC LIMIT 1").get();
    assert(row?.value === "hello-node24", "Inserted row did not round-trip");
    return { row };
  } finally { db.close(); }
});
await probe("transaction_rollback", async () => {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("BEGIN");
    db.prepare("INSERT INTO probe_items(value) VALUES (?)").run("must-rollback");
    db.exec("ROLLBACK");
    const row = db.prepare("SELECT COUNT(*) AS count FROM probe_items WHERE value = ?").get("must-rollback");
    assert(Number(row.count) === 0, "Rolled-back row remains visible");
    return { rolledBackRows: Number(row.count) };
  } finally { db.close(); }
});
await probe("close_reopen_persistence", async () => {
  let db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO probe_items(value) VALUES (?)").run("persist-after-reopen");
  db.close();
  db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare("SELECT value FROM probe_items WHERE value = ?").get("persist-after-reopen");
    assert(row?.value === "persist-after-reopen", "Data missing after close/reopen");
    return { persisted: row.value };
  } finally { db.close(); }
});
await probe("process_restart_persistence", async () => {
  const code = "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1], { readOnly: true }); const row = db.prepare('SELECT value FROM probe_items WHERE value = ?').get('persist-after-reopen'); db.close(); if (row?.value !== 'persist-after-reopen') process.exit(9); console.log(JSON.stringify({ persisted: row.value, platform: process.platform, version: process.version }));";
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code, dbPath], { encoding: "utf8", timeout: 15000 });
  assert(child.status === 0, "Child process failed: status=" + child.status + ", stderr=" + child.stderr);
  return { childStatus: child.status, stdout: child.stdout.trim() };
});

if (process.platform === "win32") {
  await probe("windows_path_semantics", async () => {
    const winPath = path.win32.join(root, "nested folder", "sqlite probe.sqlite");
    await mkdir(path.win32.dirname(winPath), { recursive: true });
    const db = new DatabaseSync(winPath);
    try {
      db.exec("CREATE TABLE win_path_probe (ok INTEGER NOT NULL)");
      db.prepare("INSERT INTO win_path_probe(ok) VALUES (1)").run();
      const row = db.prepare("SELECT ok FROM win_path_probe").get();
      assert(row?.ok === 1, "SQLite failed at Windows-style path");
      return { path: winPath, pathIsAbsolute: path.win32.isAbsolute(winPath), row };
    } finally { db.close(); }
  });
  await probe("windows_multi_connection_and_lock_wait", async () => {
    const lockDbPath = path.join(root, "lock-probe.sqlite");
    const first = new DatabaseSync(lockDbPath, { timeout: 1000 });
    const second = new DatabaseSync(lockDbPath, { timeout: 1000 });
    try {
      first.exec("CREATE TABLE IF NOT EXISTS lock_probe (value TEXT)");
      first.exec("BEGIN IMMEDIATE");
      const start = performance.now();
      let busyError = null;
      try { second.prepare("INSERT INTO lock_probe(value) VALUES (?)").run("blocked"); }
      catch (error) { busyError = error; }
      const elapsedMs = Math.round(performance.now() - start);
      assert(busyError, "Second connection unexpectedly wrote while first held IMMEDIATE transaction");
      assert(elapsedMs >= 700, "Lock wait was shorter than expected (" + elapsedMs + "ms)");
      first.exec("ROLLBACK");
      second.prepare("INSERT INTO lock_probe(value) VALUES (?)").run("after-release");
      const row = second.prepare("SELECT value FROM lock_probe").get();
      assert(row?.value === "after-release", "Second connection did not recover after lock release");
      return { busyCode: busyError.code ?? null, elapsedMs, recovered: row.value };
    } finally {
      try { first.exec("ROLLBACK"); } catch {}
      first.close(); second.close();
    }
  });
  await probe("windows_corrupt_database_safe_error", async () => {
    const corruptPath = path.join(root, "corrupt.sqlite");
    const corruptBytes = Buffer.from("THIS IS NOT A SQLITE DATABASE FILE");
    await writeFile(corruptPath, corruptBytes);
    let openError = null;
    let db;
    try {
      db = new DatabaseSync(corruptPath);
      db.prepare("SELECT name FROM sqlite_master LIMIT 1").all();
    } catch (error) { openError = error; }
    finally { try { db?.close(); } catch {} }
    assert(openError, "Corrupt database unexpectedly opened without error");
    const after = await readFile(corruptPath);
    assert(after.equals(corruptBytes), "Corrupt database file was modified or removed");
    return { errorCode: openError.code ?? null, fileStillExists: true, bytesUnchanged: true, size: (await stat(corruptPath)).size };
  });
} else {
  for (const name of ["windows_path_semantics", "windows_multi_connection_and_lock_wait", "windows_corrupt_database_safe_error"]) {
    record(name, "BLOCKED", { reason: "Windows-only probe; current platform is " + process.platform });
  }
}

const summary = {
  platform: process.platform, arch: process.arch, node: process.version, tempRoot: root, results,
  counts: { pass: results.filter(x => x.status === "PASS").length, fail: results.filter(x => x.status === "FAIL").length, blocked: results.filter(x => x.status === "BLOCKED").length }
};
console.log("PROBE_SUMMARY " + JSON.stringify(summary));
await writeFile(path.join(root, "probe-summary.json"), JSON.stringify(summary, null, 2), "utf8");
await rm(root, { recursive: true, force: true });
if (summary.counts.fail > 0) process.exitCode = 1;
