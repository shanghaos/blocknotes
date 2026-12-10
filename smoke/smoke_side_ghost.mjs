// 侧栏拖动缓冲区 UI 冒烟：右侧栏拖到最小宽度后继续右拖出现透明虚拟区域，
// 侧栏宽度钳住不变；越界超过侧栏宽度一半进入预警态，松开鼠标才隐藏；重开恢复。
// 用法：node smoke/smoke_side_ghost.mjs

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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-sideghost-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-sideghost-edge-"));
const shotDir = path.join(os.tmpdir(), `bn-sideghost-shots-${Date.now()}`);
fs.mkdirSync(shotDir, { recursive: true });
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) {
  console.error("Edge not found; side ghost UI smoke skipped.");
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

  // 合成 PointerEvent 无法真实捕获指针，置空捕获避免 NotFoundError 干扰
  await cdp.eval(`(() => { Element.prototype.setPointerCapture = () => {}; Element.prototype.releasePointerCapture = () => {}; })()`);

  // G1 打开右侧栏：分隔条与侧栏出现
  await cdp.eval(`document.getElementById('btn-side-pane').click()`);
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('.side-pane') && document.querySelector('.side-splitter'))"), 6000);
  const g1 = await cdp.eval(`window.__bnApp.sideOpen === true`);
  check("G1 顶栏按钮打开右侧栏", g1 === true);

  // 几何测量：与 App.jsx 同一口径（右缘 4px 缝 + max(200px, 20%)）
  const geo = await cdp.eval(`(() => {
    const s = document.querySelector('.side-splitter');
    const body = document.querySelector('.app-body').getBoundingClientRect();
    const sr = s.getBoundingClientRect();
    const minW = Math.max(200, body.width * 0.2);
    return { sx: sr.left + sr.width / 2, bodyLeft: body.left, bodyRight: body.right, bodyWidth: body.width, minW, minEdge: body.right - 4 - minW, threshold: minW / 2 };
  })()`);

  const fire = (type, x) => cdp.eval(`(() => {
    const s = document.querySelector('.side-splitter');
    if (!s) return "no-splitter";
    s.dispatchEvent(new PointerEvent('${type}', { bubbles: true, button: 0, buttons: 1, clientX: ${x}, pointerId: 1 }));
    return "ok";
  })()`);

  // G2 拖到越界 80px（未过半）：透明虚拟区域出现、侧栏钳在最小宽度
  await fire("pointerdown", geo.sx);
  await fire("pointermove", geo.minEdge + 80);
  await sleep(250);
  const g2 = await cdp.eval(`(() => {
    const ghost = document.querySelector('.side-drag-ghost');
    const r = ghost && !ghost.hidden ? ghost.getBoundingClientRect() : null;
    return {
      sideOpen: window.__bnApp.sideOpen,
      ratio: window.__bnApp.sideRatio,
      ghostVisible: Boolean(r),
      ghostWidth: r ? Math.round(r.width) : null,
      ghostLeft: r ? Math.round(r.left) : null,
      noSvg: !document.querySelector('.side-drag-veil, .side-drag-veil-edge'),
      noComet: !document.querySelector('.side-drag-comet, .comet-head, .comet-tail, .comet-spark'),
      pointerEvents: ghost ? getComputedStyle(ghost).pointerEvents : null,
    };
  })()`);
  check("G2 越界 80px 出现矩形虚拟区域（无弯曲/彗星元素）且侧栏钳在最小宽度",
    g2.sideOpen === true && g2.ratio === 20 && g2.ghostVisible
    && Math.abs(g2.ghostWidth - 80) <= 8
    && Math.abs(g2.ghostLeft - geo.minEdge) <= 6
    && g2.noSvg === true && g2.noComet === true
    && g2.pointerEvents === "none",
    JSON.stringify({ geo, g2 }));

  // G2b 回拖回最小边缘以内：虚拟区域消失、侧栏保持打开
  await fire("pointermove", geo.minEdge - 30);
  await sleep(250);
  const g2b = await cdp.eval(`(() => {
    const ghost = document.querySelector('.side-drag-ghost');
    return { sideOpen: window.__bnApp.sideOpen, ghostHidden: !ghost || ghost.hidden };
  })()`);
  check("G2b 回拖到最小宽度以内虚拟区域消失且侧栏不隐藏", g2b.sideOpen === true && g2b.ghostHidden === true, JSON.stringify(g2b));

  // G3 再越界超过侧栏宽度一半：拖动中只预警不隐藏，松开鼠标才执行隐藏
  const beyondX = geo.minEdge + geo.threshold + 30;
  await fire("pointermove", beyondX);
  await sleep(250);
  const g3a = await cdp.eval(`(() => {
    const ghost = document.querySelector('.side-drag-ghost');
    return {
      sideOpen: window.__bnApp.sideOpen,
      ghostVisible: Boolean(ghost && !ghost.hidden),
      armed: ghost?.classList.contains("armed"),
    };
  })()`);
  check("G3a 越界过半时拖动中不隐藏，仅进入预警态（✕）",
    g3a.sideOpen === true && g3a.ghostVisible === true && g3a.armed === true, JSON.stringify(g3a));
  const armedShot = path.join(shotDir, "side-ghost-armed.png");
  await cdp.send("Page.captureScreenshot", { format: "png" }).then((r) => fs.writeFileSync(armedShot, Buffer.from(r.data, "base64")));
  await fire("pointerup", beyondX);
  await sleep(600); // 等退场动画（usePresence）结束
  const g3 = await cdp.eval(`(() => {
    const ghost = document.querySelector('.side-drag-ghost');
    return {
      sideOpen: window.__bnApp.sideOpen,
      paneGone: !document.querySelector('.side-pane'),
      ghostGone: !ghost || ghost.hidden,
    };
  })()`);
  check("G3b 松开鼠标后侧栏隐藏且虚拟区域清除",
    g3.sideOpen === false && g3.paneGone === true && g3.ghostGone === true, JSON.stringify(g3));

  // G4 重开侧栏：恢复且比例保持最小宽度
  await cdp.eval(`document.getElementById('btn-side-pane').click()`);
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('.side-pane'))"), 6000);
  await sleep(400); // 等入场动画落位
  const g4 = await cdp.eval(`(() => {
    const p = document.querySelector('.side-pane');
    return { sideOpen: window.__bnApp.sideOpen, ratio: window.__bnApp.sideRatio, paneWidth: Math.round(p.getBoundingClientRect().width) };
  })()`);
  check("G4 重开侧栏恢复且宽度保持最小宽度", g4.sideOpen === true && g4.ratio === 20 && Math.abs(g4.paneWidth - geo.minW) <= 8, JSON.stringify(g4));

  drainErrors();
  check("G5 全过程无 JS 异常/console.error", errors.length === 0, JSON.stringify([...new Set(errors)].slice(0, 8)));

  const shot = path.join(shotDir, "side-ghost.png");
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
