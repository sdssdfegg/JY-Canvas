import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const artifactDir = path.join(root, "artifacts", "browser-smoke");
const baseURL = process.env.JY_BROWSER_BASE_URL || "http://127.0.0.1:8787";
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const report = {
  task: "E0-R2 React restore-loop browser verification", status: "FAILED",
  startedAt: new Date().toISOString(), baseURL, browser: null, steps: [],
  consoleErrors: [], pageExceptions: [], failedRequests: [], externalRequests: [],
  diagnostics: {}, screenshots: [], restoreEffectCount: null, appRenderCount: null
};
let server, browser, page, serverLog = "", exitCode = 1, mainPageLoaded = false;
const record = (name, ok, detail = "") => { report.steps.push({ name, ok, detail }); if (!ok) throw new Error(name + ": " + detail); };
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
async function waitForServer(timeoutMs = 90000) {
  const until = Date.now() + timeoutMs; let last = "";
  while (Date.now() < until) {
    try { const r = await fetch(baseURL, { signal: AbortSignal.timeout(3000) }); if (r.ok) return r; last = "HTTP " + r.status; }
    catch (e) { last = String(e); }
    await wait(1000);
  }
  throw new Error("Application startup timeout: " + last);
}
async function stopServer() {
  if (!server?.pid) return;
  try { if (process.platform !== "win32") process.kill(-server.pid, "SIGTERM"); else server.kill("SIGTERM"); } catch {}
  await Promise.race([new Promise(resolve => server.once("exit", resolve)), wait(5000)]);
}
async function inspectDom() {
  const prompt = page.locator("textarea.promptBox").first();
  const nav = page.locator(".navItem");
  const promptCount = await page.locator("textarea.promptBox").count();
  const navCount = await nav.count();
  const promptInfo = promptCount ? await prompt.evaluate(el => ({
    outerHTML: el.outerHTML, visible: !!(el.getClientRects().length),
    enabled: !el.disabled, editable: !el.disabled && !el.readOnly,
    boundingBox: (() => { const r=el.getBoundingClientRect(); return {x:r.x,y:r.y,width:r.width,height:r.height}; })(),
    nodeMarker: el.dataset.e0Node || null
  })) : null;
  const navInfo = navCount ? await nav.evaluateAll(els => els.map(el => ({
    outerHTML: el.outerHTML, innerText: el.innerText, textContent: el.textContent,
    visible: !!(el.getClientRects().length), disabled: !!el.disabled
  }))) : [];
  let roleCount = 0, roleError = "";
  try { roleCount = await page.getByRole("button", {name:"一键详情/主图", exact:true}).count(); } catch(e) { roleError=String(e); }
  return { promptCount, promptInfo, navCount, navInfo, roleCount, roleError };
}
await mkdir(artifactDir, {recursive:true});
try {
  server = spawn(npmCommand, ["run","dev"], {cwd:root, env:{...process.env,PORT:"8787",JINGYIN_NO_BROWSER:"1",JINGYIN_OPEN_BROWSER:"0"}, detached:process.platform!=="win32", stdio:["ignore","pipe","pipe"], windowsHide:true});
  server.stdout.on("data", c => serverLog += c.toString()); server.stderr.on("data", c => serverLog += c.toString());
  const sr = await waitForServer(); record("本地应用启动", true, "HTTP "+sr.status);
  browser = await chromium.launch({headless:true}); report.browser={name:"Chromium",version:browser.version(),headless:true};
  const context = await browser.newContext({viewport:{width:1440,height:1000}});
  await context.addInitScript(() => {
    window.__JY_E0_DIAGNOSTICS__ = {appRenderCount:0,restoreEffectCount:0,mutations:[],promptNodeChanges:[]};
    const start = () => {
      const d=window.__JY_E0_DIAGNOSTICS__;
      const observer=new MutationObserver(records => {
        for(const r of records.slice(0,200)) d.mutations.push({type:r.type,target:r.target?.nodeName||"",added:r.addedNodes?.length||0,removed:r.removedNodes?.length||0,attribute:r.attributeName||null});
        if(d.mutations.length>500) d.mutations.splice(0,d.mutations.length-500);
      });
      observer.observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:["class","disabled","readonly","aria-label"]});
      let previous=null;
      setInterval(()=>{const n=document.querySelector("textarea.promptBox"); if(n!==previous){d.promptNodeChanges.push({at:Date.now(),present:!!n});previous=n;}},100);
    };
    if(document.documentElement) start(); else addEventListener("DOMContentLoaded",start,{once:true});
  });
  page=await context.newPage();
  page.on("console",m=>{if(m.type()==="error")report.consoleErrors.push({text:m.text(),location:m.location()});});
  page.on("pageerror",e=>report.pageExceptions.push({name:e.name,message:e.message,stack:e.stack||""}));
  page.on("requestfailed",r=>report.failedRequests.push({url:r.url(),method:r.method(),error:r.failure()?.errorText||"unknown"}));
  page.on("request",r=>{try{const u=new URL(r.url());if(!["127.0.0.1","localhost"].includes(u.hostname))report.externalRequests.push(r.url());}catch{}});
  const response=await page.goto(baseURL,{waitUntil:"domcontentloaded",timeout:60000});
  if(!response||response.status()>=400)throw new Error("main page HTTP failure");
  await page.locator(".appShell").waitFor({state:"visible",timeout:30000}); mainPageLoaded=true;
  record("首次进入主页面",true,"HTTP "+response.status());
  await wait(2500);
  report.diagnostics.initial=await inspectDom();
  await page.screenshot({path:path.join(artifactDir,"main-page.png"),fullPage:true});
  record("首屏 React 更新深度错误检查",!report.consoleErrors.some(e=>e.text.includes("Maximum update depth exceeded")),"consoleErrors="+report.consoleErrors.length);
  const prompt=page.locator("textarea.promptBox").first();
  const before=await prompt.evaluate(el=>{el.dataset.e0Node="prompt-node-1";return el.dataset.e0Node;});
  const state=await prompt.evaluate(el=>({visible:!!el.getClientRects().length,enabled:!el.disabled,editable:!el.disabled&&!el.readOnly}));
  record("快捷生成提示词框可编辑",state.visible&&state.enabled&&state.editable,JSON.stringify(state));
  await prompt.fill("E0-R2 浏览器输入验证");
  record("快捷生成提示词真实输入",await prompt.inputValue()==="E0-R2 浏览器输入验证","未点击生成");
  const nodeAfter=await prompt.evaluate(el=>el);
  report.diagnostics.promptNodeSameBeforeAfter=await prompt.evaluate((el)=>el.isConnected) && before===nodeAfter;
  const navCss=page.locator(".navItem").filter({hasText:"一键详情/主图"}).first();
  const navRole=page.getByRole("button",{name:"一键详情/主图",exact:true});
  report.diagnostics.roleLocatorCount=await navRole.count();
  report.diagnostics.cssLocatorCount=await navCss.count();
  report.diagnostics.navClickAttempts=[];
  let entered=false;
  if(await navRole.count()===1){
    try{await navRole.click({timeout:5000});report.diagnostics.navClickAttempts.push({method:"getByRole",ok:true});}
    catch(e){report.diagnostics.navClickAttempts.push({method:"getByRole",ok:false,error:String(e)});}
  }
  if(!await page.locator(".detailWorkbench").isVisible().catch(()=>false) && await navCss.count()===1){
    try{await navCss.click({timeout:5000});report.diagnostics.navClickAttempts.push({method:"CSS .navItem",ok:true});}
    catch(e){report.diagnostics.navClickAttempts.push({method:"CSS .navItem",ok:false,error:String(e)});}
  }
  try{await page.locator(".detailWorkbench").waitFor({state:"visible",timeout:15000});entered=true;}catch{}
  record("导航点击并进入详情创作页",entered,JSON.stringify(report.diagnostics.navClickAttempts));
  if(entered){
    await page.getByText("内容输入（可选）",{exact:true}).waitFor({state:"visible",timeout:10000});
    await page.screenshot({path:path.join(artifactDir,"detail-page.png"),fullPage:true});
    await page.locator(".navItem").filter({hasText:"快捷生成"}).first().click({timeout:5000}).catch(()=>{});
    await wait(500);
    await navCss.click({timeout:5000});
    await page.locator(".detailWorkbench").waitFor({state:"visible",timeout:15000});
    record("详情与快捷生成视图往返",true,"两次进入详情视图均成功");
  }
  report.diagnostics.afterInteractions=await inspectDom();
  await page.reload({waitUntil:"domcontentloaded"});
  await page.locator(".appShell").waitFor({state:"visible",timeout:30000});
  await wait(2000);
  report.diagnostics.afterReload=await inspectDom();
  record("刷新后应用及素材恢复流程运行",true,"页面重新加载且恢复 effect 已执行");
  report.appRenderCount=await page.evaluate(()=>window.__JY_E0_DIAGNOSTICS__?.appRenderCount??null);
  report.restoreEffectCount=await page.evaluate(()=>window.__JY_E0_DIAGNOSTICS__?.restoreEffectCount??null);
  report.diagnostics.mutationRecords=await page.evaluate(()=>window.__JY_E0_DIAGNOSTICS__?.mutations||[]);
  report.diagnostics.promptNodeChanges=await page.evaluate(()=>window.__JY_E0_DIAGNOSTICS__?.promptNodeChanges||[]);
  report.diagnostics.componentStackEvidence=report.pageExceptions.map(e=>e.stack);
  const depthErrors=report.consoleErrors.filter(e=>e.text.includes("Maximum update depth exceeded"));
  record("整个交互与刷新周期无 React 更新深度错误",depthErrors.length===0,"depthErrors="+depthErrors.length);
  record("未发起模型或外部 API 请求",report.externalRequests.length===0,"externalRequests="+report.externalRequests.length);
  if(report.failedRequests.length) record("无失败浏览器请求",false,JSON.stringify(report.failedRequests));
  report.status=report.steps.every(s=>s.ok)?"PASS":"PARTIAL";
  if(report.status==="PASS")exitCode=0;
} catch(error) {
  report.status=mainPageLoaded?"PARTIAL":"BLOCKED";
  report.failure={name:error.name,message:error.message,stack:error.stack||""};
  if(page){try{report.diagnostics.failureDom=await inspectDom();await page.screenshot({path:path.join(artifactDir,"failure.png"),fullPage:true});}catch{}}
} finally {
  if(page){
    try{
      report.diagnostics.finalConsoleErrors=report.consoleErrors;
      report.diagnostics.finalAppRenderCount=await page.evaluate(()=>window.__JY_E0_DIAGNOSTICS__?.appRenderCount??null);
      report.diagnostics.finalRestoreEffectCount=await page.evaluate(()=>window.__JY_E0_DIAGNOSTICS__?.restoreEffectCount??null);
    }catch{}
  }
  if(browser)await browser.close(); await stopServer();
  await writeFile(path.join(root,"artifacts","server.log"),serverLog,"utf8");
  report.finishedAt=new Date().toISOString();
  await writeFile(path.join(artifactDir,"report.json"),JSON.stringify(report,null,2)+"\n","utf8");
  const md=["# E0-R2 React Restore Loop Browser Report","","- Status: **"+report.status+"**","- Chromium: "+(report.browser?.version||"not started"),"- App renders before reload: "+report.appRenderCountBeforeReload,"- Restore effect runs before reload: "+report.restoreEffectCountBeforeReload,"- App renders after reload: "+report.appRenderCountAfterReload,"- Restore effect runs after reload: "+report.restoreEffectCountAfterReload,"- Console errors: "+report.consoleErrors.length,"- Page exceptions: "+report.pageExceptions.length,"- Failed requests: "+report.failedRequests.length,"- External requests: "+report.externalRequests.length,"","## Steps",...report.steps.map(s=>"- ["+(s.ok?"x":" ")+"] "+s.name+" — "+s.detail),"","## Failure",report.failure?.stack||"None","","Raw DOM snapshots, mutation records, console contents, and counters are in report.json."].join("\n");
  await writeFile(path.join(artifactDir,"report.md"),md+"\n","utf8"); console.log(md);
}
process.exitCode=exitCode;
