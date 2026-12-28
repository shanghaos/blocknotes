// 一次性只读探针：在运行中的开发页上枚举右面板偏好组合（固定/悬浮 × 左/右 × 亮/暗），
// 量大纲浮卡的实际几何与命中情况——找「开着但看不见」的组合。不写内核。
// 用法：node scratch/probe-rp-combos.mjs [url] [docId]
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const url = process.argv[2] || "http://127.0.0.1:5183/";
const docId = process.argv[3] || "";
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
        const d = msg.params.exceptionDetails;
        this.problems.push("EXC " + String(d.exception?.description || d.text).split("\n").slice(0, 2).join(" | "));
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

const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) { console.error("no Edge found"); process.exit(1); }
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-"));
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank",
], { stdio: "ignore" });

const MEASURE = `(() => {
  const pane = document.getElementById("rightpane");
  if (!pane) return { pane: null };
  const r = pane.getBoundingClientRect();
  const cs = getComputedStyle(pane);
  const inside = (x, y) => { const t = document.elementFromPoint(x, y); return t ? pane.contains(t) : null; };
  const row = pane.querySelector(".rp-outline");
  const rcs = row ? getComputedStyle(row) : null;
  return {
    pane: {
      cls: pane.className.replace("rightpane ", ""), side: pane.dataset.side,
      box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
      inViewport: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      hitCenter: inside(r.x + r.width / 2, r.y + Math.min(r.height / 2, 30)),
      opacity: cs.opacity, visibility: cs.visibility, bg: cs.backgroundColor,
    },
    rows: pane.querySelectorAll(".rp-outline").length,
    rowStyle: row ? { color: rcs.color, bg: rcs.backgroundColor, h: Math.round(row.getBoundingClientRect().height) } : null,
    inner: [innerWidth, innerHeight],
  };
})()`;

const combos = [];
for (const pinned of [false, true]) for (const side of ["right", "left"]) for (const theme of ["light", "dark"]) combos.push({ pinned, side, theme });
let cdp = null;
try {
  await waitFor(async () => { const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`); return Array.isArray(await res.json()); }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  // 先开一次页面拿到同源，之后每轮改 localStorage 再刷新
  await cdp.send("Page.navigate", { url });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp)`), 30000);
  if (docId) {
    await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docId)})`);
    await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-block").length > 0`), 15000);
  }
  for (const c of combos) {
    await cdp.eval(`(() => {
      const keep = {};
      for (const k of Object.keys(localStorage)) if (/^bn:rightpane|bn\\.rightPane|bn\\.theme$/.test(k)) keep[k] = null;
      localStorage.setItem("bn.lang", "zh-CN");
      localStorage.setItem("bn.theme", ${JSON.stringify(c.theme)});
      localStorage.setItem("bn.rightPane", JSON.stringify({ open: true, tab: "outline", pinned: ${c.pinned}, side: ${JSON.stringify(c.side)} }));
      return 1;
    })()`);
    await cdp.send("Page.navigate", { url });
    await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp) && document.getElementById("rightpane")`), 30000);
    if (docId) {
      await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docId)})`);
      await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-block").length > 0`), 15000);
      await sleep(1200);
    }
    await sleep(1500);
    const m = await cdp.eval(MEASURE);
    const tag = `${c.pinned ? "固定" : "悬浮"}·${c.side === "left" ? "左" : "右"}·${c.theme === "dark" ? "暗" : "亮"}`;
    const ok = m.pane && m.pane.inViewport && m.pane.hitCenter === true && m.rows > 0;
    console.log(`${ok ? "ok  " : "BAD "}${tag} | rows=${m.rows} | ${m.pane ? `box=${m.pane.box.join("x")} inVP=${m.pane.inViewport} hit=${m.pane.hitCenter} op=${m.pane.opacity} vis=${m.pane.visibility} cls=${m.pane.cls} side=${m.pane.side}` : "无面板"} | row=${JSON.stringify(m.rowStyle)}`);
    if (!ok) {
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(__dirname, `probe-rp-${c.pinned ? "p" : "f"}${c.side[0]}${c.theme[0]}.png`), Buffer.from(shot.data, "base64"));
    }
  }
  console.log("页面异常:", cdp.problems.length ? "\n" + cdp.problems.join("\n") : "无");
} finally {
  try { cdp?.ws.close(); } catch {}
  browser.kill();
  process.exit(0);
}
