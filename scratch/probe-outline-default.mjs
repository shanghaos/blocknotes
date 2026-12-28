// 一次性只读探针：「大纲默认展示」行为验证。独立无头 Edge 全新配置（不碰用户本地存储），
// 只 GET + 前端 openDoc（纯前端状态），对内核零写入。
// 场景：多标题文档打开→自动展开；手动收起后换文档不「复活」（会话抑制）；刷新后抑制重置恢复默认。
// 用法：node scratch/probe-outline-default.mjs [url] [multiDocId] [emptyDocId]
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const url = process.argv[2] || "http://127.0.0.1:5183/";
const multiDoc = process.argv[3] || "20261215215743-97b87c4"; // Vibe Coding 指南，28 个标题
const emptyDoc = process.argv[4] || "20260101000000-welcome"; // 欢迎文档，无标题
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(interval);
  }
  return false;
}
class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.problems = [];
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        this.problems.push(String(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text).slice(0, 200));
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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error("CDP timeout: " + method)); } }, 20000);
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  }
}

const paneState = `(() => ({
  view: window.__bnApp?.view,
  docId: window.__bnApp?.currentDocId,
  outlineLen: (window.__bnApp?.editor?.file?.id === window.__bnApp?.currentDocId) ? (window.__bnApp?.editor?.outline?.() || []).length : -1,
  open: Boolean(document.getElementById("rightpane")),
  tab: document.getElementById("rightpane")?.dataset.tab || null,
  pressed: document.getElementById("btn-right-outline")?.getAttribute("aria-pressed") || null,
}))()`;

async function openDocAndWait(cdp, docId) {
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docId)})`);
  await waitFor(async () => await cdp.eval(`window.__bnApp.currentDocId === ${JSON.stringify(docId)} && window.__bnApp.editor?.file?.id === ${JSON.stringify(docId)}`), 15000);
  await sleep(1500); // 给自动展开 effect 留一拍
  return JSON.parse(JSON.stringify(await cdp.eval(paneState)));
}

const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) { console.error("no Edge found"); process.exit(1); }
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-"));
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank",
], { stdio: "ignore" });

let cdp = null;
const out = [];
const say = (...a) => { const line = a.join(" "); console.log(line); out.push(line); };
try {
  await waitFor(async () => { const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`); return Array.isArray(await res.json()); }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); localStorage.setItem('bn.rightPane', JSON.stringify({ open: false, tab: 'outline' })); } catch {}" });
  await cdp.send("Page.navigate", { url });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp)`), 30000);
  await sleep(2000);

  say("== 1. 多标题文档打开 → 默认展开 ==");
  const s1 = await openDocAndWait(cdp, multiDoc);
  say(JSON.stringify(s1));
  const pass1 = s1.open === true && s1.tab === "outline" && s1.pressed === "true" && s1.outlineLen > 1;
  say(`判定1（自动展开）: ${pass1 ? "PASS" : "FAIL"}`);

  say("== 2. 手动收起后换多标题文档 → 不复活（会话抑制）==");
  await cdp.eval(`document.getElementById("btn-right-outline").click()`);
  await sleep(600);
  const closed = await cdp.eval(paneState);
  const s2 = await openDocAndWait(cdp, emptyDoc); // 先去无标题文档（无标题→不该开）
  const s3 = await openDocAndWait(cdp, multiDoc); // 再回多标题文档（被抑制→也不该开）
  say(JSON.stringify({ closed, emptyDoc: s2, multiAgain: s3 }));
  const pass2 = closed.open === false && s2.open === false && s3.open === false && s3.outlineLen > 1;
  say(`判定2（收起后不复活）: ${pass2 ? "PASS" : "FAIL"}`);

  say("== 3. 刷新（新会话）→ 抑制重置，恢复默认展开 ==");
  await cdp.send("Page.reload");
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp)`), 30000);
  await sleep(2000);
  const s4 = await openDocAndWait(cdp, multiDoc);
  say(JSON.stringify(s4));
  const pass3 = s4.open === true && s4.tab === "outline" && s4.pressed === "true";
  say(`判定3（刷新恢复默认）: ${pass3 ? "PASS" : "FAIL"}`);

  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(__dirname, "probe-outline-default.png"), Buffer.from(shot.data, "base64"));
  say(`总判定: ${pass1 && pass2 && pass3 ? "ALL PASS" : "HAS FAIL"}`);
  say("== 页面异常 ==", cdp.problems.length ? "\n" + cdp.problems.join("\n") : "无");
} catch (e) {
  say("PROBE ERROR: " + (e?.message || e));
} finally {
  try { cdp?.ws.close(); } catch {}
  browser.kill();
  fs.writeFileSync(path.join(__dirname, "probe-outline-default-out.txt"), out.join("\n") + "\n");
  process.exit(0);
}
