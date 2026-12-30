// 一次性诊断 P8.15：`((` 块引用补全的完整冒烟节奏，导出 flush 日志 + 服务端落盘时刻。
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUST_BIN = path.join(ROOT, "bin", "blocknotes.exe");
const t0 = Date.now();
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(2)}s`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
async function waitFor(fn, ms = 15000, step = 300) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(step);
  }
  return false;
}
async function api(port, method, p, body) {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${p}`, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data?.error?.code === "WORKSPACE_BUSY") { await sleep(250); continue; }
      return data;
    } catch { await sleep(250); }
  }
  throw new Error("api 失败 " + p);
}

const appPort = await freePort();
const cdpPort = await freePort();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-ref4-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-ref4-edge-"));
console.log(ts(), "port:", appPort);

const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore", cwd: ROOT });
const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=500,900", "about:blank",
], { stdio: "ignore" });

try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok);
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
  const ws = targets.find((t) => t.type === "page");
  const cdp = new WebSocket(ws.webSocketDebuggerUrl);
  await new Promise((res, rej) => { cdp.addEventListener("open", res); cdp.addEventListener("error", rej); });
  let mid = 0; const pending = new Map(); const pageErrors = [];
  cdp.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); }
    else if (msg.method === "Runtime.exceptionThrown") pageErrors.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++mid; pending.set(id, { resolve, reject });
    cdp.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error("cdp 超时 " + method)); } }, 30000);
  });
  const evalp = async (expr) => {
    const res = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error("页面异常：" + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    return res.result?.value;
  };
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, configuration: "mobile", maxTouchPoints: 5 });

  const nb = await api(appPort, "POST", "/api/notebooks", { name: "引用本", icon: "📗" });
  const refTarget = await api(appPort, "POST", "/api/docs", { notebookId: nb.id, title: "引用目标", blocks: [{ type: "paragraph", content: "被引用的段落" }] });
  const refBlockId = refTarget.blocks[0].id;
  const doc = await api(appPort, "POST", "/api/docs", { notebookId: nb.id, title: "宿主文档", blocks: [{ type: "paragraph", content: "首段" }] });
  const base = `http://127.0.0.1:${appPort}`;

  await send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${doc.id}` });
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="doc-body"]'))`), 20000);
  await sleep(800);
  await evalp(`window.__sendLogOn = true`);
  await evalp(`document.querySelector('[data-slot="doc-edit"]')?.click()`);
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="editor-root"]'))`), 10000);
  await sleep(400);

  const paraId = doc.blocks[0].id;
  await evalp(`document.querySelector('[data-slot="ed-text-${paraId}"]')?.click()`);
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="ed-active-${paraId}"]'))`), 6000);
  // 打入「见 ((」
  await evalp(`(() => {
    const ta = document.querySelector('[data-slot="ed-ta-${paraId}"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, "见 ((");
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const pickerOk = await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="ref-picker"]'))`), 8000);
  console.log(ts(), "picker:", pickerOk);
  await evalp(`(() => {
    const input = document.querySelector('[data-slot="ref-search"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "引用目标");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const hitOk = await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="ref-hit-${refTarget.id}"]'))`), 8000);
  console.log(ts(), "ref-hit(docId):", hitOk);
  await evalp(`document.querySelector('[data-slot="ref-hit-${refTarget.id}"]')?.click()`);
  await waitFor(async () => await evalp(`!document.querySelector('[data-slot="ref-picker"]')`), 8000);
  console.log(ts(), "ta.value:", JSON.stringify(await evalp(`document.querySelector('[data-slot="ed-ta-${paraId}"]')?.value`)));
  // 服务端轮询 15s
  let landedAt = -1;
  const tRef = Date.now();
  for (let i = 0; i < 30; i += 1) {
    await sleep(500);
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    if (String(d.blocks?.[0]?.content || "").includes("((" + refTarget.id)) { landedAt = Date.now() - tRef; break; }
  }
  console.log(ts(), `服务端落盘 +${landedAt}ms`);
  const d2 = await api(appPort, "GET", `/api/docs/${doc.id}`);
  console.log(ts(), "服务端内容:", JSON.stringify(d2.blocks?.[0]?.content));
  console.log(ts(), "flushLog:", JSON.stringify(await evalp(`(window.__sendLog || []).slice(-10)`)));
  console.log(ts(), "页面异常:", JSON.stringify(pageErrors.slice(0, 5)));
} finally {
  browser.kill();
  try { server.kill(); } catch { /* 忽略 */ }
  await sleep(300);
  try { spawn("taskkill", ["/F", "/IM", "blocknotes.exe"], { stdio: "ignore" }); } catch { /* 忽略 */ }
}
