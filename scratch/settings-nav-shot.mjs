// 一次性验证脚本：设置左导航的无头 Edge 截图 + 几何/计算样式探针（只读观察，不写内核数据）。
// 用法：node scratch/settings-nav-shot.mjs <tag> [baseUrl]
//   产出：%TEMP%/bn-settings-nav-<tag>-*/ 下的 PNG 与 stdout 的一份 JSON 探针。
//   截了：对话框里放大 2.4x 的导航（上/下两段）、整对话框（亮/暗）、页签形态、手机壳横排导航。
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";

const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];
const tag = process.argv[2] || "before";
const base = process.argv[3] || "http://127.0.0.1:5183";
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `bn-settings-nav-${tag}-`));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.unref();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
const waitFor = async (fn, timeoutMs = 15000, intervalMs = 150) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(intervalMs);
  }
  return false;
};
const watchdog = setTimeout(() => { console.error("watchdog timeout"); process.exit(2); }, 150000);
watchdog.unref();

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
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
        if (this.pending.delete(id)) reject(new Error(`CDP 超时：${method}`));
      }, 20000).unref();
    });
  }
  async eval(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result?.value;
  }
}

// ---- 最小 PNG 解码/裁剪（8 位 RGB(A)、非隔行）----
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
function decodePng(buf) {
  let off = 8; let w; let h; let bpp;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      const depth = data[8]; const colorType = data[9]; const interlace = data[12];
      if (depth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) throw new Error(`unsupported png ${depth}/${colorType}/${interlace}`);
      bpp = colorType === 6 ? 4 : 3;
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  let p = 0;
  for (let y = 0; y < h; y += 1) {
    const filter = raw[p++];
    const row = out.subarray(y * stride, (y + 1) * stride);
    const prev = y ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = raw[p++];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c); const pb = Math.abs(a - c); const pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      row[x] = v & 255;
    }
  }
  return { w, h, bpp, data: out };
}
function cropPng(png, x, y, cw, ch) {
  const cx = Math.max(0, Math.min(png.w, Math.round(x)));
  const cy = Math.max(0, Math.min(png.h, Math.round(y)));
  const cx2 = Math.max(cx, Math.min(png.w, Math.round(x + cw)));
  const cy2 = Math.max(cy, Math.min(png.h, Math.round(y + ch)));
  const outW = cx2 - cx; const outH = cy2 - cy;
  const rows = [];
  for (let yy = cy; yy < cy2; yy += 1) {
    rows.push(Buffer.from([0]));
    rows.push(png.data.subarray(yy * png.w * png.bpp + cx * png.bpp, yy * png.w * png.bpp + cx2 * png.bpp));
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(outW, 0); ihdr.writeUInt32BE(outH, 4); ihdr[8] = 8; ihdr[9] = png.bpp === 4 ? 6 : 2;
  return Buffer.concat([PNG_SIG, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) { console.error("未找到 Edge"); process.exit(1); }

async function launch({ width, height, dsf, mobile }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-settings-nav-edge-"));
  const cdpPort = await freePort();
  const browser = spawn(edge, [
    "--headless=new",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--disable-extensions",
    `--window-size=${width},${height}`,
    "about:blank",
  ], { stdio: "ignore" });
  const target = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    const list = await response.json();
    return list.find((item) => item.type === "page");
  }, 20000) && (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find((item) => item.type === "page");
  if (!target) throw new Error("headless Edge 没起来");
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dsf, mobile });
  return { browser, cdp, profile, dsf };
}
async function shutdown(ctx) {
  try { await Promise.race([ctx.cdp.send("Browser.close"), sleep(3000)]); } catch { /* 已退出 */ }
  try { ctx.browser.kill(); } catch { /* noop */ }
  await sleep(600);
  try { fs.rmSync(ctx.profile, { recursive: true, force: true }); } catch { /* 被占用就算了 */ }
}
async function shot(ctx) {
  const result = await ctx.cdp.send("Page.captureScreenshot", { format: "png" });
  return decodePng(Buffer.from(result.data, "base64"));
}
async function cropToFile(ctx, name, rect, pad = 0) {
  const png = await shot(ctx);
  const d = ctx.dsf;
  const file = path.join(outDir, `${name}.png`);
  fs.writeFileSync(file, cropPng(png, (rect.x - pad) * d, (rect.y - pad) * d, (rect.w + pad * 2) * d, (rect.h + pad * 2) * d));
  return file;
}
const rectOf = (cdp, selector) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
async function settle(cdp, selector) {
  let last = "";
  let stable = 0;
  for (let i = 0; i < 60 && stable < 5; i += 1) {
    const snap = await cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return "none"; const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height, getComputedStyle(el).opacity, getComputedStyle(el).transform].join(","); })()`);
    stable = snap === last ? stable + 1 : 0;
    last = snap;
    await sleep(80);
  }
}
const nextFrames = (cdp) => cdp.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))");
// dev 页给模块 URL 带 ?t= 时间戳：直接 import 裸路径会拿到另一个实例，要按资源表里的真实 URL 导入
const appModuleUrl = (cdp, file) => cdp.eval(`(performance.getEntriesByType("resource").map((e) => e.name).find((n) => n.includes("/src/${file}") && !n.includes("/node_modules/")) || "/src/${file}")`);
const importAppModule = async (cdp, file) => {
  const url = await appModuleUrl(cdp, file);
  return (expression) => cdp.eval(`(async () => { const m = await import(${JSON.stringify(url)}); ${expression} })()`);
};
const setZoom = (cdp, css) => cdp.eval(`(() => { let s = document.getElementById("__bn_nav_zoom"); if (!s) { s = document.createElement("style"); s.id = "__bn_nav_zoom"; document.head.append(s); } s.textContent = ${JSON.stringify(css)}; return 1; })()`);

const PROBE = `(() => {
  const nav = document.querySelector(".settings-nav");
  if (!nav) return { found: false };
  const ncs = getComputedStyle(nav);
  const nr = nav.getBoundingClientRect();
  const px = (v) => Math.round(v * 100) / 100;
  const items = [...nav.querySelectorAll('[role="tab"]')].map((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const label = el.querySelector(".settings-nav-label");
    const lcs = label ? getComputedStyle(label) : cs;
    const ico = el.querySelector(".ico");
    const ics = ico ? getComputedStyle(ico) : null;
    return {
      id: el.dataset.tabId, text: (label || el).textContent.trim(), sel: el.getAttribute("aria-selected"), tab: el.tabIndex,
      x: px(r.x - nr.x), y: px(r.y - nr.y), w: px(r.width), h: px(r.height),
      fs: lcs.fontSize, fw: lcs.fontWeight, color: lcs.color, bg: cs.backgroundColor, ico: ics ? ics.color : null,
      clipped: label ? label.scrollWidth > label.clientWidth + 0.5 : el.scrollWidth > el.clientWidth + 0.5,
      needW: label ? label.scrollWidth : null, haveW: label ? label.clientWidth : null,
    };
  });
  const heads = [...nav.querySelectorAll(".settings-nav-group-title")].map((el) => {
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return { text: el.textContent.trim(), x: px(r.x - nr.x), y: px(r.y - nr.y), w: px(r.width), h: px(r.height), fs: cs.fontSize, fw: cs.fontWeight, color: cs.color };
  });
  const scroller = nav.querySelector(".settings-nav-scroll");
  const foot = nav.querySelector(".settings-nav-foot");
  const fr = foot ? foot.getBoundingClientRect() : null;
  const seal = nav.querySelector(".settings-nav-seal");
  return {
    found: true, dir: ncs.flexDirection, navW: px(nr.width), navH: px(nr.height), navBg: ncs.backgroundColor,
    scroller: scroller ? { clientH: scroller.clientHeight, scrollH: scroller.scrollHeight, overflowY: getComputedStyle(scroller).overflowY } : null,
    foot: foot ? { y: px(fr.y - nr.y), h: px(fr.height), w: px(fr.width), tag: foot.tagName, text: foot.textContent.trim(), tab: foot.tabIndex } : null,
    seal: seal ? { w: px(seal.getBoundingClientRect().width), h: px(seal.getBoundingClientRect().height), font: getComputedStyle(seal).fontFamily.slice(0, 80), fs: getComputedStyle(seal).fontSize } : null,
    heads, items,
    reduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
    uiFont: getComputedStyle(document.body).fontFamily.slice(0, 120),
    viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
  };
})()`;
const probe = async (cdp) => cdp.eval(PROBE);

const report = { tag, base, outDir, desktop: {}, mobile: {} };

// ================= 桌面：对话框形态 =================
{
  const ctx = await launch({ width: 1440, height: 1100, dsf: 2, mobile: false });
  const { cdp } = ctx;
  try {
    await cdp.send("Page.navigate", { url: `${base}/` });
    const ready = await waitFor(() => cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot && document.querySelector('#nb-list .sb-nb-name'))"), 60000);
    if (!ready) throw new Error("应用没起来（dev 页 5183 在跑吗）");
    await sleep(1500); // 等原生插件的设置页登记进导航
    await cdp.eval(`window.__bnApp.openSettings("plugins")`);
    const navReady = await waitFor(() => cdp.eval(`Boolean(document.querySelector(".settings-nav") && document.querySelector('[data-tab-id="plugin-page:model-center"]'))`), 30000);
    if (!navReady) throw new Error("设置导航/插件设置页没出现");
    await settle(cdp, ".settings-dialog");
    await nextFrames(cdp);
    await sleep(500);
    report.desktop.light = await probe(cdp);
    const dialog = await rectOf(cdp, ".settings-dialog");
    report.dialogRect = dialog;
    await cropToFile(ctx, "dialog-light", dialog, 12);

    // 放大 2.4x 看导航细节：上半（origin 左上）与下半（origin 左下）
    await setZoom(cdp, ".settings-dialog{inset:auto!important;left:12px!important;top:12px!important;margin:0!important;transform:scale(2.4)!important;transform-origin:0 0!important;}");
    await nextFrames(cdp);
    await sleep(250);
    let nav = await rectOf(cdp, ".settings-nav");
    await cropToFile(ctx, "nav-light-top", { x: nav.x, y: nav.y, w: nav.w, h: Math.min(nav.h, 1100 - 24) }, 6);
    await setZoom(cdp, ".settings-dialog{inset:auto!important;left:12px!important;bottom:12px!important;margin:0!important;transform:scale(2.4)!important;transform-origin:0 100%!important;}");
    await nextFrames(cdp);
    await sleep(250);
    nav = await rectOf(cdp, ".settings-nav");
    await cropToFile(ctx, "nav-light-bottom", { x: nav.x, y: Math.max(nav.y, 12), w: nav.w, h: Math.min(nav.h, 1100 - 24) }, 6);

    // 墨夜
    await cdp.eval(`document.documentElement.dataset.theme = "dark"`);
    await sleep(700);
    report.desktop.dark = await probe(cdp);
    nav = await rectOf(cdp, ".settings-nav");
    await cropToFile(ctx, "nav-dark-bottom", { x: nav.x, y: Math.max(nav.y, 12), w: nav.w, h: Math.min(nav.h, 1100 - 24) }, 6);
    await setZoom(cdp, "");
    await nextFrames(cdp);
    await sleep(400);
    await cropToFile(ctx, "dialog-dark", dialog, 12);
    await cdp.eval(`document.documentElement.dataset.theme = "light"`);
    await sleep(400);

    // ---- 交互自检：真实鼠标 / 键盘 ----
    const center = (selector) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: "nearest" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    const mouseMove = async (pt) => { await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y }); await sleep(80); };
    const mouseClick = async (pt) => {
      await mouseMove(pt);
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
      await sleep(160);
    };
    const press = async (key, code, vk) => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await sleep(180);
    };
    const focusState = () => cdp.eval(`({
      focus: document.activeElement?.dataset?.tabId || document.activeElement?.tagName,
      selected: document.querySelector('.settings-nav [role="tab"][aria-selected="true"]')?.dataset.tabId,
      tabbable: [...document.querySelectorAll('.settings-nav [role="tab"]')].filter((el) => el.tabIndex === 0).map((el) => el.dataset.tabId),
      title: document.querySelector(".settings-head-title")?.textContent,
      focusInNav: Boolean(document.activeElement?.closest?.(".settings-nav")),
    })`);
    const ZOOM_BOTTOM = ".settings-dialog{inset:auto!important;left:12px!important;bottom:12px!important;margin:0!important;transform:scale(2.4)!important;transform-origin:0 100%!important;}";
    const footCrop = async (name, { hover = false } = {}) => {
      await setZoom(cdp, ZOOM_BOTTOM);
      await nextFrames(cdp);
      await sleep(250);
      const foot = await rectOf(cdp, ".settings-nav-foot");
      if (hover) { await mouseMove({ x: foot.x + 40, y: foot.y + foot.h / 2 }); await sleep(350); } // 缩放会挪动元素，悬停要在缩放后重新落上去
      await cropToFile(ctx, name, { x: foot.x, y: foot.y - 96, w: foot.w, h: foot.h + 100 }, 6);
      await setZoom(cdp, "");
      await nextFrames(cdp);
    };
    const kb = {};
    await mouseClick(await center('.settings-nav-item[data-tab-id="plugins"]'));
    kb.start = await focusState();
    await press("ArrowDown", "ArrowDown", 40);
    kb.down = await focusState();
    await press("End", "End", 35);
    kb.end = await focusState();
    await press("ArrowDown", "ArrowDown", 40);
    kb.wrapAround = await focusState();
    await press("ArrowUp", "ArrowUp", 38);
    kb.upToAbout = await focusState();
    await sleep(450);
    await footCrop("foot-about-active");
    await press("Home", "Home", 36);
    kb.home = await focusState();
    await press("Tab", "Tab", 9);
    kb.tabOut = await focusState();
    await mouseClick(await center('.settings-nav-item[data-tab-id="plugins"]'));
    report.desktop.keyboard = kb;
    // 悬停落款：版本号让位给「关于」
    await footCrop("foot-hover", { hover: true });
    await mouseMove({ x: 1200, y: 900 });
    // 真实鼠标点落款 = 打开「关于」
    await mouseClick(await center(".settings-nav-foot"));
    report.desktop.footClick = await focusState();
    await sleep(450);
    await footCrop("foot-about-active");
    await cdp.eval(`window.__bnApp.setSettingsTab("plugins")`);
    await sleep(300);
    // 「可更新」角标：直接给计数 store 喂一份目录（只动本页内存态）
    const updatesMod = await importAppModule(cdp, "plugin-updates.js");
    await updatesMod("m.syncPluginUpdates({ entries: [{ name: \"a\", state: \"update\" }, { name: \"b\", state: \"update\" }, { name: \"c\", state: \"update\" }] }); return 1;");
    await sleep(350);
    report.desktop.badge = await cdp.eval(`(() => { const b = document.querySelector('.settings-nav-badge'); if (!b) return null; const r = b.getBoundingClientRect(); const label = document.querySelector('.settings-nav-item[data-tab-id="plugins"] .settings-nav-label'); return { text: b.textContent, title: b.title, w: r.width, h: r.height, labelClipped: label.scrollWidth > label.clientWidth + 0.5 }; })()`);
    await setZoom(cdp, ".settings-dialog{inset:auto!important;left:12px!important;top:12px!important;margin:0!important;transform:scale(2.4)!important;transform-origin:0 0!important;}");
    await nextFrames(cdp);
    await sleep(250);
    nav = await rectOf(cdp, ".settings-nav");
    await cropToFile(ctx, "nav-badge", { x: nav.x, y: nav.y + 250 * 2.4, w: nav.w, h: 200 * 2.4 }, 6);
    await setZoom(cdp, "");
    await updatesMod("m.syncPluginUpdates({ entries: [] }); return 1;");
    await sleep(200);
    // 矮窗口：列表区自己滚动，落款恒在底部
    await cdp.eval(`document.querySelector(".settings-dialog").style.setProperty("--settings-height", "380px")`);
    await nextFrames(cdp);
    await sleep(350);
    report.desktop.short = await probe(cdp);
    await cropToFile(ctx, "dialog-short", await rectOf(cdp, ".settings-dialog"), 8);
    await cdp.eval(`document.querySelector(".settings-dialog").style.removeProperty("--settings-height")`);
    await sleep(350);
    // 英文：组标题与页签文案、有无截断
    const i18nMod = await importAppModule(cdp, "i18n.js");
    await i18nMod('m.setLanguage("en", { persist: false }); return 1;');
    await sleep(700);
    report.desktop.english = await probe(cdp);
    await setZoom(cdp, ".settings-dialog{inset:auto!important;left:12px!important;top:12px!important;margin:0!important;transform:scale(2.4)!important;transform-origin:0 0!important;}");
    await nextFrames(cdp);
    await sleep(250);
    nav = await rectOf(cdp, ".settings-nav");
    await cropToFile(ctx, "nav-english", { x: nav.x, y: nav.y, w: nav.w, h: Math.min(nav.h, 1100 - 24) }, 6);
    await setZoom(cdp, "");
    await i18nMod('m.setLanguage("zh-CN", { persist: false }); return 1;');
    await sleep(500);
    // 减少动态：朱笔描画保留、印章盖章即时完成
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await mouseClick(await center('.settings-nav-item[data-tab-id="plugins"]'));
    await cdp.eval(`window.__bnApp.setSettingsTab("appearance")`);
    await sleep(60);
    await mouseClick(await center('.settings-nav-item[data-tab-id="plugins"]'));
    report.desktop.reduce = await cdp.eval(`(() => { const el = document.querySelector('.settings-nav-item.active'); return { matches: matchMedia("(prefers-reduced-motion: reduce)").matches, stroke: getComputedStyle(el, "::before").animationDuration, strokeName: getComputedStyle(el, "::before").animationName, versionTextTransition: getComputedStyle(document.querySelector(".settings-nav-foot-version")).transitionDuration }; })()`);
    await mouseClick(await center(".settings-nav-foot"));
    await sleep(80);
    report.desktop.reduce.sealActive = await cdp.eval(`getComputedStyle(document.querySelector(".settings-nav-seal")).animationDuration`);
    await cdp.send("Emulation.setEmulatedMedia", { features: [] });
    await cdp.eval(`window.__bnApp.setSettingsTab("plugins")`);
    await sleep(300);

    // 页签形态：设置铺进主区页签
    await cdp.eval(`window.__bnApp.closeSettings()`);
    await waitFor(() => cdp.eval(`!document.querySelector("#settings-overlay") && !document.querySelector(".settings-overlay")`), 6000);
    await cdp.eval(`window.__bnApp.openSettingsTab()`);
    await waitFor(() => cdp.eval(`Boolean(document.querySelector(".doc-area .settings-nav"))`), 10000);
    await nextFrames(cdp);
    await sleep(600);
    report.desktop.tabForm = await probe(cdp);
    const area = await cdp.eval(`(() => { const el = document.querySelector(".doc-area"); const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
    await cropToFile(ctx, "tabform-light", { x: area.x, y: area.y, w: Math.min(area.w, 1040), h: Math.min(area.h, 760) }, 0);
    await cdp.eval(`window.__bnApp.closeSettingsTab()`);
  } finally {
    await shutdown(ctx);
  }
}

// ================= 手机壳：导航横排 =================
{
  const ctx = await launch({ width: 390, height: 844, dsf: 2, mobile: true });
  const { cdp } = ctx;
  try {
    await cdp.send("Page.navigate", { url: `${base}/` });
    const ready = await waitFor(() => cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot)"), 60000);
    if (!ready) throw new Error("应用没起来（手机壳）");
    await sleep(1500);
    await cdp.eval(`window.__bnApp.openSettings("plugins")`);
    const navReady = await waitFor(() => cdp.eval(`Boolean(document.querySelector(".settings-nav") && document.querySelector('[data-tab-id="plugin-page:model-center"]'))`), 30000);
    if (!navReady) throw new Error("手机壳：设置导航/插件设置页没出现");
    await settle(cdp, ".settings-dialog");
    await nextFrames(cdp);
    await sleep(500);
    report.mobile.shell = await cdp.eval(`document.documentElement.dataset.shell`);
    report.mobile.probe = await probe(cdp);
    await cropToFile(ctx, "mobile-light", { x: 0, y: 0, w: 390, h: 300 }, 0);
  } finally {
    await shutdown(ctx);
  }
}

console.log(JSON.stringify(report, null, 1));
clearTimeout(watchdog);
process.exit(0);
