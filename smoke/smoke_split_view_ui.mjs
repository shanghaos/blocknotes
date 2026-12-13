// 同文档双窗对照 UI 冒烟：真实 Edge/CDP 验证开关、双栏渲染、镜像只读、
// 点击切换编辑、内容同步、分隔条拖动、滚动联动、关闭恢复与无页面异常。
// 用法：node smoke/smoke_split_view_ui.mjs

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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
let failed = 0;
function check(name, condition, extra = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name} ${extra}`);
  }
}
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
async function waitFor(fn, timeoutMs = 15000, interval = 150) {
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
    this.events = [];
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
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
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-split-ui-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-split-edge-"));
const shotDir = path.join(os.tmpdir(), `bn-split-shots-${Date.now()}`);
fs.mkdirSync(shotDir, { recursive: true });
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) {
  console.error("Edge not found; split view UI smoke skipped.");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions",
  "--window-size=1500,950", "about:blank",
], { stdio: "ignore" });

let cdp = null;
try {
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    return Array.isArray(await response.json());
  }, 20000);
  const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang','zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/#/d/20260101000000-welcome` });
  await waitFor(async () => cdp.eval("window.__bnApp && document.querySelectorAll('.bn-block').length > 10"), 20000);

  const errors = [];
  const drainErrors = () => {
    for (const event of cdp.events) {
      if (event.method === "Runtime.exceptionThrown") errors.push(event.params.exceptionDetails?.exception?.description || "exception");
      if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") {
        errors.push(event.params.args?.map((arg) => arg.value ?? arg.description).join(" "));
      }
    }
    cdp.events.length = 0;
  };
  drainErrors();

  // S1 初始单栏，面包屑栏有拆分按钮（已从顶栏移入）
  const s1 = await cdp.eval(`(() => ({
    single: Boolean(document.querySelector('.split-workspace.split-single')),
    toggle: Boolean(document.querySelector('.rp-toolbar #btn-split-view')) && !document.querySelector('.topbar #btn-split-view'),
    splitView: window.__bnApp.splitView,
  }))()`);
  check("S1 初始单栏且面包屑栏提供拆分按钮（顶栏不再有）", s1.single && s1.toggle && s1.splitView === false, JSON.stringify(s1));

  // S2 点击拆分 → 双栏出现、镜像只读、两栏都渲染同一文档的块
  await cdp.eval(`document.getElementById('btn-split-view').click()`);
  await waitFor(async () => cdp.eval("Boolean(document.getElementById('mirror-editor-container') && document.querySelector('#mirror-editor-container .bn-block'))"), 6000);
  const s2 = await cdp.eval(`(() => {
    const app = window.__bnApp;
    const mainBlocks = document.querySelectorAll('#editor-container .bn-block').length;
    const mirrorBlocks = document.querySelectorAll('#mirror-editor-container .bn-block').length;
    return {
      splitView: app.splitView,
      mainPane: Boolean(document.querySelector('.split-pane.split-main')),
      mirrorPane: Boolean(document.querySelector('.split-pane.split-mirror')),
      handle: Boolean(document.querySelector('.split-handle')),
      mainBlocks, mirrorBlocks,
      docIdMain: document.querySelector('#editor-container .bn-editor')?.dataset.docId,
      docIdMirror: document.querySelector('#mirror-editor-container .bn-editor')?.dataset.docId,
      mirrorEditable: app.mirrorEditor?.editable,
      mainEditable: app.editor?.editable,
      active: app.splitActive,
    };
  })()`);
  check("S2 拆分后双栏+分隔条出现且同文档两栏渲染块数一致", s2.splitView && s2.mainPane && s2.mirrorPane && s2.handle && s2.mainBlocks > 10 && s2.mainBlocks === s2.mirrorBlocks && s2.docIdMain === s2.docIdMirror, JSON.stringify(s2));
  check("S2b 主栏可编辑、镜像只读、活动侧为主栏", s2.mainEditable === true && s2.mirrorEditable === false && s2.active === "main", JSON.stringify(s2));
  drainErrors();
  if (errors.length) console.error("EARLY PAGE ERRORS", JSON.stringify([...new Set(errors)].slice(0, 5)));

  // S3 点击镜像栏 → 切换活动、镜像变可编辑、主栏变只读
  await cdp.eval(`document.querySelector('.split-mirror').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))`);
  await sleep(200);
  const s3 = await cdp.eval(`(() => { const app = window.__bnApp; return {
    active: app.splitActive,
    mainEditable: app.editor?.editable,
    mirrorEditable: app.mirrorEditor?.editable,
    mainActiveClass: document.querySelector('.split-main')?.classList.contains('is-active'),
    mirrorActiveClass: document.querySelector('.split-mirror')?.classList.contains('is-active'),
  }; })()`);
  check("S3 点击镜像栏切换活动侧并翻转 editable", s3.active === "mirror" && s3.mainEditable === false && s3.mirrorEditable === true && !s3.mainActiveClass && s3.mirrorActiveClass, JSON.stringify(s3));

  // S4 在镜像栏编辑 → 主栏（非活动）同步更新，且只存一次
  const before = await cdp.eval(`(() => ({
    mainText: document.querySelector('#editor-container .bn-text')?.textContent || '',
    mirrorText: document.querySelector('#mirror-editor-container .bn-text')?.textContent || '',
  }))()`);
  await cdp.eval(`(() => {
    const el = document.querySelector('#mirror-editor-container .bn-text[contenteditable="true"]');
    if (!el) return null;
    el.focus();
    el.textContent = '双窗同步验证文本XYZ';
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: '双窗同步验证文本XYZ' }));
    return el.textContent;
  })()`);
  await waitFor(async () => cdp.eval(`document.querySelector('#editor-container .bn-text')?.textContent === '双窗同步验证文本XYZ'`), 5000);
  const s4 = await cdp.eval(`(() => ({
    mainText: document.querySelector('#editor-container .bn-text')?.textContent || '',
    mirrorText: document.querySelector('#mirror-editor-container .bn-text')?.textContent || '',
    blocksSame: JSON.stringify(window.__bnApp.editor.getBlocks()) === JSON.stringify(window.__bnApp.mirrorEditor.getBlocks()),
  }))()`);
  check("S4 镜像栏编辑后主栏同步更新且两栏块模型一致", s4.mainText === '双窗同步验证文本XYZ' && s4.mirrorText === '双窗同步验证文本XYZ' && s4.blocksSame, JSON.stringify({ before, s4 }));

  // S5 分隔条拖动 → 比例变化
  const ratioBefore = await cdp.eval(`window.__bnApp.splitRatio`);
  await cdp.eval(`(() => {
    const h = document.querySelector('.split-handle');
    const r = h.getBoundingClientRect();
    const fire = (type, x) => h.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, buttons: 1, clientX: x, pointerId: 1 }));
    fire('pointerdown', r.left);
    fire('pointermove', r.left - 200);
    fire('pointerup', r.left - 200);
  })()`);
  await sleep(200);
  const s5 = await cdp.eval(`({ ratio: window.__bnApp.splitRatio, cssVar: document.querySelector('.split-workspace')?.style.getPropertyValue('--split-ratio') })`);
  check("S5 拖动分隔条改变分栏比例", s5.ratio !== ratioBefore && s5.cssVar.includes('%'), JSON.stringify({ ratioBefore, s5 }));

  // S6 滚动联动开关
  await cdp.eval(`document.querySelector('.split-sync-btn').click()`);
  await sleep(100);
  const s6 = await cdp.eval(`({ sync: window.__bnApp.splitScrollSync, pressed: document.querySelector('.split-sync-btn')?.getAttribute('aria-pressed') })`);
  check("S6 滚动联动开关可切换", s6.sync === true && s6.pressed === "true", JSON.stringify(s6));

  // S6b 刷新后恢复拆分状态与比例，镜像栏重新挂载
  const ratioPersisted = await cdp.eval(`window.__bnApp.splitRatio`);
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => cdp.eval(`window.__bnApp && document.querySelector('#mirror-editor-container .bn-block') && window.__bnApp.mirrorEditor`), 15000);
  const s6b = await cdp.eval(`(() => { const app = window.__bnApp; return {
    splitView: app.splitView,
    ratio: app.splitRatio,
    scrollSync: app.splitScrollSync,
    mirrorBlocks: document.querySelectorAll('#mirror-editor-container .bn-block').length,
    mirrorEditable: app.mirrorEditor?.editable,
  }; })()`);
  check("S6b 刷新后恢复拆分状态、比例与滚动联动并重新挂载镜像",
    s6b.splitView === true && s6b.ratio === ratioPersisted && s6b.scrollSync === true && s6b.mirrorBlocks > 10 && s6b.mirrorEditable === false,
    JSON.stringify({ ratioPersisted, s6b }));
  // 刷新后活动侧重置为主栏，S7 关闭逻辑不变；此处先切回镜像以覆盖「镜像活动中关闭」路径
  await cdp.eval(`document.querySelector('.split-mirror').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))`);
  await sleep(150);

  const splitShot = path.join(shotDir, "split-view-open.png");
  await cdp.send("Page.captureScreenshot", { format: "png" }).then((r) => fs.writeFileSync(splitShot, Buffer.from(r.data, "base64")));

  // S7 关闭拆分 → 恢复单栏、镜像实例销毁
  await cdp.eval(`document.getElementById('btn-split-view').click()`);
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('.split-workspace.split-single')) && !window.__bnApp.mirrorEditor"), 5000);
  const s7 = await cdp.eval(`(() => ({ single: Boolean(document.querySelector('.split-workspace.split-single')), mirror: window.__bnApp.mirrorEditor, splitView: window.__bnApp.splitView, mainEditable: window.__bnApp.editor?.editable }))()`);
  check("S7 关闭拆分恢复单栏且主栏恢复可编辑", s7.single && s7.mirror === null && s7.splitView === false && s7.mainEditable === true, JSON.stringify(s7));

  // S8 无页面异常
  drainErrors();
  check("S8 全过程无 JS 异常/console.error", errors.length === 0, JSON.stringify([...new Set(errors)].slice(0, 8)));

  const shot = path.join(shotDir, "split-view.png");
  await cdp.send("Page.captureScreenshot", { format: "png" }).then((r) => fs.writeFileSync(shot, Buffer.from(r.data, "base64")));
  console.log(`\n截图: ${shot}`);
  console.log(`\n=== 结果: ${passed} passed, ${failed} failed ===`);
} catch (err) {
  console.error("SMOKE ERROR", err);
  process.exitCode = 1;
} finally {
  try { cdp?.ws.close(); } catch { /* noop */ }
  browser.kill("SIGKILL");
  server.kill("SIGKILL");
  setTimeout(() => process.exit(process.exitCode || (failed ? 1 : 0)), 300);
}
