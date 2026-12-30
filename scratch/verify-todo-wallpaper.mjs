// 端到端验收：空间里是旧版待办（1.9.0）→ 目录出「可更新」→ 更新到新版 → 开壁纸 →
// 量待办页签根容器与纸面是否透出背景（计算样式 + 截图取样）。
// 用法：BLOCKNOTES_RUST_BIN=... node scratch/verify-todo-wallpaper.mjs <旧版待办目录>
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || "bin/blocknotes.exe";
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
async function waitFor(fn, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(250); } return false; }
const call = async (port, method, url, body) => { const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined }); return { status: res.status, data: await res.json().catch(() => null) }; };

// 复用冒烟里的 PNG 解码（取样用）
function decodePng(buffer) {
  let offset = 8, width = 0, height = 0, bpp = 4; const idat = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset), type = buffer.toString("latin1", offset + 4, offset + 8), data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bpp = data[9] === 6 ? 4 : 3; }
    else if (type === "IDAT") idat.push(data); else if (type === "IEND") break;
    offset += 12 + length;
  }
  const stride = width * bpp, raw = zlib.inflateSync(Buffer.concat(idat)), out = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y++) { const filter = raw[pos++]; const line = raw.subarray(pos, pos + stride); pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride), prev = y ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) { const a = x >= bpp ? cur[x - bpp] : 0, b = prev ? prev[x] : 0, c = prev && x >= bpp ? prev[x - bpp] : 0; let v = line[x];
      if (filter === 1) v += a; else if (filter === 2) v += b; else if (filter === 3) v += (a + b) >> 1; else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = v & 255; } }
  return { width, height, bpp, data: out };
}

const oldDir = process.argv[2];
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-todo-wp-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-todo-wp-"));
fs.mkdirSync(path.join(dataDir, "siyuan-plugins"), { recursive: true });
fs.cpSync(oldDir, path.join(dataDir, "siyuan-plugins", "todo"), { recursive: true });
const appPort = await freePort(), cdpPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });
try {
  await waitFor(async () => (await call(appPort, "GET", "/api/health")).status === 200);
  const version = () => JSON.parse(fs.readFileSync(path.join(dataDir, "siyuan-plugins", "todo", "plugin.json"), "utf8")).version;
  const entry = async () => (await call(appPort, "GET", "/api/bazaar/catalog")).data.entries.find((e) => e.name === "todo");
  console.log("更新前：已装", version(), "目录条目", JSON.stringify({ version: (await entry()).version, state: (await entry()).state }));
  const started = await call(appPort, "POST", "/api/bazaar/install", { name: "todo" });
  const jobId = started.data?.id;
  await waitFor(async () => { const job = (await call(appPort, "GET", `/api/bazaar/jobs/${jobId}`)).data; return job?.phase === "done" || job?.phase === "failed"; }, 30000);
  console.log("更新后：已装", version(), "目录条目", JSON.stringify({ version: (await entry()).version, state: (await entry()).state }));

  // 开壁纸：纯蓝背景
  const up = await fetch(`http://127.0.0.1:${appPort}/api/assets/upload?mime=text/html&name=bg.html`, { method: "POST", headers: { "content-type": "text/html" }, body: "<!doctype html><html><body style='margin:0;background:#0000ff'></body></html>" });
  const asset = await up.json();
  await call(appPort, "PUT", "/api/settings", { background: { assetId: asset.id, name: "bg.html" } });

  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()));
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; });
  let mid = 0; const pending = new Map();
  ws.onmessage = (event) => { const msg = JSON.parse(event.data); if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
  const send = (method, params = {}) => new Promise((resolve) => { const id = ++mid; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => { const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.text); return res.result.result.value; };
  await send("Page.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await evaluate(`Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length && window.__pluginHost?.status === "ready")`));
  await waitFor(async () => await evaluate(`document.documentElement.dataset.wallpaper === "on"`), 8000);
  await evaluate(`window.__bnApp.setTheme("dark")`);
  await evaluate(`[...document.querySelectorAll(".sy-dock-rail .dock__item")].find((el) => (el.getAttribute("data-type") || "").startsWith("todo"))?.click()`);
  await waitFor(async () => await evaluate(`Boolean(document.querySelector(".td-app"))`), 8000);
  await sleep(900);
  const style = JSON.parse(await evaluate(`(() => { const td = getComputedStyle(document.querySelector(".td-app")); const cal = getComputedStyle(document.querySelector(".td-calendar")); const doc = getComputedStyle(document.querySelector(".doc-area")); return JSON.stringify({ tdRoot: td.backgroundColor, calendar: cal.backgroundColor, docArea: doc.backgroundColor, paper: getComputedStyle(document.documentElement).getPropertyValue("--surface-paper").trim() }); })()`));
  console.log("计算样式（暗色，壁纸开）", JSON.stringify(style));
  const rect = JSON.parse(await evaluate(`JSON.stringify(document.querySelector(".td-app").getBoundingClientRect())`));
  const shot = decodePng(Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"));
  // 取样：待办页签中部几个点（避开文字）与顶部 2px 缝隙
  const px = (x, y) => { const at = (y * shot.width + x) * shot.bpp; return [shot.data[at], shot.data[at + 1], shot.data[at + 2]]; };
  const samples = {};
  for (const [name, x, y] of [["缝隙", Math.round(rect.x + 200), Math.round(rect.y) - 2], ["待办页签内", Math.round(rect.right - 30), Math.round(rect.y + rect.height - 30)]]) samples[name] = px(x, y);
  console.log("截图取样", JSON.stringify(samples));
  fs.writeFileSync("scratch/shot-todo-wallpaper.png", Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"));
  ws.close();
} finally {
  browser.kill(); server.kill(); await sleep(400);
  for (const dir of [dataDir, profile]) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}
