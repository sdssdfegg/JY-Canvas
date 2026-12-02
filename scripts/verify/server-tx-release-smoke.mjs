// SERVER-TX-IMPLEMENT-R1A —— Windows 发布产物（Node SEA）数据库能力验证。
//
// 背景：R1A 数据库模块是独立基础设施，现有业务不依赖它，因此正式 release:win 产物
// 不会打包本模块。要验证"实际发布产物能加载并使用 node:sqlite"，必须构建一个与
// release:win 同机制的 SEA 产物（复制构建时的 node.exe + postject 注入 blob），
// 并在其中真实执行：初始化 DB、写入、读取、回滚、关闭、重新打开。
//
// 本脚本只写系统临时目录，不触碰用户 data 目录、不改业务源码、不改 package.json。
// 在无 postject 或非 Windows 环境时明确 SKIP（由调用方决定是否视为通过）。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, copyFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const work = mkdtempSync(path.join(os.tmpdir(), "jy-sea-sqlite-"));
const skip = (reason) => { console.log("SKIP release-smoke: " + reason); process.exit(0); };

try {
  if (process.platform !== "win32") skip("not Windows (release:win artifacts are Windows-only)");
  const postjectCli = path.join(rootDir, "node_modules", "postject", "dist", "cli.js");
  if (!existsSync(postjectCli)) skip("postject not installed (npm ci required)");

  const run = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, { stdio: "inherit", ...opts });
    if (r.status !== 0) throw new Error(`cmd failed (${r.status}): ${cmd} ${args.join(" ")}`);
  };

  // 1) SEA 入口：与发布产物同机制地使用 node:sqlite。
  const entry = path.join(work, "entry.cjs");
  const dbFile = path.join(work, "sea-test.sqlite").replace(/\\/g, "/");
  writeFileSync(entry, `
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const dbPath = ${JSON.stringify(dbFile)};
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA foreign_keys=ON");
db.exec("CREATE TABLE IF NOT EXISTS t (id TEXT PRIMARY KEY, v TEXT UNIQUE)");
db.prepare("INSERT INTO t(id,v) VALUES(?,?)").run("a", "x");
try { db.prepare("INSERT INTO t(id,v) VALUES(?,?)").run("b", "x"); throw new Error("UNIQUE_NOT_ENFORCED"); }
catch (e) { if (!/UNIQUE/i.test(String(e.message))) throw e; }
db.exec("BEGIN IMMEDIATE");
db.prepare("INSERT INTO t(id,v) VALUES(?,?)").run("c", "y");
db.exec("ROLLBACK");
if (db.prepare("SELECT * FROM t WHERE id='c'").get()) throw new Error("ROLLBACK_FAILED");
const rows = db.prepare("SELECT * FROM t ORDER BY id").all();
db.close();
const db2 = new DatabaseSync(dbPath);
const reopened = db2.prepare("SELECT * FROM t WHERE id='a'").get();
db2.close();
console.log("SEA_SQLITE_OK " + JSON.stringify({ rows, reopened }));
`);

  // 2) esbuild 打成单文件 CJS（无外部依赖，node:sqlite 保留为内置 require）。
  const esbuildCli = path.join(rootDir, "node_modules", "esbuild", "bin", "esbuild");
  const bundle = path.join(work, "bundle.cjs");
  if (existsSync(esbuildCli)) {
    run(process.execPath, [esbuildCli, entry, "--bundle", "--platform=node", "--format=cjs", "--outfile=" + bundle]);
  } else {
    skip("esbuild CLI not found");
  }

  // 3) Node SEA 配置 + blob（与 release:win 相同机制）。
  const seaConfig = path.join(work, "sea-config.json");
  const blob = path.join(work, "sea.blob");
  writeFileSync(seaConfig, JSON.stringify({
    main: bundle,
    output: blob,
    disableSEAWarning: true
  }));
  run(process.execPath, ["--experimental-sea-config", seaConfig], { cwd: work });

  // 4) 复制构建时 node.exe 并注入 SEA blob（与 release:win 相同）。
  const exe = path.join(work, "sea-sqlite-test.exe");
  copyFileSync(process.execPath, exe);
  run(process.execPath, [postjectCli, exe, "NODE_SEA_BLOB", blob,
    "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"]);

  // 5) 运行发布形态产物，验证输出。
  const result = spawnSync(exe, [], { encoding: "utf8" });
  const output = String(result.stdout || "") + String(result.stderr || "");
  if (result.status !== 0) throw new Error("SEA exe failed: " + output.slice(0, 800));
  assert.match(output, /SEA_SQLITE_OK/, "SEA exe did not report success: " + output.slice(0, 800));
  console.log("PASS release:win-style SEA artifact loaded node:sqlite and completed CRUD/rollback/reopen");
  console.log(output.trim());
} catch (error) {
  console.error("FAIL release-smoke: " + (error?.stack || error));
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
