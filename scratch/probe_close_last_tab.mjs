// 一次性探针：关掉最后一个文档页签后顺延到设置/插件页签
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = path.join(__dirname, "..", "bin", "blocknotes.exe");
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const P = "homepagehome";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const srv = net.createServer();
  srv.unref();
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
async function waitFor(fn, timeoutMs = 20000, interval = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-close-tab-"));
const appPort = await freePort();
const cdpPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-probe-"));
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ok ${name}`);
  else { failed += 1; console.log(`  FAIL ${name} ${extra || ""}`); }
}

try {
  let tab = null;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json().then(Array.isArray));
  tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
  let id = 0;
  const pending = new Map();
  const evalJs = (expression) => new Promise((resolve, reject) => {
    const myId = ++id;
    pending.set(myId, { resolve, reject });
    ws.send(JSON.stringify({ id: myId, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    }
  });
  const $ = async (expression) => {
    const res = await evalJs(expression);
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  };
  try { await $("1"); } catch { /* 页面未就绪也无妨 */ }
  try { await $("location.href = 'http://127.0.0.1:" + appPort + "/'; 1"); } catch { /* 导航打断求值属正常 */ }
  await waitFor(async () => (await $("Boolean(window.__bnApp && window.__bnApp.boot && window.__bnApp.pluginTabs)")), 30000);
  await sleep(1500);
  const D = await $("window.__bnApp.currentDocId || window.__bnApp.tabs[0]?.docId");
  console.log("doc", D);
  const state = () => $("JSON.stringify({ view: window.__bnApp.view, key: window.__bnApp.pluginTabKey, doc: window.__bnApp.currentDocId, tabs: window.__bnApp.tabs.length, settings: window.__bnApp.settingsTabOpen, pluginHidden: document.querySelector('.plugin-tab-view')?.classList.contains('hidden'), activeTab: document.querySelector('#tabs .tab.active')?.className || null })");
  const settle = async () => { await sleep(600); return JSON.parse(await state()); };

  console.log("[A] 只有插件页签");
  await $("window.__bnApp.openPluginTab('homepagehome', '首页', '', 'homepage')");
  await $(`window.__bnApp.openDoc(${JSON.stringify(D)})`);
  console.log(" before", await state());
  await $(`window.__bnApp.closeTab(${JSON.stringify(D)}, { navigate: true })`);
  let s = await settle();
  console.log(" after ", JSON.stringify(s));
  check("落到插件页签视图", s.view === "plugin" && s.key === P && s.doc === null && s.tabs === 0);
  check("插件主区可见、页签高亮", s.pluginHidden === false && /tab--plugin/.test(s.activeTab || ""));
  // 之后能正常回到文档
  await $(`window.__bnApp.openDoc(${JSON.stringify(D)})`);
  s = await settle();
  check("之后仍可打开文档", s.view === "doc" && s.doc === D);

  console.log("[B] 没有设置页签时关最后一个文档页签 → 插件");
  await $("window.__bnApp.openSettingsTab()");
  await $(`window.__bnApp.openDoc(${JSON.stringify(D)})`);
  await $("window.__bnApp.closeSettingsTab()");
  s = await settle();
  check("关设置页签、有文档页签 → 留在文档", s.view === "doc" && s.doc === D && !s.settings);
  await $(`window.__bnApp.closeTab(${JSON.stringify(D)}, { navigate: true })`);
  s = await settle();
  check("落到插件页签", s.view === "plugin" && s.key === P);

  console.log("[C] 设置页签开着：关最后一个文档页签 → 设置（右侧相邻）");
  await $(`window.__bnApp.openDoc(${JSON.stringify(D)})`);
  await $("window.__bnApp.openSettingsTab()");
  await $(`window.__bnApp.closeTab(${JSON.stringify(D)}, { navigate: true })`);
  s = await settle();
  check("落到设置页签视图", s.view === "settings" && s.settings === true && s.tabs === 0);
  await $("window.__bnApp.closeSettingsTab()");
  s = await settle();
  check("关设置页签、无文档 → 顺延到插件页签", s.view === "plugin" && s.key === P);

  console.log("[D] 没有其他页签");
  await $(`window.__bnApp.openDoc(${JSON.stringify(D)})`);
  await $("window.__bnApp.closePluginTab()");
  await $(`window.__bnApp.closeTab(${JSON.stringify(D)}, { navigate: true })`);
  s = await settle();
  check("落空工作区（文档视图）", s.view === "doc" && s.doc === null && s.tabs === 0);
} catch (e) {
  failed += 1;
  console.error("探针异常", e);
} finally {
  browser.kill();
  server.kill();
}
console.log(failed ? `失败 ${failed} 项` : "全部通过");
process.exit(failed ? 1 : 0);
