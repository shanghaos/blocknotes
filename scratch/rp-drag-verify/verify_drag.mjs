// 右栏浮卡拖动验证（针对 127.0.0.1:24771 的隔离内核实例）：
// 1) 浮卡头部 cursor:grab；2) 真实鼠标拖动卡片位移一致；
// 3) 行内落点 + localStorage 持久化；4) reload 后落点恢复；5) 固定态拖动失效、行内值让位 CSS。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const APP = "http://127.0.0.1:24771/";
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.mid = 0;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) { this.pending.get(msg.id)(msg); this.pending.delete(msg.id); }
    };
  }
  send(method, params = {}) {
    return new Promise((resolve) => {
      const id = ++this.mid;
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || "eval failed");
    return res.result?.result?.value;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, timeout = 10000, step = 100) => {
  const at = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - at > timeout) return false;
    await sleep(step);
  }
};
let failed = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok || !extra ? "" : "  " + extra}`);
  if (!ok) failed += 1;
};

const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) { console.error("未找到 Edge"); process.exit(1); }
const cdpPort = 24781;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-rpdrag-"));
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1400,900", "about:blank",
], { stdio: "ignore" });

try {
  let tab = null;
  await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      return Array.isArray(await res.json());
    } catch { return false; }
  }, 20000);
  tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.navigate", { url: APP });
  await waitFor(async () => await cdp.eval("Boolean(window.__bnApp)"), 20000);
  // 打开助手面板（顶栏切换键），等进出场动画结束再测
  await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("btn-topbar-pane-kernel/agent"))`), 15000);
  await cdp.eval(`document.getElementById("btn-topbar-pane-kernel/agent").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#rightpane .rp-head"))`), 10000);
  await sleep(500);

  const grab = await cdp.eval(`getComputedStyle(document.querySelector("#rightpane .rp-head")).cursor`);
  check("浮卡头部 cursor:grab", grab === "grab", `got ${grab}`);

  // 真实鼠标拖动：按住头部标题区，位移 (-140, +80)（向左上拖，避开右缘钳制）
  const head = await cdp.eval(`(() => {
    const r = document.querySelector("#rightpane .rp-head").getBoundingClientRect();
    return { x: r.left + 30, y: r.top + r.height / 2 };
  })()`);
  const before = await cdp.eval(`(() => { const r = document.getElementById("rightpane").getBoundingClientRect(); return { top: r.top, left: r.left }; })()`);
  const mouse = async (type, x, y, extra = {}) => cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: 1, clickCount: 1, ...extra });
  await mouse("mousePressed", head.x, head.y);
  for (let i = 1; i <= 6; i++) {
    await mouse("mouseMoved", head.x - 20 * i, head.y + (80 / 6) * i);
    await sleep(40);
  }
  await mouse("mouseMoved", head.x - 140, head.y + 80);
  await sleep(40);
  await mouse("mouseReleased", head.x - 140, head.y + 80);
  await sleep(200);
  const after = await cdp.eval(`(() => { const r = document.getElementById("rightpane").getBoundingClientRect(); return { top: r.top, left: r.left }; })()`);
  const moved = { dx: Math.round(after.left - before.left), dy: Math.round(after.top - before.top) };
  check("拖动位移一致 (-140,+80)", moved.dx === -140 && moved.dy === 80, JSON.stringify(moved));

  const inline = await cdp.eval(`(() => { const el = document.getElementById("rightpane"); return { top: el.style.top, left: el.style.left, right: el.style.right, dragging: el.classList.contains("rp-dragging") }; })()`);
  check("行内落点生效且拖动态已清", inline.top.endsWith("px") && inline.left.endsWith("px") && inline.right === "auto" && !inline.dragging, JSON.stringify(inline));
  const stored = await cdp.eval(`localStorage.getItem("bn:rightpane:pos")`);
  check("位置已持久化", Boolean(stored) && JSON.parse(stored).top > 0, String(stored));

  // reload 后落点恢复
  await cdp.send("Page.reload");
  await waitFor(async () => await cdp.eval("Boolean(window.__bnApp)"), 20000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#rightpane"))`), 10000);
  await sleep(500);
  const restored = await cdp.eval(`(() => { const r = document.getElementById("rightpane").getBoundingClientRect(); return { top: Math.round(r.top), left: Math.round(r.left) }; })()`);
  check("reload 后落点恢复", Math.abs(restored.left - after.left) <= 1 && Math.abs(restored.top - after.top) <= 1, JSON.stringify({ restored, expected: after }));

  // 固定态：行内落点让位 CSS，拖动失效
  await cdp.eval(`document.getElementById("rp-pin").click()`);
  await waitFor(async () => await cdp.eval(`document.getElementById("rightpane").classList.contains("rp-pinned")`), 5000);
  await sleep(300);
  const pinnedInline = await cdp.eval(`(() => { const el = document.getElementById("rightpane"); return { top: el.style.top, left: el.style.left, cursor: getComputedStyle(document.querySelector("#rightpane .rp-head")).cursor }; })()`);
  check("固定态行内值让位、头部光标恢复", pinnedInline.top === "" && pinnedInline.left === "" && pinnedInline.cursor !== "grab", JSON.stringify(pinnedInline));
  const pinnedBefore = await cdp.eval(`(() => { const r = document.getElementById("rightpane").getBoundingClientRect(); return { top: Math.round(r.top), left: Math.round(r.left) }; })()`);
  const head2 = await cdp.eval(`(() => { const r = document.querySelector("#rightpane .rp-head").getBoundingClientRect(); return { x: r.left + 30, y: r.top + r.height / 2 }; })()`);
  await mouse("mousePressed", head2.x, head2.y);
  for (let i = 1; i <= 4; i++) { await mouse("mouseMoved", head2.x + 15 * i, head2.y + 10 * i); await sleep(40); }
  await mouse("mouseReleased", head2.x + 60, head2.y + 40);
  await sleep(200);
  const pinnedAfter = await cdp.eval(`(() => { const r = document.getElementById("rightpane").getBoundingClientRect(); return { top: Math.round(r.top), left: Math.round(r.left) }; })()`);
  check("固定态拖动不移动", pinnedBefore.top === pinnedAfter.top && pinnedBefore.left === pinnedAfter.left, JSON.stringify({ pinnedBefore, pinnedAfter }));
} finally {
  browser.kill();
}
process.exit(failed ? 1 : 0);
