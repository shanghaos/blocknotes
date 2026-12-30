// 一次性验证脚本:rss-reader 亮/暗主题适配抽查(不截图,算计算样式)
// 用法:node scratch/rss-theme-check.mjs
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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-rss-theme-"));
const kernelPort = await freePort();
const kernel = spawn(path.join(process.cwd(), "bin", "blocknotes.exe"), ["serve", "--port", String(kernelPort), "--data", dataDir], { stdio: "ignore" });
const edge = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));
const cdpPort = await freePort();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-rss-theme-"));
const browser = spawn(edge, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });

let failed = 0;
const check = (name, cond, extra = "") => { if (cond) console.log(`  ok ${name}`); else { failed += 1; console.error(`  FAIL ${name} ${extra}`); } };

try {
  check("内核启动", await waitFor(async () => (await fetch(`http://127.0.0.1:${kernelPort}/api/health`)).ok));
  await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`); return (await r.json()).some((t) => t.type === "page"); });
  const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let mid = 0;
  const pending = new Map();
  ws.onmessage = (event) => { const msg = JSON.parse(event.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
  const send = (method, params = {}) => new Promise((resolve) => { const id = ++mid; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
  const evalJs = async (expr) => {
    const res = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || "eval failed");
    return res.result?.result?.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${kernelPort}/` });
  await waitFor(() => evalJs("window.__pluginHost?.status === 'ready'"));
  await waitFor(() => evalJs(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="rss-readerglobal"]'))`));
  await evalJs(`document.querySelector('.sy-dock-rail .dock__item[data-type="rss-readerglobal"]').click()`);
  await waitFor(() => evalJs(`Boolean(document.querySelector('.plugin-tab-view:not(.hidden) .rss-app[data-rss-ready="1"]'))`));

  const sample = `
    (() => {
      const app = document.querySelector('.plugin-tab-view:not(.hidden) .rss-app');
      const reader = app.querySelector('.rss-reader');
      const feedBtn = app.querySelector('.rss-feed');
      const filter = app.querySelector('.rss-filter.active');
      const cs = (el) => { const s = getComputedStyle(el); return s.backgroundColor + " / " + s.color; };
      return {
        theme: document.documentElement.dataset.theme,
        reader: cs(reader), feed: cs(feedBtn), filter: cs(filter),
        radius: getComputedStyle(feedBtn).borderRadius,
      };
    })()`;
  const light = await evalJs(sample);
  await evalJs(`document.documentElement.dataset.theme = 'dark'`);
  await sleep(400);
  const dark = await evalJs(sample);
  await evalJs(`document.documentElement.dataset.theme = 'light'`);

  check("亮色采样到 rss 面板", light && light.reader.includes(" / "), JSON.stringify(light));
  check("暗色下阅读底色改变", light.reader !== dark.reader, `light=${light.reader} dark=${dark.reader}`);
  check("暗色下源列表底色改变", light.feed !== dark.feed, `light=${light.feed} dark=${dark.feed}`);
  check("圆角跟随 --radius 令牌", light.radius === "12px", light.radius);
  console.log(JSON.stringify({ light, dark }, null, 2));
} finally {
  try { browser.kill(); } catch {}
  try { kernel.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
console.log(failed ? `失败 ${failed}` : "主题适配抽查全部通过");
process.exit(failed ? 1 : 0);
