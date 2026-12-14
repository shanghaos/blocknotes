// 一次性验证：设置侧栏活动项指示器由「圆角内阴影括号」改为「竖线」。
// 无头 Edge（CDP）驱动 vite dev（5183），打开设置→同步，断言 ::before 竖线几何，
// 并对导航区放大截图供人工复核。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import os from "node:os";

const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];
const EDGE = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
const URL_APP = process.env.VERIFY_URL || "http://127.0.0.1:5183/";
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
  const start = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await sleep(interval);
  }
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    };
  }
  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error("ws error"));
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
}

const port = await freePort();
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-active-line-"));
const proc = spawn(EDGE, [
  "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`,
  "--no-first-run", "--no-default-browser-check", "--disable-gpu",
  "--window-size=1280,900", URL_APP,
], { stdio: "ignore" });
try {
  const target = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    const list = await res.json();
    return list.find((t) => t.type === "page" && t.url.includes("127.0.0.1"));
  }, 20000);
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");

  // 等应用就绪
  await waitFor(async () => {
    const r = await cdp.send("Runtime.evaluate", { expression: "Boolean(document.getElementById('btn-settings'))", returnByValue: true });
    return r.result.value === true;
  }, 30000);

  // 打开设置 → 切到「同步」
  await cdp.send("Runtime.evaluate", { expression: "document.getElementById('btn-settings').click()" });
  await waitFor(async () => {
    const r = await cdp.send("Runtime.evaluate", { expression: "document.querySelectorAll('.settings-nav-item').length >= 6", returnByValue: true });
    return r.result.value === true;
  });
  const r = await cdp.send("Runtime.evaluate", {
    expression: `(() => {
      const items = [...document.querySelectorAll(".settings-nav-item")];
      const sync = items.find((el) => el.textContent.includes("同步"));
      sync.click();
      return items.map((el) => el.textContent.trim());
    })()`,
    returnByValue: true,
  });
  await sleep(400);

  // 断言活动项几何：::before 竖线 2px 宽、上下留白、无圆角内阴影残留
  const geo = await cdp.send("Runtime.evaluate", {
    expression: `(() => {
      const active = document.querySelector(".settings-nav-item.active");
      if (!active) return { error: "no active item" };
      const cs = getComputedStyle(active, "::before");
      const rect = active.getBoundingClientRect();
      const bar = cs.content !== "none" && cs.position === "absolute";
      return {
        label: active.textContent.trim(),
        content: cs.content, position: cs.position, left: cs.left,
        width: cs.width, top: cs.top, bottom: cs.bottom, height: cs.height,
        radius: cs.borderRadius, bg: cs.backgroundColor,
        boxShadow: getComputedStyle(active).boxShadow,
        itemRect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
        barOk: bar && parseFloat(cs.width) === 2 && cs.backgroundColor !== "rgba(0, 0, 0, 0)",
        straight: parseFloat(cs.borderRadius) < 2,
      };
    })()`,
    returnByValue: true,
  }).then((x) => x.result.value);
  console.log("几何:", JSON.stringify(geo, null, 2));

  // 动效断言：与页签顶线同款（ink-line-y，220ms，ease-enter，origin top），并定格中段看描画
  const anim = await cdp.send("Runtime.evaluate", {
    expression: `(() => {
      const active = document.querySelector(".settings-nav-item.active");
      const anims = document.getAnimations().filter((a) => a.effect && a.effect.target === active && a.effect.pseudoElement === "::before");
      if (!anims.length) return { error: "no animation on ::before" };
      const a = anims[0];
      const cs = getComputedStyle(active, "::before");
      const base = {
        name: a.animationName, duration: a.effect.getTiming().duration, easing: a.effect.getTiming().easing,
        fill: a.effect.getTiming().fill, playState: a.playState,
        transformOrigin: cs.transformOrigin,
      };
      // 定格在 55% 时刻（动画 220ms → 121ms），量竖线当前绘制高度
      a.pause(); a.currentTime = 121;
      const mid = cs.transform;
      const hMid = active.getBoundingClientRect();
      return { ...base, midTransform: mid };
    })()`,
    returnByValue: true,
  }).then((x) => x.result.value);
  console.log("动效:", JSON.stringify(anim, null, 2));

  // 中段截图：active 项区域放大 4x
  const itemBox = await cdp.send("Runtime.evaluate", {
    expression: `(() => { const r = document.querySelector(".settings-nav-item.active").getBoundingClientRect(); return { x: r.x - 6, y: r.y - 6, width: r.width + 12, height: r.height + 12 }; })()`,
    returnByValue: true,
  }).then((x) => x.result.value);
  const midShot = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...itemBox, scale: 4 } });
  fs.writeFileSync(path.join(import.meta.dirname, "active-line-mid.png"), Buffer.from(midShot.data, "base64"));
  // 放行动画到结束再截终态
  await cdp.send("Runtime.evaluate", { expression: `document.getAnimations().forEach((a) => { if (a.effect && a.effect.pseudoElement === "::before") { a.finish(); } })` });
  await sleep(100);
  const endShot = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...itemBox, scale: 4 } });
  fs.writeFileSync(path.join(import.meta.dirname, "active-line-end.png"), Buffer.from(endShot.data, "base64"));
  console.log("截图: active-line-mid.png / active-line-end.png");

  // 浮层列表项同款断言
  const floatGeo = await cdp.send("Runtime.evaluate", {
    expression: `(() => {
      const items = [...document.querySelectorAll(".bn-float-item.active")];
      if (!items.length) return { note: "no active bn-float-item on this screen (skipped)" };
      const cs = getComputedStyle(items[0], "::before");
      return { width: cs.width, position: cs.position, radius: cs.borderRadius };
    })()`,
    returnByValue: true,
  }).then((x) => x.result.value);
  console.log("浮层项:", JSON.stringify(floatGeo));

  // 放大截图导航区（clip + scale 3x，判形不判色）
  const box = await cdp.send("Runtime.evaluate", {
    expression: `(() => { const r = document.querySelector(".settings-nav").getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`,
    returnByValue: true,
  }).then((x) => x.result.value);
  const shot = await cdp.send("Page.captureScreenshot", {
    format: "png",
    clip: { ...box, scale: 3 },
  });
  const out = path.join(import.meta.dirname, "active-line-nav.png");
  fs.writeFileSync(out, Buffer.from(shot.data, "base64"));
  console.log("截图:", out);
  console.log(geo.barOk && geo.straight && anim.name === "ink-line-y" ? "PASS" : "FAIL");
} finally {
  proc.kill();
  await sleep(300);
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
