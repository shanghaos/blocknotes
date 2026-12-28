// 一次性验证脚本：registerSettingsPage 的 slot 字段（显式槽位声明优先于 Emoji 借槽）。
// 临时内核 + 临时数据目录，装 Lucide-icon 包副本和一个 slot 夹具插件：
//   icon: "🧪"（不与任何槽位默认 Emoji 相同）+ slot: "desktop"
// 断言两态：选包 → 夹具页签显示 monitor 字形（mask 渲染）；清空包 → 仍显示 🧪 Emoji 兜底。
// 用法：node scratch/verify-settings-slot-field.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
async function waitFor(fn, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(300); }
  return false;
}

let passed = 0, failed = 0;
function check(name, cond, extra = "") {
  if (cond) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", reject);
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时：${method}`)); } }, 20000);
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(`页面异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    return res.result?.value;
  }
}

const repo = path.resolve(import.meta.dirname, "..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-slot-fixture-"));
const pluginsDir = path.join(dataDir, "siyuan-plugins");
fs.mkdirSync(pluginsDir, { recursive: true });
// 图标包副本（符号 bundle 随插件目录被发现）
fs.cpSync(path.join(repo, ".dev-data", "siyuan-plugins", "Lucide-icon"), path.join(pluginsDir, "Lucide-icon"), { recursive: true });
// slot 夹具插件（原生方言）：icon 刻意不借任何槽位，slot 显式声明 desktop
const fixtureDir = path.join(pluginsDir, "slot-fixture");
fs.mkdirSync(fixtureDir, { recursive: true });
fs.writeFileSync(path.join(fixtureDir, "plugin.json"), JSON.stringify({
  name: "slot-fixture",
  displayName: { default: "槽位夹具" },
  version: "0.1.0",
  author: "bn",
  api: "blocknotes",
  main: "index.js",
  frontends: ["all"],
  backends: ["all"],
}));
fs.writeFileSync(path.join(fixtureDir, "index.js"), `import { definePlugin } from "blocknotes";
export default definePlugin({
  activate(ctx) {
    return ctx.ui.registerSettingsPage({
      id: "slot-fixture",
      label: "槽位夹具",
      icon: "🧪",
      slot: "desktop",
      mount(el) { el.textContent = "slot-fixture ok"; },
      unmount(el) { el.textContent = ""; },
    });
  },
});
`);

const kernelPort = await freePort();
const kernel = spawn(path.join(repo, "bin", "blocknotes.exe"), ["serve", "--port", String(kernelPort), "--data", dataDir], { stdio: "ignore" });

const edge = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));
const cdpPort = await freePort();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-slot-"));
const browser = spawn(edge, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });

try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${kernelPort}/health`)).ok, 30000);

  const probe = async (label) => {
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${kernelPort}/` });
    await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.getElementById("btn-settings"))`), 30000);
    await cdp.eval(`window.__bnApp.openSettings()`);
    await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".settings-overlay .settings-nav"))`), 8000);
    // 原生插件 import+activate 异步完成，等夹具页签登记进导航
    await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.settings-nav [data-tab-id="plugin-page:slot-fixture"]'))`), 15000);
    await sleep(400);
    const it = await cdp.eval(`(() => {
      const btn = document.querySelector('.settings-nav [data-tab-id="plugin-page:slot-fixture"]');
      if (!btn) return { missing: true };
      const ico = btn.querySelector(".ico");
      const span = ico && ico.querySelector("span.icon-svg-ui");
      let glyph = "";
      if (span) { const m = getComputedStyle(span).maskImage || ""; glyph = m.startsWith("url(") ? decodeURIComponent(m.slice(m.indexOf(",") + 1)) : ""; }
      return { missing: false, ui: Boolean(span), text: (ico && ico.textContent || "").trim(), glyph };
    })()`);
    return it;
  };

  // 场景一：选 Lucide-icon 包 → 显式 slot 生效，monitor 字形
  const put1 = await fetch(`http://127.0.0.1:${kernelPort}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ uiIconPack: "Lucide-icon" }) });
  check("写入 uiIconPack=Lucide-icon", put1.ok);

  let targets = null;
  await waitFor(async () => { targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json(); return Array.isArray(targets); }, 20000);
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });

  const withPack = await probe("选包");
  check("夹具设置页出现在导航", !withPack.missing, JSON.stringify(withPack));
  check("选包：夹具图标为 mask 渲染（显式 slot 生效，🧪 被顶掉）", withPack.ui === true, JSON.stringify({ ui: withPack.ui, text: withPack.text }));
  check("选包：字形为 Lucide Monitor（包命中或内核兜底）", (withPack.glyph || "").includes("Lucide-icon/Monitor.svg") || (withPack.glyph || "").includes("M12 17v4"), (withPack.glyph || "").slice(0, 120));

  // 场景二：清空图标包 → 回落插件自己的 🧪 Emoji
  const put2 = await fetch(`http://127.0.0.1:${kernelPort}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ uiIconPack: "" }) });
  check("清空 uiIconPack", put2.ok);
  const noPack = await probe("无包");
  check("无包：夹具图标回落 🧪 Emoji 文本", noPack.ui === false && noPack.text === "🧪", JSON.stringify(noPack));

  console.log(`\n${passed} passed, ${failed} failed`);
} finally {
  try { browser.kill(); } catch {}
  try { kernel.kill(); } catch {}
  await sleep(300);
  fs.rmSync(dataDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
