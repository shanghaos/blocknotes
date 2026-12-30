// 一次性诊断：复现 P8.9→P8.10（待办列表里打字+Enter+缩进），每步导出
// IndexedDB 出箱队列状态 + 服务端文档，定位「打字 patch 从未落盘」的死点。
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUST_BIN = path.join(ROOT, "bin", "blocknotes.exe");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
async function waitFor(fn, ms = 15000, step = 250) {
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
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-edge-"));
console.log("data:", dataDir, "port:", appPort);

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
  });  const evalp = async (expr) => {
    const res = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error("页面异常：" + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    return res.result?.value;
  };
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, configuration: "mobile", maxTouchPoints: 5 });

  // 造数据
  const nb = await api(appPort, "POST", "/api/notebooks", { name: "探针本", icon: "📗" });
  const doc = await api(appPort, "POST", "/api/docs", { notebookId: nb.id, title: "探针文档", blocks: [{ type: "paragraph", content: "章节外的段落" }] });
  const paraId = doc.blocks.find((b) => b.content === "章节外的段落").id;
  const base = `http://127.0.0.1:${appPort}`;

  const dumpOutbox = `(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open("blocknotes-mobile"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const val = await new Promise((res, rej) => { const t = db.transaction("kv", "readonly"); const rq = t.objectStore("kv").get("outbox"); rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error); });
    return (val || []).map((o) => ({ kind: o.kind, status: o.status, error: o.error || null, blockId: (o.payload && o.payload.blockId) || null, content: (o.payload && o.payload.patch && o.payload.patch.content) ?? (o.payload && o.payload.block && o.payload.block.content) ?? null, tries: o.tries }));
  })()`;
  const dumpServer = async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    const list = (d.blocks || []).find((b) => b.type === "list");
    return { version: d.version, list: list ? list.children.map((c) => ({ id: c.id, content: c.content, updated: c.updated })) : null };
  };
  const dumpDom = `( () => ({
    tas: [...document.querySelectorAll('[data-slot^="ed-ta-"]')].map((el) => el.dataset.slot),
    active: [...document.querySelectorAll('[data-slot^="ed-active-"]')].map((el) => el.dataset.slot),
    kbd: Boolean(document.querySelector('[data-slot="kbd-bar"]')),
  }) )()`;

  // 打开文档 → 编辑态
  await send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${doc.id}` });
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="doc-body"]'))`), 20000);
  await sleep(800);
  await evalp(`document.querySelector('[data-slot="doc-edit"]')?.click()`);
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="editor-root"]'))`), 10000);
  await sleep(400);

  // P8.9：kbd-t 转待办列表
  await evalp(`document.querySelector('[data-slot="ed-text-${paraId}"]')?.click()`);
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="kbd-bar"]'))`), 6000);
  await evalp(`document.querySelector('[data-slot="kbd-t"]')?.click()`);
  await waitFor(async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    return (d.blocks || []).some((b) => b.type === "list" && b.subtype === "t");
  }, 10000, 200);
  await sleep(600);
  const afterT = await dumpServer();
  const childId = afterT.list?.[0]?.id;
  console.log("A 转换后 server:", JSON.stringify(afterT), "childId:", childId);
  console.log("A dom:", JSON.stringify(await evalp(dumpDom)));
  console.log("A outbox:", JSON.stringify(await evalp(dumpOutbox)));

  // 打字
  await evalp(`window.__typeProbeOn = true`);
  const typeInto = (slot, text) => evalp(`(() => {
    const ta = document.querySelector('[data-slot="${slot}"]');
    if (!ta) return "MISSING";
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, ${JSON.stringify(text)});
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    return "ok:" + ta.value;
  })()`);
  console.log("B typeInto:", await typeInto(`ed-ta-${childId}`, "第二项准备"));
  await sleep(150);
  console.log("B dom:", JSON.stringify(await evalp(dumpDom)));
  console.log("B outbox:", JSON.stringify(await evalp(dumpOutbox)));
  console.log("B probe:", JSON.stringify(await evalp(`window.__typeProbe || null`)));
  console.log("B ta.value now:", await evalp(`document.querySelector('[data-slot="ed-ta-${childId}"]')?.value`));
  console.log("B row text:", await evalp(`document.querySelector('[data-slot="ed-text-${childId}"]')?.textContent`));

  // Enter
  await evalp(`(() => { const ta = document.querySelector('[data-slot="ed-ta-${childId}"]'); ta && ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); })()`);
  await sleep(1800);
  const afterEnter = await dumpServer();
  console.log("C Enter 后 server:", JSON.stringify(afterEnter));
  console.log("C outbox:", JSON.stringify(await evalp(dumpOutbox)));
  console.log("C dom:", JSON.stringify(await evalp(dumpDom)));

  // 第二项打字 + 缩进
  const item1 = (afterEnter.list || []).length === 2 ? afterEnter.list[1].id : "";
  console.log("D typeInto item1:", item1, await typeInto(`ed-ta-${item1}`, "缩进我"));
  await sleep(120);
  await evalp(`document.querySelector('[data-slot="kbd-indent"]')?.click()`);
  await sleep(2500);
  console.log("E indent 后 server:", JSON.stringify(await dumpServer()));
  console.log("E outbox:", JSON.stringify(await evalp(dumpOutbox)));
  console.log("页面异常:", JSON.stringify(pageErrors.slice(0, 5)));
} finally {
  browser.kill();
  try { server.kill(); } catch { /* 忽略 */ }
  await sleep(300);
  try { spawn("taskkill", ["/F", "/IM", "blocknotes.exe"], { stdio: "ignore" }); } catch { /* 忽略 */ }
}
