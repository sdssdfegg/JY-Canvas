import { existsSync } from "node:fs";
import path from "node:path";
import { rootDir } from "./core/app-paths.js";
import { PORT } from "./core/runtime-config.js";
import { attachFrontend, listenOnPort } from "./app.js";
// SERVER-TX-R1B：本地安装身份在服务开放前初始化；同一 dataDir 的多进程复用同一身份。
// 初始化失败必须明确挡住启动（不监听端口），且绝不生成第二份身份。
import { initializeInstallationIdentityCached } from "./core/identity/installation-identity.js";
// P1-6：换装任务启动恢复（零依赖叶子，只依赖 app-paths + task-store/state-machine）。
// 契约：runAiTryonStartupRecovery 永不抛出，恢复失败绝不能挡住服务启动。
import { runAiTryonStartupRecovery } from "./ai-tryon/recovery.js";

// 发布版（打包 exe / 以 release 模式构建）运行时必须命中 production 分支，
// 否则 server/app.js 的 attachFrontend() 会拉起 vite dev server（启动进入慢）。
// 标记由 scripts/secure-win-release.mjs 在构建后写入：
//   - dist/.release-mode        → 覆盖 `node server/index.js` 直接运行（rootDir=仓库根）
//   - <exe 目录>/.release-mode   → 覆盖打包 exe（rootDir 运行时解析到数据目录，dist 不在其下）
// dev 模式两者都不存在 ⇒ 不置 production ⇒ 仍走 vite dev server（HMR 正常）。
if (!process.env.NODE_ENV) {
  const markerInDist = existsSync(path.join(rootDir, "dist", ".release-mode"));
  const markerNextToExe = existsSync(path.join(path.dirname(process.execPath), ".release-mode"));
  if (markerInDist || markerNextToExe) {
    process.env.NODE_ENV = "production";
  }
}

attachFrontend().then(async () => {
  // SERVER-TX-R1B：身份初始化在 listenOnPort 之前；失败由下方 catch 明确报错并阻止启动。
  await initializeInstallationIdentityCached();
  // 非终态换装任务收敛（绝不自动重新生图，只按既有证据落到终态）。
  await runAiTryonStartupRecovery();
  listenOnPort(PORT);
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
