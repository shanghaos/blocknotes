// 一次性验证脚本：设置对话框导航图标是否跟随图标包（不写任何数据，纯只读观察）。
// 连已运行的 dev 实例（BLOCKNOTES_VERIFY_PORT，默认 24391），无头 Edge 开新标签页加载
// 新构建的前端，断言：桌面/小红书收藏页签不再是 Emoji，而是 icon-svg-ui 的 mask 图标。
// 用法：node scratch/verify-settings-icons.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
async function waitFor(fn, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(300); }
  return false;
}

let passed = 0, failed = 0;
function check(name, cond, extra = "") {
  if (cond) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时：${method}`)); } }, 20000);
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(`页面异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    return res.result?.value;
  }
}

const port = Number(process.env.BLOCKNOTES_VERIFY_PORT || 24391);
const base = `http://127.0.0.1:${port}`;

const edge = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));
const cdpPort = await freePort();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-icon-check-"));
const browser = spawn(edge, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });

try {
  let targets = null;
  await waitFor(async () => { targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json(); return Array.isArray(targets); }, 20000);
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });

  await cdp.send("Page.navigate", { url: `${base}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.getElementById("btn-settings"))`), 30000);

  // 环境自证：实例确实选了 Lucide-icon 且包在位
  const env = await cdp.eval(`(async () => {
    const settings = await (await fetch("/api/settings")).json();
    const packs = await (await fetch("/icons/packs.json")).json();
    const pack = (packs.packs || []).find((p) => p.id === settings.uiIconPack);
    return { uiIconPack: settings.uiIconPack, icons: pack ? pack.icons.length : 0 };
  })()`);
  check(`环境：uiIconPack=Lucide-icon（包内 ${env.icons} 个图标）`, env.uiIconPack === "Lucide-icon" && env.icons > 0, JSON.stringify(env));

  await cdp.eval(`window.__bnApp.openSettings()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".settings-overlay .settings-nav"))`), 8000);
  await sleep(400); // 等图标包解析渲染

  // 收集每个导航页签的 .ico 内容（mask span 还是 Emoji 文本）
  const icons = await cdp.eval(`(() => {
    const out = {};
    for (const btn of document.querySelectorAll(".settings-nav [data-tab-id]")) {
      const ico = btn.querySelector(".ico");
      const span = ico && ico.querySelector("span.icon-svg-ui");
      let glyph = "";
      if (span) {
        const m = getComputedStyle(span).maskImage || "";
        glyph = m.startsWith("url(") ? decodeURIComponent(m.slice(m.indexOf(",") + 1)) : "";
      }
      out[btn.dataset.tabId] = { ui: Boolean(span), text: (ico && ico.textContent || "").trim(), glyphLen: glyph.length, glyph };
    }
    return out;
  })()`);

  const expectUi = ["appearance", "spaces", "plugins", "snapshots", "vault", "sync", "desktop", "about", "plugin-page:model-center", "plugin-page:xhs-favorites"];
  for (const id of expectUi) {
    const it = icons[id];
    check(`「${id}」图标为 icon-svg-ui mask 渲染`, Boolean(it && it.ui), JSON.stringify(it && { ui: it.ui, text: it.text }));
  }
  check("「桌面」字形含 Lucide monitor 路径（M12 17v4）", (icons.desktop?.glyph || "").includes("M12 17v4"));
  // 小红书收藏命中包内 Bookmark → mask 指向包内文件 URL；未选包/包缺字形时才是内联内核字形
  const xhsGlyph = icons["plugin-page:xhs-favorites"]?.glyph || "";
  check("「小红书收藏」跟随包内 Bookmark 图标", xhsGlyph.includes("/icons/Lucide-icon/Bookmark.svg") || xhsGlyph.includes("M17 3a2"), xhsGlyph.slice(0, 120));
  check("「模型中心」字形为内核 brain-circuit", (icons["plugin-page:model-center"]?.glyph || "").toLowerCase().includes("brain") || (icons["plugin-page:model-center"]?.glyphLen || 0) > 200);
  // 飞书采集的 ✉ 是文本符号（无 VS16，单色渲染），未参与本次改动——如实记录现状
  check("「飞书采集」仍为 ✉ 文本（现状记录，不在本次范围）", icons["plugin-page:feishu-collector"] && !icons["plugin-page:feishu-collector"].ui && icons["plugin-page:feishu-collector"].text === "✉", JSON.stringify(icons["plugin-page:feishu-collector"]));

  // 窗口控制按钮（含本次补候选名的 openInTab）
  const actions = await cdp.eval(`(() => {
    const grab = (sel) => {
      const btn = document.querySelector(sel);
      const span = btn && btn.querySelector("span.icon-svg-ui");
      let glyph = "";
      if (span) { const m = getComputedStyle(span).maskImage || ""; glyph = m.startsWith("url(") ? decodeURIComponent(m.slice(m.indexOf(",") + 1)) : ""; }
      return { ui: Boolean(span), glyph };
    };
    return { openInTab: grab(".settings-maximize"), close: grab(".settings-close") };
  })()`);
  check("「在页签中打开」按钮为 mask 渲染", actions.openInTab.ui);
  check("「在页签中打开」字形含 OpenWindow 图形（非 ⊞ 文本）", actions.openInTab.glyph.length > 0);
  check("「关闭」按钮为 mask 渲染", actions.close.ui);

  console.log(`\n${passed} passed, ${failed} failed`);
} finally {
  try { browser.kill(); } catch {}
}
process.exit(failed ? 1 : 0);
