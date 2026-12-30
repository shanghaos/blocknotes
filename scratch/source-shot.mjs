// 一次性截图脚本：无头 Edge 拍左栏「所在目录」面板（亮/暗两态），供人工核对视觉。
// 用法：BLOCKNOTES_RUST_BIN=<新内核> node scratch/source-shot.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || "rust/target/release/blocknotes.exe";
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
async function waitFor(fn, ms = 20000, step = 250) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(step); } return false; }

class Cdp {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.mid = 0; this.pending = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = (event) => { const msg = JSON.parse(event.data); if (msg.id && this.pending.has(msg.id)) { this.pending.get(msg.id)(msg); this.pending.delete(msg.id); } };
  }
  send(method, params = {}) { return new Promise((resolve) => { const id = ++this.mid; this.pending.set(id, resolve); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || "eval failed");
    return res.result?.result?.value;
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bn-source-shot-"));
const dataDir = path.join(root, "data");
const sources = path.join(root, "notes");
fs.mkdirSync(path.join(sources, "attachments"), { recursive: true });
fs.writeFileSync(path.join(sources, "周一例会.md"), "# 周一例会\n\n- 同步进度\n- 风险\n");
fs.writeFileSync(path.join(sources, "周报草稿.md"), "# 周报草稿\n\n本周……\n");
fs.writeFileSync(path.join(sources, "读书笔记-刻意练习.md"), "# 刻意练习\n\n笔记正文\n");
fs.writeFileSync(path.join(sources, "会议照片.png"), Buffer.alloc(2048));
fs.writeFileSync(path.join(sources, "需求说明.docx"), Buffer.alloc(4096));
const appPort = await freePort();
const cdpPort = await freePort();
const api = async (method, url, body) => {
  const res = await fetch(`http://127.0.0.1:${appPort}${url}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
let browser = null; let cdp = null;
try {
  await waitFor(async () => (await api("GET", "/api/health")).status === 200, 30000);
  await sleep(600);
  const nb = (await api("GET", "/api/notebooks")).data.notebooks[0];
  // 两篇已导入：当前文档 + 一篇「已导入」；再改一篇的源文件制造「已修改」
  const a = (await api("POST", "/api/docs-import", { notebookId: nb.id, markdown: "# 周一例会\n\n- 同步进度\n- 风险\n", sourcePath: path.join(sources, "周一例会.md") })).data;
  await api("POST", "/api/docs-import", { notebookId: nb.id, markdown: "# 周报草稿\n\n本周……\n", sourcePath: path.join(sources, "周报草稿.md") });
  await api("POST", "/api/docs-import", { notebookId: nb.id, markdown: "# 刻意练习\n\n笔记正文\n", sourcePath: path.join(sources, "读书笔记-刻意练习.md") });
  fs.appendFileSync(path.join(sources, "读书笔记-刻意练习.md"), "\n后来补了一段\n");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-source-shot-"));
  browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1400,900", "about:blank"], { stdio: "ignore" });
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()), 20000);
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  for (const theme of ["light", "dark"]) {
    // 偏好存在应用源下：先落到应用页再写 localStorage（about:blank 上写不进），然后重新导航
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
    await waitFor(() => cdp.eval(`Boolean(window.__bnApp)`), 30000);
    await cdp.eval(`(() => {
      localStorage.setItem('bn.lang', 'zh-CN'); localStorage.setItem('bn.theme', '${theme}'); localStorage.removeItem('bn.leftPane');
      return true;
    })()`);
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
    await waitFor(() => cdp.eval(`Boolean(window.__bnApp && document.getElementById('btn-left-pane-source-dir'))`), 30000);
    await cdp.eval(`(() => { sessionStorage.setItem('bn.source-open', ${JSON.stringify(a.id)}); window.__bnApp.openDoc(${JSON.stringify(a.id)}); return true; })()`);
    const ok = await waitFor(() => cdp.eval(`document.querySelector('#leftpane .sd-pane')?.dataset.sourceStatus === 'ready'`), 20000);
    await sleep(1500);
    const out = path.join(repo, "scratch", `source-pane-${theme}.png`);
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(out, Buffer.from(shot.result.data, "base64"));
    // 计算样式探针：左栏面板与笔记列/笔记本栏的底色（改样式前后各抓一次做 diff）
    const styles = await cdp.eval(`(() => {
      const pick = (sel) => { const el = document.querySelector(sel); if (!el) return null; const cs = getComputedStyle(el); return cs.backgroundColor + (cs.backgroundImage !== 'none' ? ' / ' + cs.backgroundImage : ''); };
      const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return { dlPane: pick('.dl-pane'), nbPane: pick('.nb-pane'), lpPane: pick('#leftpane'), dlHead: pick('.dl-head'), lpHead: pick('.lp-head'), lpBody: pick('.lp-body'), sdPane: pick('#leftpane .sd-pane'), tokenCard: token('--card'), tokenPanel: token('--panel') };
    })()`);
    const styleLog = path.join(repo, "scratch", `source-style-${process.env.SD_STYLE_TAG || "now"}.json`);
    fs.appendFileSync(styleLog, JSON.stringify({ theme, ...styles }) + "\n");
    console.log(theme, ok ? "ok" : "TIMEOUT", JSON.stringify(styles), "->", out);
  }
} finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(800);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
