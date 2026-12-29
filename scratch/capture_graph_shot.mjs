// 以「圆润弧角」图标包 + 浅色主题重拍 README 的知识图谱截图
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const RUST_BIN = path.join(ROOT, "bin", "blocknotes.exe");
const ICON_PACK_DIR = path.join(ROOT, "plugin", "bundled-plugins", "Lucide-icon");
const OUT = path.join(ROOT, "docs", "screenshots", "05-graph.png");
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});
async function waitFor(fn, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(250); }
  return false;
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-graph-shot-"));
const port = await freePort();
const cdpPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir, "--icons-import", ICON_PACK_DIR], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-graph-shot-"));
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1400,900", "about:blank"], { stdio: "ignore" });

try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/api/health`)).ok);
  const r = await fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ uiIconPack: "Lucide-icon" }),
  });
  console.log(`[icons] status=${r.status}`);
  // 造几篇互链示例笔记，让图谱有可读的网络
  const api = async (method, url, body) => (await fetch(`http://127.0.0.1:${port}${url}`, {
    method, headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })).json();
  const nb = await api("POST", "/api/notebooks", { name: "知识网络" });
  const nbId = nb?.id || nb?.notebook?.id;
  const mk = async (title) => (await api("POST", "/api/docs", { notebookId: nbId, title, blocks: [] })).id;
  const put = async (id, blocks) => api("PUT", `/api/docs/${id}/tree`, { blocks });
  const para = (id, content) => ({ id, type: "paragraph", content });
  const docs = {};
  for (const title of ["读书笔记", "项目备忘", "会议记录", "灵感速记", "每日笔记", "架构决策"]) docs[title] = await mk(title);
  await put(docs["读书笔记"], [para("20260101000000-g1a0001", `延伸阅读见 ((${docs["灵感速记"]}))`), para("20260101000000-g1a0002", `相关讨论见 ((${docs["会议记录"]}))`)]);
  await put(docs["项目备忘"], [para("20260101000000-g2a0001", `参见 ((${docs["架构决策"]}))`), para("20260101000000-g2a0002", `今日进度见 ((${docs["每日笔记"]}))`)]);
  await put(docs["会议记录"], [para("20260101000000-g3a0001", `背景来自 ((${docs["项目备忘"]}))`)]);
  await put(docs["灵感速记"], [para("20260101000000-g4a0001", `整理到 ((${docs["读书笔记"]}))`)]);
  await put(docs["架构决策"], [para("20260101000000-g5a0001", `详见 ((${docs["项目备忘"]}))`)]);
  await put(docs["每日笔记"], [para("20260101000000-g6a0001", `参考 ((${docs["会议记录"]}))`)]);
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()));
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evalJs = async (expression) => {
    const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `http://127.0.0.1:${port}/?lang=zh-CN` });
  await waitFor(async () => Boolean(await evalJs("window.__bnApp && window.__bnApp.boot?.docs?.length")));
  await waitFor(async () => Boolean(await evalJs(`document.querySelector('.sy-dock-rail [data-type="knowledge-graphglobal"]')`)));
  await evalJs(`window.__bnApp.openPluginTab('knowledge-graphglobal')`);
  await waitFor(async () => await evalJs(`document.querySelector('.kg-root')?.dataset?.kgReady === '1'`));
  await waitFor(async () => {
    const v = await evalJs(`JSON.parse(document.querySelector('.kg-root')?.dataset?.kgView || 'null')`);
    return v?.nodes?.length > 0;
  }, 30000);
  await sleep(1200);
  const theme = await evalJs(`document.documentElement.dataset.theme`);
  if (theme === "dark") { await evalJs(`window.__bnApp.toggleTheme()`); await sleep(300); }
  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(OUT, Buffer.from(shot.data, "base64"));
  console.log(`[shot] 05-graph.png theme=${await evalJs("document.documentElement.dataset.theme")} nodes=${await evalJs("document.querySelector('.kg-root')?.dataset?.kgNodes")}`);
  ws.close();
} finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  fs.rmSync(dataDir, { recursive: true, force: true });
}
