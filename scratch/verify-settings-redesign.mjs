// 临时视觉校验：启动内核 + 无头 Edge，点击设置入口，确认默认页签与卡片布局并截图。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, "$1"), "..");
const bin = path.join(root, "bin", "blocknotes.exe");
const edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.unref();
  s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
async function waitFor(fn, timeout = 20000, interval = 150) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(interval); }
  return false;
}
class Cdp {
  constructor(url) { this.ws = new WebSocket(url); this.id = 0; this.pending = new Map(); this.events = [];
    this.ready = new Promise((res) => this.ws.addEventListener("open", res));
    this.ws.addEventListener("message", (ev) => { const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id); m.error ? reject(new Error(m.error.message)) : resolve(m.result); }
      else if (m.method) this.events.push(m);
    });
  }
  send(method, params = {}) { const id = ++this.id; return new Promise((resolve, reject) => {
    this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params }));
  }); }
  async eval(expr) {
    const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-redesign-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-redesign-edge-"));
const port = await freePort();
const cdpPort = await freePort();
const server = spawn(bin, ["serve", "--port", String(port), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(edge, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });
let cdp;
try {
  let targets;
  await waitFor(async () => { targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json(); return Array.isArray(targets); }, 20000);
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable"); await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.getElementById("btn-settings"))`), 20000);
  await cdp.eval(`document.getElementById("btn-settings").click()`);
  const tabOpen = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".tab--settings.active") && document.querySelector(".settings-appearance"))`), 8000);
  console.log("default-tab:", tabOpen, "overlay:", await cdp.eval(`Boolean(document.getElementById("settings-overlay"))`));
  console.log("metrics:", JSON.stringify(await cdp.eval(`(() => {
    const s = document.querySelector(".settings-surface");
    const nav = document.querySelector(".settings-nav");
    const cards = [...document.querySelectorAll(".settings-card")].map((c) => {
      const r = c.getBoundingClientRect(); return { title: c.querySelector(".settings-card-title")?.textContent, w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) };
    });
    return { surface: s ? [Math.round(s.getBoundingClientRect().width), Math.round(s.getBoundingClientRect().height)] : null,
      navW: nav ? Math.round(nav.getBoundingClientRect().width) : null,
      tiles: document.querySelectorAll(".theme-tile").length,
      cards, title: document.querySelector(".settings-head-title")?.textContent,
      bg: getComputedStyle(s).backgroundColor, cardBg: getComputedStyle(document.querySelector(".settings-card")).backgroundColor };
  })()`)));
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  const out = path.join(os.tmpdir(), "bn-settings-redesign.png");
  fs.writeFileSync(out, Buffer.from(shot.data, "base64"));
  console.log("screenshot:", out);
  // 显式浮层入口
  console.log("btn-count:", await cdp.eval(`document.querySelectorAll(".settings-head-btn").length`),
    "dialog-method:", await cdp.eval(`typeof window.__bnApp.openSettingsDialog`));
  await cdp.eval(`window.__bnApp.openSettingsDialog(window.__bnApp.settingsTab)`);
  console.log("dialog-open:", await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("settings-overlay"))`), 5000));
  await cdp.eval(`document.querySelector(".settings-close")?.click()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("settings-overlay")`), 5000);
  console.log("back-to-tab:", await cdp.eval(`Boolean(document.querySelector(".tab--settings.active"))`));
  const errs = cdp.events.filter((e) => e.method === "Runtime.exceptionThrown" || (e.method === "Runtime.consoleAPICalled" && e.params.type === "error")).map((e) => e.params.exceptionDetails?.exception?.description || e.params.args?.map((a) => a.value ?? a.description).join(" "));
  console.log("errors:", JSON.stringify(errs).slice(0, 600));
} finally {
  try { cdp?.ws.close(); } catch {}
  browser.kill(); server.kill();
  await sleep(300);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(profile, { recursive: true, force: true });
}
