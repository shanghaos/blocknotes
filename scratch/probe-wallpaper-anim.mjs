// 只读诊断探针：把一份 HTML 原样设为动态背景，量「动效到底有没有在跑、看得见多少」。
// 用法：node scratch/probe-wallpaper-anim.mjs <html 路径> [--reduce] [--surface=88] [--headed]
//   --reduce   给无头 Edge 加 --force-prefers-reduced-motion（模拟内置浏览器 / 系统关动画）
// 末尾给 HTML 追加一段探针脚本（经 postMessage 回报），不改动原文件。内核用临时 --data。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const [htmlPath, ...flags] = process.argv.slice(2);
if (!htmlPath) { console.error("用法：node scratch/probe-wallpaper-anim.mjs <html> [--reduce] [--surface=88]"); process.exit(2); }
const REDUCE = flags.includes("--reduce");
const SURFACE_FLAG = flags.find((f) => f.startsWith("--surface=")) || "";
const SURFACE = SURFACE_FLAG ? Number(SURFACE_FLAG.split("=")[1]) : null; // 不带参数 = 用应用默认
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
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
// 区域内两帧差异：变化像素数（任一通道差 > 8）与最大通道差
function diffRegion(a, b, rect) {
  let changed = 0; let max = 0; const total = (rect.x1 - rect.x0) * (rect.y1 - rect.y0);
  for (let y = rect.y0; y < rect.y1; y++) for (let x = rect.x0; x < rect.x1; x++) {
    const p = px(a, x, y); const q = px(b, x, y); const d = Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2]));
    if (d > 8) changed++; if (d > max) max = d;
  }
  return { changed, total, ratio: +(changed / total).toFixed(4), max };
}

// 追加到文档末尾的探针：rAF 计数、reduce 判定、CSS 动画状态、canvas 上半部的 alpha 总量（雪花在动则变）
const PROBE = `<script>
(function () {
  var raf = 0;
  (function tick() { raf += 1; requestAnimationFrame(tick); })();
  var sig = function () {
    var c = document.getElementById('snow'); if (!c) return null;
    try { var d = c.getContext('2d').getImageData(0, 0, c.width, Math.min(c.height, 400)).data; var s = 0; for (var i = 3; i < d.length; i += 4) s += d[i]; return s; } catch (e) { return 'err:' + e.name; }
  };
  var report = function () {
    parent.postMessage({ source: 'bn-wp', kind: 'probe', raf: raf, reduce: matchMedia('(prefers-reduced-motion: reduce)').matches,
      anims: document.getAnimations().map(function (a) { return (a.animationName || a.id || '?') + ':' + a.playState; }),
      sig: sig(), canvas: (function () { var c = document.getElementById('snow'); return c ? [c.width, c.height] : null; })(),
      inner: [innerWidth, innerHeight], visibility: document.visibilityState }, '*');
  };
  window.addEventListener('message', function (e) { if (e.data && e.data.type === 'bn-wp-ping') report(); });
  setTimeout(report, 400);
})();
</script>`;

const original = fs.readFileSync(htmlPath, "utf8");
const html = /<\/body>/i.test(original) ? original.replace(/<\/body>/i, `${PROBE}</body>`) : original + PROBE;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wp-probe-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wp-probe-edge-"));
const shots = fs.mkdtempSync(path.join(os.tmpdir(), "bn-wp-probe-shots-"));
const appPort = await freePort(); const cdpPort = await freePort();
const server = spawn(BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", ...(REDUCE ? ["--force-prefers-reduced-motion"] : []), "about:blank"], { stdio: "ignore" });

try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok, 20000);
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()), 20000);
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl); await cdp.connect();
  await cdp.send("Page.enable"); await cdp.send("Runtime.enable");
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)"), 20000);
  // 先落本机偏好再重载：不透明度在 initWallpaper 读 localStorage
  await cdp.eval(`localStorage.removeItem("bn.wallpaper.surface"); ${SURFACE == null ? "" : `localStorage.setItem("bn.wallpaper.surface", "${SURFACE}");`} window.__bnApp.setTheme("dark"); true`);
  const up = await fetch(`http://127.0.0.1:${appPort}/api/assets/upload?mime=text/html&name=background.html`, { method: "POST", headers: { "content-type": "text/html" }, body: new TextEncoder().encode(original) });
  const saved = await up.json();
  await fetch(`http://127.0.0.1:${appPort}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ background: { assetId: saved.id, name: "background.html" } }) });
  await cdp.eval(`(() => {
    window.__wp = { msgs: [] };
    window.addEventListener("message", (e) => { if (e.data && e.data.source === "bn-wp") window.__wp.msgs.push(e.data); });
    return true;
  })()`);
  // 整页重载：不透明度偏好（localStorage，initWallpaper 读）与内核里的背景一起在启动时生效
  await cdp.send("Page.reload", {});
  await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length) && Boolean(document.querySelector('.app-wallpaper-frame'))"), 20000);
  await cdp.eval(`(() => {
    window.__wp = { msgs: [] };
    window.addEventListener("message", (e) => { if (e.data && e.data.source === "bn-wp") window.__wp.msgs.push(e.data); });
    return true;
  })()`);
  await sleep(500);
  // 把应用挂出的那个 iframe 的 srcdoc 换成「应用版（带 CSP）+ 末尾探针」：同一份文档、同一套沙箱，只多一段上报脚本
  await cdp.eval(`(() => {
    const f = document.querySelector(".app-wallpaper-frame");
    f.setAttribute("srcdoc", f.getAttribute("srcdoc").replace(new RegExp("<" + "/body>", "i"), ${JSON.stringify(PROBE + "</body>")}));
    return true;
  })()`);
  await waitFor(async () => await cdp.eval("window.__wp.msgs.some((m) => m.kind === 'probe')"), 8000);
  const ping = async () => { const n = await cdp.eval("window.__wp.msgs.length"); await cdp.eval(`document.querySelector(".app-wallpaper-frame").contentWindow.postMessage({ type: "bn-wp-ping" }, "*")`); await waitFor(async () => await cdp.eval("window.__wp.msgs.length") > n, 4000, 50); return cdp.eval("window.__wp.msgs.at(-1)"); };
  const shot = async (name) => { const r = await cdp.send("Page.captureScreenshot", { format: "png" }); const buf = Buffer.from(r.result.data, "base64"); fs.writeFileSync(path.join(shots, `${name}.png`), buf); return decodePng(buf); };
  const rects = await cdp.eval(`(() => {
    const rail = document.querySelector(".sy-dock-rail").getBoundingClientRect();
    const paper = document.querySelector(".doc-area").getBoundingClientRect();
    const top = document.querySelector(".topbar").getBoundingClientRect();
    return {
      seam: { x0: Math.ceil(rail.right + 1), x1: Math.floor(rail.right + 4), y0: Math.ceil(rail.top + 20), y1: Math.floor(rail.bottom - 20) },
      paper: { x0: Math.round(paper.right - 230), x1: Math.round(paper.right - 30), y0: Math.round(paper.bottom - 230), y1: Math.round(paper.bottom - 30) },
      bottom: { x0: 60, x1: 1400, y0: Math.round(paper.bottom + 1), y1: Math.round(paper.bottom + 4) },
      top: { x0: Math.round(top.left + 500), x1: Math.round(top.right - 200), y0: Math.round(top.top + 6), y1: Math.round(top.bottom - 6) },
    };
  })()`);
  const host = await cdp.eval(`({ reduce: matchMedia("(prefers-reduced-motion: reduce)").matches, theme: document.documentElement.dataset.theme, surface: document.documentElement.style.getPropertyValue("--wp-surface"), opacity: getComputedStyle(document.querySelector(".doc-area")).backgroundColor })`);
  const a = await ping(); await sleep(700); const b = await ping();
  const s1 = await shot(`${REDUCE ? "reduce" : "normal"}-surface${SURFACE}-a`); await sleep(700); const s2 = await shot(`${REDUCE ? "reduce" : "normal"}-surface${SURFACE}-b`);
  console.log(JSON.stringify({
    mode: REDUCE ? "强制 reduce" : "默认",
    host: host,
    frame: { first: a, second: b, rafDelta: (b?.raf ?? 0) - (a?.raf ?? 0), canvasChanged: b?.sig !== a?.sig },
    diff: { seam: diffRegion(s1, s2, rects.seam), paper: diffRegion(s1, s2, rects.paper), bottomSeam: diffRegion(s1, s2, rects.bottom), topbar: diffRegion(s1, s2, rects.top) },
    rects, shots,
  }, null, 2));
} finally {
  try { browser.kill(); } catch { /* 尽力而为 */ }
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(profile, { recursive: true, force: true });
}
