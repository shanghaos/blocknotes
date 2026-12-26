// 子文档拼接展示 UI 专项冒烟：标题栏按钮、底部只读视图、切换隐藏与移动端布局。
// 用法：node smoke/smoke_merge_ui.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];
let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
}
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
async function waitFor(fn, timeoutMs = 20000, interval = 200) {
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
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
      } else if (message.method) this.events.push(message);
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
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 20000);
    });
  }
  async eval(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result?.value;
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-subdocs-ui-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-subdocs-edge-"));
const shotDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-subdocs-shots-"));
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) {
  console.log("未找到 Edge，跳过 UI 冒烟");
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(profile, { recursive: true, force: true });
  process.exit(0);
}
const server = spawn(RUST_BIN, ["--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank",
], { stdio: "ignore" });
let cdp = null;

try {
  check("临时服务启动", await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${appPort}/api/health`);
    return res.ok;
  }));
  const notebook = await (await fetch(`http://127.0.0.1:${appPort}/api/notebooks`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "拼接展示 UI", icon: "🧩" }),
  })).json();
  const root = await (await fetch(`http://127.0.0.1:${appPort}/api/docs`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ notebookId: notebook.id, title: "根笔记", blocks: [
      { type: "heading", subtype: "h2", content: "根正文标题" },
      { type: "paragraph", content: "根正文" },
    ] }),
  })).json();
  const child = await (await fetch(`http://127.0.0.1:${appPort}/api/docs`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ notebookId: notebook.id, parentId: root.id, title: "子笔记", blocks: [
      { type: "paragraph", content: "子正文" },
    ] }),
  })).json();
  const grandchild = await (await fetch(`http://127.0.0.1:${appPort}/api/docs`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ notebookId: notebook.id, parentId: child.id, title: "孙笔记", blocks: [
      { type: "paragraph", content: "孙正文" },
    ] }),
  })).json();

  let targets = null;
  check("Edge 调试端口就绪", await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    targets = await res.json();
    return Array.isArray(targets);
  }));
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/#/d/${root.id}` });
  check("页面加载并打开根笔记", await waitFor(() => cdp.eval(`window.__bnApp?.currentDocId === ${JSON.stringify(root.id)} && document.querySelectorAll('#editor-container .bn-block').length >= 2`)));
  check("面包屑栏显示拼接子文档按钮", await waitFor(() => cdp.eval(`Boolean(document.querySelector('#crumbs #btn-subdocs-preview'))`)));
  const initial = await cdp.eval(`({
    pressed: document.querySelector('#btn-subdocs-preview').getAttribute('aria-pressed'),
    preview: Boolean(document.querySelector('.subdocs-preview')),
    parentBlocks: window.__bnApp.currentDoc.blocks.length,
  })`);
  check("默认关闭且父文档块数不变", initial.pressed === "false" && !initial.preview && initial.parentBlocks === 2, JSON.stringify(initial));

  await cdp.eval(`document.querySelector('#btn-subdocs-preview').click()`);
  check("开启后在底部展示子文档", await waitFor(() => cdp.eval(`document.querySelectorAll('.subdocs-preview-body .bn-block').length >= 4`)));
  const shown = await cdp.eval(`(() => {
    const preview = document.querySelector('.subdocs-preview');
    const parent = document.querySelector('#editor-container');
    return {
      pressed: document.querySelector('#btn-subdocs-preview').getAttribute('aria-pressed'),
      previewText: preview.textContent,
      editableCount: preview.querySelectorAll('[contenteditable="true"]').length,
      parentBlocks: parent.querySelectorAll('.bn-block').length,
      modelBlocks: window.__bnApp.currentDoc.blocks.length,
      previewTop: preview.getBoundingClientRect().top,
      parentBottom: parent.getBoundingClientRect().bottom,
    };
  })()`);
  check("拼接视图只读且位于父文档底部", shown.pressed === "true" && shown.editableCount === 0
    && shown.previewText.includes("子笔记") && shown.previewText.includes("子正文") && shown.previewText.includes("孙正文")
    && shown.parentBlocks === 2 && shown.modelBlocks === 2 && shown.previewTop >= shown.parentBottom - 1, JSON.stringify(shown));
  const sourceAfter = await (await fetch(`http://127.0.0.1:${appPort}/api/docs/${child.id}`)).json();
  const rootAfter = await (await fetch(`http://127.0.0.1:${appPort}/api/docs/${root.id}`)).json();
  check("开启预览不修改父文档与子文档", rootAfter.version === root.version && rootAfter.blocks.length === root.blocks.length
    && sourceAfter.version === child.version && sourceAfter.blocks[0].content === "子正文");
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(shotDir, "subdocs-preview.png"), Buffer.from(shot.data, "base64"));

  await cdp.eval(`document.querySelector('#btn-subdocs-preview').click()`);
  check("再次点击隐藏拼接视图", await waitFor(() => cdp.eval(`!document.querySelector('.subdocs-preview') && document.querySelector('#btn-subdocs-preview').getAttribute('aria-pressed') === 'false'`)));

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  // 手机壳：面包屑行不再渲染，拼接开关收进「更多」底部面板（见 smoke_mobile_ui.mjs）
  await waitFor(() => cdp.eval(`document.documentElement.dataset.shell === "mobile" && Boolean(document.getElementById("btn-more"))`));
  await cdp.eval(`document.getElementById("btn-more").click()`);
  await waitFor(() => cdp.eval(`Boolean(document.querySelector(".m-sheet-overlay #btn-subdocs-preview"))`));
  await cdp.eval(`document.querySelector(".m-sheet-overlay #btn-subdocs-preview").click()`);
  check("移动端可开启拼接视图", await waitFor(() => cdp.eval(`document.querySelectorAll('.subdocs-preview-body .bn-block').length >= 4`)));
  await cdp.eval(`document.querySelector(".m-sheet-cancel").click()`);
  await waitFor(() => cdp.eval(`!document.querySelector(".m-sheet-overlay")`));
  const mobile = await cdp.eval(`(() => {
    const button = document.querySelector('#btn-more').getBoundingClientRect();
    const preview = document.querySelector('.subdocs-preview').getBoundingClientRect();
    return { buttonLeft: button.left, buttonRight: button.right, previewLeft: preview.left, previewRight: preview.right, width: innerWidth };
  })()`);
  check("移动端按钮与拼接视图不溢出", mobile.buttonLeft >= 0 && mobile.buttonRight <= mobile.width
    && mobile.previewLeft >= 0 && mobile.previewRight <= mobile.width, JSON.stringify(mobile));
  const mobileShot = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(shotDir, "subdocs-mobile.png"), Buffer.from(mobileShot.data, "base64"));
  const errors = cdp.events.filter((event) => event.method === "Runtime.exceptionThrown"
    || (event.method === "Runtime.consoleAPICalled" && event.params.type === "error"));
  check("UI 运行零异常", errors.length === 0, JSON.stringify(errors).slice(0, 300));
  console.log(`截图目录：${shotDir}`);
} finally {
  // 先让浏览器自己退：spawn 到的是启动器，只 browser.kill() 会留下整树无头 Edge 僵尸
  try { await cdp?.send("Browser.close"); } catch { /* 已断开 */ }
  if (cdp) cdp.ws.close();
  browser.kill("SIGTERM");
  server.kill("SIGTERM");
  // 浏览器收到 Browser.close 后还要一小会儿才放开 profile：带重试，占用时保留
  await sleep(600);
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* 临时目录保留 */ }
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* Edge 退出后自动释放 */ }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
