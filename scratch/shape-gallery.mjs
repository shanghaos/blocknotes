// 一次性验证脚本：起内核 + 无头 Edge，把 31 种 geo 形状铺到白板画布截图，
// 并截下新形状面板的三分区菜单。产物 scratch/shape-gallery.png / shape-menu.png。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const RUST_BIN = path.join(ROOT, "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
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
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}
async function waitFor(fn, timeoutMs = 20000, interval = 250) {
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
    this.events = [];
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) this.events.push(msg);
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
    if (res.exceptionDetails) throw new Error(`页面异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    return res.result?.value;
  }
}

const appPort = await freePort();
const cdpPort = await freePort();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-gallery-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-gallery-"));
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1600,1000", "about:blank",
], { stdio: "ignore" });

const GEOS = [
  "rectangle", "round-rectangle", "ellipse", "triangle", "diamond", "star",
  "terminator", "parallelogram", "document", "predefined-process", "cylinder", "manual-input",
  "hexagon", "off-page-connector", "delay", "display",
  "server", "user", "laptop", "monitor", "phone", "router", "exchange", "firewall",
  "globe", "storage", "dataflow", "document-file", "lock", "gear",
];

let cdp = null;
try {
  let targets = null;
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    targets = await res.json();
    return Array.isArray(targets);
  }, 20000);
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp?.boot?.docs)`), 30000);

  await sleep(2500); // 启动建库短暂持锁（WORKSPACE_BUSY），稍等再点
  let mounted = false;
  for (let attempt = 0; attempt < 3 && !mounted; attempt += 1) {
    await cdp.eval(`document.getElementById("sb-new-whiteboard")?.click()`);
    mounted = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".native-whiteboard-canvas")) && Boolean(window.__bnApp.whiteboardHost?.editor())`), 8000);
    if (!mounted) await sleep(3000);
  }
  if (!mounted) {
    const diag = await cdp.eval(`({ docTitle: document.getElementById("doc-title")?.value, kind: window.__bnApp.currentDoc?.kind, hasButton: Boolean(document.getElementById("sb-new-whiteboard")), alert: document.querySelector(".wb-alert")?.textContent ?? null })`);
    throw new Error(`白板未挂载 ${JSON.stringify(diag)}`);
  }

  const made = await cdp.eval(`(() => {
    const editor = window.__bnApp.whiteboardHost.editor();
    const geos = ${JSON.stringify(GEOS)};
    const pageId = editor.getCurrentPageId();
    const rich = (text) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
    editor.createShapes(geos.map((geo, i) => ({
      id: "shape:gallery-" + i,
      type: "geo",
      x: 60 + (i % 6) * 210,
      y: 40 + Math.floor(i / 6) * 150,
      parentId: pageId,
      index: "a" + String(i + 1).padStart(8, "0"),
      props: {
        w: 170, h: 110, geo, color: "black", fill: "solid",
        strokeEnabled: true, strokeColor: "black", strokeOpacity: 1,
        fillEnabled: true, fillColor: "light-violet", fillOpacity: 0.28,
        size: "s", textAlign: "middle", richText: rich(geo),
      },
    })));
    return geos.length;
  })()`);
  console.log("inserted", made);
  await cdp.eval(`window.__bnApp.whiteboardHost.editor().fitCurrentPage()`);
  await sleep(600);
  const shot1 = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(__dirname, "shape-gallery.png"), Buffer.from(shot1.data, "base64"));

  // 形状面板三分区
  await cdp.eval(`document.querySelector('[data-whiteboard-toolbox] button[aria-label="形状"]').click()`);
  await sleep(300);
  const shot2 = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(__dirname, "shape-menu.png"), Buffer.from(shot2.data, "base64"));
  console.log("done");
} catch (err) {
  console.error("GALLERY FAIL", err.message);
  process.exitCode = 1;
} finally {
  browser?.kill();
  server?.kill();
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 临时目录 */ }
}
