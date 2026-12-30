// 只读：壁纸开着时给设置页签 / 设置浮层各截一张图（看观感用）。用法：node scratch/shot-settings-wallpaper.mjs <dark|light>
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THEME = process.argv[2] === "light" ? "light" : "dark";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(ROOT, "rust", "target", "release", "blocknotes.exe");
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));
const WP = "<!doctype html><body style=\"margin:0;height:100vh;background:radial-gradient(circle at 15% 25%,#ff8a5c 0 12%,transparent 12.5%),radial-gradient(circle at 78% 70%,#ffe08a 0 16%,transparent 16.5%),linear-gradient(135deg,#b5179e,#3a0ca3 45%,#4361ee 75%,#4cc9f0)\">";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.unref(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
async function waitFor(fn, ms = 20000, step = 200) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch { /* 重试 */ } await sleep(step); } return false; }
class Cdp {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((ok, no) => { this.ws.onopen = ok; this.ws.onerror = no; });
    this.ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); } };
    this.ws.onclose = () => { for (const p of this.pending.values()) p({ error: { message: "closed" } }); this.pending.clear(); };
  }
  send(method, params = {}) { return new Promise((ok) => { const id = ++this.id; this.pending.set(id, ok); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text); return r.result?.result?.value; }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wp-shot-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wp-shot-edge-"));
const appPort = await freePort(); const cdpPort = await freePort();
const server = spawn(BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });
try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok, 20000);
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()), 20000);
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl); await cdp.connect();
  await cdp.send("Page.enable"); await cdp.send("Runtime.enable");
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)"), 20000);
  await cdp.eval(`window.__bnApp.setTheme(${JSON.stringify(THEME)}); true`);
  const up = await fetch(`http://127.0.0.1:${appPort}/api/assets/upload?mime=text/html&name=wp.html`, { method: "POST", headers: { "content-type": "text/html" }, body: WP });
  const saved = await up.json();
  await fetch(`http://127.0.0.1:${appPort}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ background: { assetId: saved.id, name: "wp.html" } }) });
  await cdp.send("Page.reload", {});
  await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length) && Boolean(document.querySelector('.app-wallpaper-frame'))"), 20000);
  await sleep(1000);
  const shot = async (name) => { const r = await cdp.send("Page.captureScreenshot", { format: "png" }); const file = path.join(ROOT, "scratch", `_shot-${name}-${THEME}.png`); fs.writeFileSync(file, Buffer.from(r.result.data, "base64")); console.log(file); };
  await cdp.eval("window.__bnApp.openSettings('appearance'); true");
  await waitFor(async () => await cdp.eval("Boolean(document.querySelector('.doc-area.is-settings-view .settings-surface .settings-card'))"), 10000);
  await sleep(900);
  await shot("settings-tab");
  await cdp.eval("window.__bnApp.openSettingsDialog('appearance'); true");
  await waitFor(async () => await cdp.eval("Boolean(document.querySelector('#settings-overlay .settings-dialog .settings-surface'))"), 10000);
  await sleep(900);
  await shot("settings-dialog");
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(profile, { recursive: true, force: true });
}
