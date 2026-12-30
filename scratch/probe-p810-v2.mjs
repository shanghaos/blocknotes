// 二次诊断：完全复刻冒烟 P8.9→P8.10 的节奏（typeInto 后立刻 Enter、300ms 服务端轮询），
// 导出 Enter 处理器的计算快照（window.__enterProbe）+ 出箱队列 + 服务端状态与时间戳。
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
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe2-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe2-edge-"));
console.log(ts(), "data:", dataDir, "port:", appPort);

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

  const nb = await api(appPort, "POST", "/api/notebooks", { name: "探针本", icon: "📗" });
  const doc = await api(appPort, "POST", "/api/docs", { notebookId: nb.id, title: "探针文档", blocks: [{ type: "paragraph", content: "章节外的段落" }] });
  const paraId = doc.blocks.find((b) => b.content === "章节外的段落").id;
  const base = `http://127.0.0.1:${appPort}`;

  const dumpOutbox = `(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open("blocknotes-mobile"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const val = await new Promise((res, rej) => { const t = db.transaction("kv", "readonly"); const rq = t.objectStore("kv").get("outbox"); rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error); });
    return (val || []).map((o) => ({ kind: o.kind, status: o.status, error: o.error || null, blockId: (o.payload && o.payload.blockId) || null, parentId: (o.payload && o.payload.parentId) || null, index: (o.payload && o.payload.index) ?? null, patchContent: (o.payload && o.payload.patch && o.payload.patch.content) ?? null, tries: o.tries }));
  })()`;
  const serverList = async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    const list = (d.blocks || []).find((b) => b.type === "list");
    return list ? list.children.map((c) => `${c.id.slice(-7)}:${c.content}`) : null;
  };

  await send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${doc.id}` });
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="doc-body"]'))`), 20000);
  await sleep(800);
  await evalp(`document.querySelector('[data-slot="doc-edit"]')?.click()`);
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="editor-root"]'))`), 10000);
  await sleep(400);

  // P8.9：kbd-t
  await evalp(`document.querySelector('[data-slot="ed-text-${paraId}"]')?.click()`);
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="kbd-bar"]'))`), 6000);
  await evalp(`document.querySelector('[data-slot="kbd-t"]')?.click()`);
  const listOk = await waitFor(async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    return (d.blocks || []).some((b) => b.type === "list" && b.subtype === "t");
  }, 10000, 300);
  console.log(ts(), "A kbd-t server:", listOk, JSON.stringify(await serverList()));

  // 冒烟节奏：取服务端 childId → typeInto → 立刻 Enter → 300ms 轮询
  const d2 = await api(appPort, "GET", `/api/docs/${doc.id}`);
  const childId = d2.blocks.find((b) => b.type === "list").children[0].id;
  const typeInto = (slot, text) => evalp(`(() => {
    const ta = document.querySelector('[data-slot="${slot}"]');
    if (!ta) return "MISSING";
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, ${JSON.stringify(text)});
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    return "ok:" + ta.value;
  })()`);
  console.log(ts(), "B typeInto:", await typeInto(`ed-ta-${childId}`, "第二项准备"));
  await evalp(`(() => { const ta = document.querySelector('[data-slot="ed-ta-${childId}"]'); ta && ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); })()`);
  console.log(ts(), "B Enter 派发完");
  let item1Id = "";
  const pollOk = await waitFor(async () => {
    const list = await serverList();
    if (list && list.length === 2) { item1Id = list[1].split(":")[0]; return true; }
    return false;
  }, 10000, 300);
  console.log(ts(), "C poll2:", pollOk, "item1:", item1Id, JSON.stringify(await serverList()));
  console.log(ts(), "C enterProbe:", JSON.stringify(await evalp(`window.__enterProbe || []`)));
  console.log(ts(), "C outbox:", JSON.stringify(await evalp(dumpOutbox)));

  // 冒烟后半段：typeInto item1 → kbd-indent → 轮询嵌套
  const taHit = await typeInto(`ed-ta-${item1Id}`, "缩进我");
  await evalp(`document.querySelector('[data-slot="kbd-indent"]')?.click()`);
  const nestOk = await waitFor(async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    const list = (d.blocks || []).find((b) => b.type === "list" && b.subtype === "t");
    return list && (list.children[0].children || []).some((c) => c.content === "缩进我");
  }, 10000, 300);
  console.log(ts(), "D nest:", nestOk, JSON.stringify(await serverList()));
  console.log(ts(), "D outbox:", JSON.stringify(await evalp(dumpOutbox)));
  console.log(ts(), "页面异常:", JSON.stringify(pageErrors.slice(0, 5)));
} finally {
  browser.kill();
  try { server.kill(); } catch { /* 忽略 */ }
  await sleep(300);
  try { spawn("taskkill", ["/F", "/IM", "blocknotes.exe"], { stdio: "ignore" }); } catch { /* 忽略 */ }
}
