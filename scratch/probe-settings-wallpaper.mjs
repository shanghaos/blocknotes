// 只读诊断探针：壁纸开着时，设置页签 / 设置浮层的各表面透不透、透出多少壁纸。
// 用法：node scratch/probe-settings-wallpaper.mjs [light|dark]
// 「透出多少」的量法不改设置：同一画面下把壁纸框架的 srcdoc 换成纯品红、再换成纯青，
// 各截一帧。同一像素两帧之差 / 255 = 壁纸在该处可见的份额（= 1 − 压在上面的总不透明度），
// 不依赖对任何一层颜色的假设。内核用临时 --data。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const THEME = process.argv[2] === "light" ? "light" : "dark";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(ROOT, "rust", "target", "release", "blocknotes.exe");
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.unref(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
async function waitFor(fn, ms = 20000, step = 200) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch { /* 重试 */ } await sleep(step); } return false; }

class Cdp {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((ok, no) => { this.ws.onopen = ok; this.ws.onerror = no; });
    this.ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); } };
    this.ws.onclose = () => { for (const p of this.pending.values()) p({ error: { message: "closed" } }); this.pending.clear(); };
  }
  send(method, params = {}) { return new Promise((ok) => { const id = ++this.id; this.pending.set(id, ok); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text); return r.result?.result?.value; }
}

// 8 位非隔行 PNG 解码（同 smoke_wallpaper_ui）
function decodePng(buffer) {
  let off = 8; let w = 0; let h = 0; let bpp = 4; const idat = [];
  while (off < buffer.length) {
    const len = buffer.readUInt32BE(off); const type = buffer.toString("latin1", off + 4, off + 8); const data = buffer.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bpp = data[9] === 6 ? 4 : 3; }
    else if (type === "IDAT") idat.push(data); else if (type === "IEND") break;
    off += 12 + len;
  }
  const stride = w * bpp; const raw = zlib.inflateSync(Buffer.concat(idat)); const out = Buffer.alloc(h * stride); let pos = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[pos++]; const line = raw.subarray(pos, pos + stride); pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride); const prev = y ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0; const b = prev ? prev[x] : 0; const c = prev && x >= bpp ? prev[x - bpp] : 0; let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = v & 255;
    }
  }
  return { width: w, height: h, bpp, data: out };
}
const px = (img, x, y) => { const at = (y * img.width + x) * img.bpp; return [img.data[at], img.data[at + 1], img.data[at + 2]]; };

// 页面内：取各表面计算样式 + 找采样点（按「该点最上层涂了底色的元素」归类）
const PAGE_PROBE = (scopeSel, sels) => `(() => {
  const scope = document.querySelector(${JSON.stringify(scopeSel)});
  if (!scope) return { missing: ${JSON.stringify(scopeSel)} };
  const alpha = (bg) => {
    if (!bg || bg === 'transparent') return 0;
    const m = /^color\\(srgb [^/]+\\/ ([\\d.]+)\\)$/.exec(bg) || /^rgba\\([\\d.]+, [\\d.]+, [\\d.]+, ([\\d.]+)\\)$/.exec(bg);
    return m ? Number(m[1]) : 1;
  };
  const cls = (el) => (typeof el.className === 'string' && el.className ? el.className.split(/\\s+/).slice(0, 2).join('.') : el.tagName.toLowerCase());
  const style = (sel) => {
    const el = scope.matches(sel) ? scope : scope.querySelector(sel);
    if (!el || !el.getClientRects().length) return null;
    const r = el.getBoundingClientRect();
    return { sel, bg: getComputedStyle(el).backgroundColor, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] };
  };
  // 实色底清单：范围内自己涂了不透明底色的元素（按类名 + 取值归并）
  const opaque = new Map(); let translucent = 0;
  for (const el of scope.querySelectorAll('*')) {
    if (!el.getClientRects().length) continue;
    const bg = getComputedStyle(el).backgroundColor; const a = alpha(bg);
    if (a === 0) continue;
    if (a < 0.999) { translucent += 1; continue; }
    const key = cls(el) + ' ' + bg; opaque.set(key, (opaque.get(key) || 0) + 1);
  }
  // 采样点：在范围内按 8px 网格扫，记下每个「最上层涂底元素」的前几个点
  const topPainted = (x, y) => { for (const el of document.elementsFromPoint(x, y)) { if (!scope.contains(el)) break; if (alpha(getComputedStyle(el).backgroundColor) > 0) return el; } return null; };
  const rect = scope.getBoundingClientRect(); const points = new Map();
  for (let y = rect.top + 6; y < rect.bottom - 6; y += 8) for (let x = rect.left + 6; x < rect.right - 6; x += 8) {
    const el = topPainted(x, y); if (!el) continue;
    const key = cls(el); const list = points.get(key) || []; if (list.length >= 4) continue;
    list.push([Math.round(x), Math.round(y)]); points.set(key, list);
  }
  // 对照点：dock 轨与左栏之间的 4px 缝 = 壁纸本体（核对这个量法在该机上是否给出 1.0）
  const rail = document.querySelector('.sy-dock-rail');
  if (rail) { const rr = rail.getBoundingClientRect(); points.set('seam', [[Math.round(rr.right + 2), Math.round(rr.top + 60)]]); }
  const surfaceAlpha = getComputedStyle(document.documentElement).getPropertyValue('--wp-surface').trim();
  return { styles: ${JSON.stringify(sels)}.map(style).filter(Boolean), opaque: [...opaque].sort((a, b) => b[1] - a[1]).map(([k, n]) => n + 'x ' + k), translucent, points: Object.fromEntries(points), surfaceAlpha };
})()`;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wp-set-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wp-set-edge-"));
const shots = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wp-set-shots-"));
const appPort = await freePort(); const cdpPort = await freePort();
const server = spawn(BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });

try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok, 20000);
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()), 20000);
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl); await cdp.connect();
  await cdp.send("Page.enable"); await cdp.send("Runtime.enable");
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)"), 20000);
  await cdp.eval(`window.__bnApp.setTheme(${JSON.stringify(THEME)}); true`);
  // NOWP=1：不设壁纸，只量计算样式——改前改后各跑一遍，逐项相等即「壁纸关时不变」
  if (process.env.NOWP !== "1") {
  const up = await fetch(`http://127.0.0.1:${appPort}/api/assets/upload?mime=text/html&name=wp.html`, { method: "POST", headers: { "content-type": "text/html" }, body: "<!doctype html><body style=\"margin:0;background:#ff00ff\">" });
  const saved = await up.json();
  await fetch(`http://127.0.0.1:${appPort}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ background: { assetId: saved.id, name: "wp.html" } }) });
  await cdp.send("Page.reload", {});
  await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length) && Boolean(document.querySelector('.app-wallpaper-frame'))"), 20000);
  await sleep(800);
  }

  // 两种壁纸色各截一帧：同一画面下只有壁纸变了，两帧之差即壁纸份额
  const shot = async (color) => {
    await cdp.eval(`(() => { const f = document.querySelector('.app-wallpaper-frame'); f.setAttribute('srcdoc', '<!doctype html><body style="margin:0;background:${color}">'); return true; })()`);
    await sleep(500);
    const r = await cdp.send("Page.captureScreenshot", { format: "png" });
    const buf = Buffer.from(r.result.data, "base64");
    fs.writeFileSync(path.join(shots, `${color.slice(1)}.png`), buf);
    return decodePng(buf);
  };
  const shares = (a, b, points) => Object.fromEntries(Object.entries(points || {}).map(([key, list]) => {
    const vals = list.filter(([x, y]) => x >= 0 && y >= 0 && x < a.width && y < a.height).map(([x, y]) => {
      const p = px(a, x, y); const q = px(b, x, y);
      return (Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2])) / 3 / 255;
    });
    return [key, vals.length ? +(vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(3) : null];
  }));
  const measure = async (label, scopeSel, sels) => {
    const info = await cdp.eval(PAGE_PROBE(scopeSel, sels));
    if (info.missing) return { label, missing: info.missing };
    if (process.env.NOWP === "1") return { label, styles: info.styles, opaquePaints: info.opaque, translucentCount: info.translucent };
    const a = await shot("#ff00ff"); const b = await shot("#00ffff");
    // seam（dock 轨旁的缝）= 壁纸本体，拿它把份额归一到 0–1：无头截图的色域不是 sRGB，原始差值偏小
    const raw = shares(a, b, info.points); const k = raw.seam || 1;
    const norm = Object.fromEntries(Object.entries(raw).map(([key, v]) => [key, v == null ? null : +(v / k).toFixed(3)]));
    return { label, styles: info.styles, opaquePaints: info.opaque, translucentCount: info.translucent, wallpaperShare: norm, seamRaw: raw.seam, viewport: [a.width, a.height] };
  };

  const out = { theme: THEME, shell: await cdp.eval("document.documentElement.dataset.shell + ' wallpaper=' + document.documentElement.dataset.wallpaper + ' surface=' + document.documentElement.style.getPropertyValue('--wp-surface')") };
  // 参照：文档页签的纸面
  out.paper = await measure("文档页签（参照）", ".doc-area", [".doc-area"]);
  // 设置页签（桌面端默认形态）；SETTINGS_TAB=<子页签 id> 可换页（如 plugins）
  const TAB = process.env.SETTINGS_TAB || "appearance";
  await cdp.eval(`window.__bnApp.openSettings(${JSON.stringify(TAB)}); true`);
  await waitFor(async () => await cdp.eval("Boolean(document.querySelector('.doc-area.is-settings-view .settings-surface .settings-card'))"), process.env.SETTINGS_TAB ? 1500 : 10000);
  await sleep(900);
  out.settingsTab = await measure("设置页签", ".doc-area.is-settings-view", [".doc-area", ".settings-surface", ".settings-nav", ".settings-main", ".settings-head", ".settings-content", ".settings-card"]);
  // 设置浮层
  await cdp.eval("window.__bnApp.openSettingsDialog('appearance'); true");
  await waitFor(async () => await cdp.eval("Boolean(document.querySelector('#settings-overlay .settings-dialog .settings-surface'))"), 10000);
  await sleep(900);
  out.settingsDialog = await measure("设置浮层", "#settings-overlay", [".settings-overlay", ".settings-dialog", ".settings-surface", ".settings-nav", ".settings-main", ".settings-head", ".settings-card"]);
  out.shots = shots;
  console.log(JSON.stringify(out, null, 2));
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(profile, { recursive: true, force: true });
}
