// 一次性只读探针：在运行中的开发页上按给定窗口宽度量「大纲按钮」的命中情况，
// 并打印顶栏各段的几何——找顶栏右侧按钮组压住面包屑行的宽度区间与成因。不写内核。
// 用法：node scratch/probe-rp-widths.mjs [url] [docId] [widths=960,940,...] [waitMs=2500]
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const url = process.argv[2] || "http://127.0.0.1:5183/";
const docId = process.argv[3] || "";
const widths = (process.argv[4] || "960,940,920,900,881,860").split(",").map(Number);
const wait = Number(process.argv[5] || 2500);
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
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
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

const PROBE = `(() => {
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)].join(","); };
  const hitSelf = (id) => { const b = document.getElementById(id); if (!b) return null; const r = b.getBoundingClientRect(); const t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return Boolean(t) && (t === b || b.contains(t)); };
  const right = document.querySelector(".topbar-right");
  return {
    shell: document.documentElement.dataset.shell,
    hit: hitSelf("btn-right-outline"), backlinks: hitSelf("btn-right-backlinks"), history: hitSelf("btn-right-history"),
    outline: box(document.getElementById("btn-right-outline")),
    topbar: box(document.querySelector(".topbar")),
    right: box(right),
    rightH: Math.round(right.getBoundingClientRect().height),
    rightEdge: Math.round(right.getBoundingClientRect().right),
    // 组内最右子元素（含溢出盒子者）的右缘——窗口按钮被挤出窗口时在这里暴露
    lastChildRight: Math.round(Math.max(...[...right.children].map((el) => el.getBoundingClientRect().right))),
    lastChildId: [...right.children].at(-1)?.id || [...right.children].at(-1)?.className,
    winBox: box(document.querySelector(".win-controls")),
    vw: innerWidth,
    saveW: Math.round(document.getElementById("save-state")?.getBoundingClientRect().width || 0),
    syncW: Math.round(document.getElementById("sync-state")?.getBoundingClientRect().width || 0),
    tabs: box(document.querySelector(".tabs")),
    crumbs: box(document.getElementById("crumbs")),
  };
})()`;

let cdp = null;
try {
  await waitFor(async () => { const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`); return Array.isArray(await res.json()); }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 860, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp)`), 30000);
  await sleep(2500);
  if (docId) {
    await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docId)})`);
    await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-block").length > 0`), 15000);
  }
  await sleep(3000);
  // integrated：模拟桌面壳融入式标题栏——右组末尾多一组窗口按钮（3×30 + 间距），并打上 data-shell-integrated
  if (process.argv[6] === "integrated") {
    await cdp.eval(`(() => {
      document.documentElement.dataset.shellIntegrated = "";
      const wc = document.createElement("div"); wc.className = "win-controls"; wc.id = "probe-win-controls";
      for (const s of ["min", "max", "close"]) { const b = document.createElement("button"); b.dataset.slot = "win-" + s; wc.appendChild(b); }
      document.querySelector(".topbar-right").appendChild(wc);
      return 1;
    })()`);
  }
  for (const w of widths) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: 860, deviceScaleFactor: 1, mobile: false });
    await sleep(wait);
    if (process.argv[6] === "integrated") {
      await cdp.eval(`(() => { if (!document.getElementById("probe-win-controls")) { const wc = document.createElement("div"); wc.className = "win-controls"; wc.id = "probe-win-controls"; for (const s of ["min", "max", "close"]) { const b = document.createElement("button"); b.dataset.slot = "win-" + s; wc.appendChild(b); } document.querySelector(".topbar-right").appendChild(wc); } return 1; })()`);
      await sleep(300);
    }
    const m = await cdp.eval(PROBE);
    if (m.shell === "mobile") { console.log(`skip w=${w} 手机壳`); continue; }
    const ok = m.hit && m.backlinks && m.history && m.rightH <= 45 && m.rightEdge <= m.vw && m.lastChildRight <= m.vw;
    console.log(`${ok ? "ok  " : "BAD "}w=${w} 大纲=${m.hit} 反链=${m.backlinks} 历史=${m.history} | 右组 ${m.right} 高${m.rightH} 右缘${m.rightEdge} 末子右缘${m.lastChildRight}/${m.vw}(${m.lastChildId}) | 状态宽 存${m.saveW} 同${m.syncW} | 页签 ${m.tabs}`);
    if (!ok || process.argv[7] === "shots") {
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(__dirname, `probe-rp-w${w}${process.argv[6] === "integrated" ? "-integrated" : ""}.png`), Buffer.from(shot.data, "base64"));
    }
  }
} finally {
  try { cdp?.ws.close(); } catch {}
  browser.kill();
  process.exit(0);
}
