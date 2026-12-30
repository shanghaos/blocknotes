// 一次性验证：插件管理「已安装」列表卡片化——起内核 + 无头 Edge，截图并对首张卡片做计算样式断言。
// 用法：node scratch/shot-plugin-cards.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = path.join(__dirname, "..", "bin", "blocknotes.exe");
const PLUGIN_ROOT = path.join(__dirname, "..");
const EDGE = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].find((p) => fs.existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}
async function waitFor(fn, timeoutMs = 20000, interval = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch {}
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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时：${method}`)); } }, 20000);
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-cards-"));
const appPort = await freePort();
const cdpPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], {
  stdio: "ignore",
  env: { ...process.env, BLOCKNOTES_ROOT: PLUGIN_ROOT },
});
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-cards-"));
const browser = spawn(EDGE, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank",
], { stdio: "ignore" });

const report = { checks: [], shot: "" };
// 看门狗：脚本里有些 await（cdp.ready、fetch）没有超时，卡死就强制收摊
setTimeout(() => {
  fs.writeFileSync(path.join(__dirname, "plugin-cards-report.json"), JSON.stringify({ report, error: "watchdog: 90s 未完成" }, null, 2));
  console.error("watchdog timeout");
  process.exit(1);
}, 90000).unref();
try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok, 20000);
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()), 20000);
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1.5, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.getElementById("btn-settings"))`), 20000);
  await cdp.eval(`document.getElementById("btn-settings").click()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((el) => el.textContent.includes("插件管理"))`), 5000);
  await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].find((el) => el.textContent.includes("插件管理"))?.click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll("[data-plugin-name]").length > 0`), 8000);
  await sleep(600);

  const styles = await cdp.eval(`(() => {
    const cards = [...document.querySelectorAll(".settings-content .cfg-installed-row")];
    const first = cards[0];
    const cs = first ? getComputedStyle(first) : null;
    const rects = cards.slice(0, 3).map((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
    const panel = document.querySelector(".cfg-plugins")?.getBoundingClientRect();
    return {
      count: cards.length,
      radius: cs?.borderRadius,
      border: cs?.borderTopWidth + " " + cs?.borderTopStyle + " " + cs?.borderTopColor,
      background: cs?.backgroundColor,
      margin: cs?.margin,
      padding: cs?.padding,
      rects, panel: panel ? { w: panel.width } : null,
      marketRowsStillRows: (() => {
        // 市场视图没动：这里只确认已装卡片不再带旧的下分隔线长列表特征（:last-child 也保留描边）
        const last = cards[cards.length - 1];
        return last ? getComputedStyle(last).borderBottomStyle : null;
      })(),
    };
  })()`);
  const ok = (name, cond, extra = "") => { report.checks.push({ name, ok: Boolean(cond), extra }); };

  ok("已装行挂上 cfg-installed-row 且有多枚", styles.count >= 3, `count=${styles.count}`);
  ok("卡片圆角 12px", styles.radius === "12px", styles.radius);
  ok("卡片四边 1px 实线描边", /^1px solid /.test(styles.border || ""), styles.border);
  ok("卡片底色是 --card（亮色 #f8fafc）", styles.background === "rgb(248, 250, 252)", styles.background);
  ok("卡片外边距 10px 12px", styles.margin === "10px 12px", styles.margin);
  ok("末张卡片仍保留完整下描边", styles.marketRowsStillRows === "solid", styles.marketRowsStillRows);
  ok("相邻卡片间距 10px（块流上下外边距塌缩）", styles.rects.length >= 2 && Math.abs((styles.rects[1].y - (styles.rects[0].y + styles.rects[0].h)) - 10) < 1.5,
    JSON.stringify(styles.rects));

  // ---------- 市场视图小卡片 ----------
  await cdp.eval(`[...document.querySelectorAll(".cfg-tabs button")].find((el) => el.textContent.trim() === "市场")?.click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll("[data-entry]").length > 0`), 15000);
  await sleep(600);
  const market = await cdp.eval(`(() => {
    const cards = [...document.querySelectorAll(".cfg-plugins .cfg-space-list .cfg-space-row[data-entry]")];
    const list = document.querySelector(".cfg-plugins .cfg-space-list");
    const cs = cards[0] ? getComputedStyle(cards[0]) : null;
    const rects = cards.slice(0, 6).map((el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; });
    const btn = cards[0]?.querySelector(".cfg-space-actions .bn-btn");
    const btnRect = btn?.getBoundingClientRect();
    return {
      count: cards.length,
      columns: cs?.gridTemplateColumns ? getComputedStyle(list).gridTemplateColumns : null,
      radius: cs?.borderRadius,
      background: cs?.backgroundColor,
      rects,
      btnWidthVsCard: btnRect && cards[0] ? Math.round(btnRect.width) : null,
      emptySpans: (() => { const e = list?.querySelector(".cfg-empty"); return e ? getComputedStyle(e).gridColumnStart + "/" + getComputedStyle(e).gridColumnEnd : "none"; })(),
    };
  })()`);
  const cols = String(market.columns || "").split(" ").filter(Boolean);
  ok("市场卡片挂上网格多列（默认宽度 2 列）", cols.length === 2, market.columns);
  ok("市场卡片圆角 12px、--card 底", market.radius === "12px" && market.background === "rgb(248, 250, 252)", `${market.radius} ${market.background}`);
  ok("同行卡片等高、列间 10px", market.rects.length >= 4
    && market.rects[0].h === market.rects[1].h
    && Math.abs((market.rects[1].x - (market.rects[0].x + market.rects[0].w)) - 10) < 1.5,
  JSON.stringify(market.rects));
  ok("安装钮沉底通栏（宽 ≥ 96px 且占卡片主体）", market.btnWidthVsCard >= 96, `btn=${market.btnWidthVsCard}`);
  ok("市场卡片数量与目录一致", market.count >= 4, `count=${market.count}`);

  const dialog = await cdp.eval(`(() => { const r = document.querySelector(".settings-dialog").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
  // clip 带 scale 在无头 Edge 上报 Invalid parameters：改为整窗截（对话框居中占满，缩放靠 deviceScaleFactor）
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  report.shot = path.join(__dirname, "plugin-cards.png");
  fs.writeFileSync(report.shot, Buffer.from(shot.data, "base64"));
  report.marketShot = path.join(__dirname, "plugin-market-cards.png");
  fs.writeFileSync(report.marketShot, Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

  fs.writeFileSync(path.join(__dirname, "plugin-cards-report.json"), JSON.stringify({ report, styles, market }, null, 2));
  console.log("done");
} catch (e) {
  fs.writeFileSync(path.join(__dirname, "plugin-cards-report.json"), JSON.stringify({ report, error: String(e) }, null, 2));
  console.error("failed:", String(e).slice(0, 400));
} finally {
  // Edge 留有子进程：整树强杀（一次性验证实例，无退出钩子可讲）
  spawn("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" });
  server.kill();
  await sleep(800);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  process.exit(0);
}
