// 一次性几何探针：市场卡片网格的对齐观感——
// 1) 同一网格行的卡片等高（grid stretch）；
// 2) 动作钮沉到卡底、同一行所有按钮落在同一条基线上（align-content: space-between）；
// 3) 长简介四行收束（-webkit-line-clamp），scrollHeight > clientHeight 且全文挂 title。
// 用法：node scratch/market-card-geometry.mjs （自起内核 + 无头 Edge，--data 指向临时目录，退出即清）
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = path.join(__dirname, "..", "bin", "blocknotes.exe");
const PLUGIN_ROOT = path.join(__dirname, "..");
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
async function waitFor(fn, timeoutMs = 20000, interval = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}
class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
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
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时：${method}`)); }
      }, 20000);
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  }
}

let passed = 0;
let failed = 0;
const check = (name, cond, extra = "") => {
  if (cond) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
};

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-card-geo-"));
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((c) => fs.existsSync(c));
if (!edge) { console.error("未找到 Edge"); process.exit(1); }
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore", env: { ...process.env, BLOCKNOTES_ROOT: PLUGIN_ROOT } });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-card-"));
const browser = spawn(edge, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1600,950", "about:blank"], { stdio: "ignore" });

try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok);
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()));
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.getElementById("btn-settings"))`));
  await sleep(500);

  // 进设置 → 插件管理 → 市场页签；默认插件在列（重装钮），todo 的长简介在列
  await cdp.eval(`document.getElementById("btn-settings").click()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`));
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('.settings-content .cfg-tabs [role="tab"]').length === 3`));
  await cdp.eval(`document.querySelector('[data-view-tab="market"]')?.click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('.cfg-plugins .cfg-space-list [data-entry]').length > 0`), 15000);
  await sleep(400);

  // 量几何：每张卡的 top/bottom 与动作钮的 bottom；简介的收束态与 title
  const geo = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('.cfg-plugins .cfg-space-list [data-entry]')].map((el) => {
      const box = el.getBoundingClientRect();
      const btn = el.querySelector('.cfg-space-actions .bn-btn')?.getBoundingClientRect();
      const desc = el.querySelector('.cfg-desc');
      const descBox = desc?.getBoundingClientRect();
      const style = desc ? getComputedStyle(desc) : null;
      return {
        name: el.getAttribute("data-entry"),
        top: Math.round(box.top), bottom: Math.round(box.bottom), height: Math.round(box.height),
        btnBottom: btn ? Math.round(btn.bottom) : null,
        btnToCardBottom: btn ? Math.round(box.bottom - btn.bottom) : null,
        descLines: style ? Math.round(descBox.height / parseFloat(style.lineHeight || "18")) : null,
        descClamped: desc ? desc.scrollHeight > desc.clientHeight + 1 : null,
        descTitle: desc?.getAttribute("title") || "",
      };
    });
    // 按纵向 top 分行（同行卡片 top 相同）
    const byRow = new Map();
    for (const row of rows) {
      const key = row.top;
      const near = [...byRow.keys()].find((k) => Math.abs(k - key) <= 2);
      (byRow.get(near ?? key) ?? byRow.set(near ?? key, []).get(near ?? key)).push(row);
    }
    return {
      count: rows.length,
      rows,
      rowGroups: [...byRow.values()].map((group) => ({
        names: group.map((r) => r.name),
        heights: group.map((r) => r.height),
        btnBottoms: group.map((r) => r.btnBottom),
        btnSpread: Math.max(...group.map((r) => r.btnBottom)) - Math.min(...group.map((r) => r.btnBottom)),
        heightSpread: Math.max(...group.map((r) => r.height)) - Math.min(...group.map((r) => r.height)),
      })),
    };
  })()`);
  check("市场卡片网格在列", geo.count > 0, JSON.stringify(geo.count));
  check("同行卡片等高（每行高差 ≤1px）", geo.rowGroups.every((g) => g.heightSpread <= 1), JSON.stringify(geo.rowGroups.map((g) => [g.names.join("/"), g.heightSpread])));
  check("同行按钮同基线（钮底差 ≤1px）", geo.rowGroups.every((g) => g.btnSpread <= 1), JSON.stringify(geo.rowGroups.map((g) => [g.names.join("/"), g.btnSpread])));
  check("按钮沉到卡底（钮底距卡底 = 内边距 12px）", geo.rows.every((r) => r.btnToCardBottom >= 11 && r.btnToCardBottom <= 14), JSON.stringify(geo.rows.map((r) => [r.name, r.btnToCardBottom])));
  const todo = geo.rows.find((r) => r.name === "todo");
  check("长简介（todo）四行收束且全文挂 title", todo && todo.descClamped === true && todo.descLines === 4 && todo.descTitle.length > 100, JSON.stringify(todo && [todo.descLines, todo.descClamped, todo.descTitle.slice(0, 40)]));
  const short = geo.rows.find((r) => r.name !== "todo" && r.descLines <= 4);
  check("短简介卡不收束、不受影响", short && short.descClamped === false, JSON.stringify(short && [short.name, short.descLines]));
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}
console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
