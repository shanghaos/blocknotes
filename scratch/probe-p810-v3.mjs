// 三次诊断：完整复刻冒烟 P8.1–P8.10（含前导打字/加粗/标题转换），开启发送级日志
// （window.__sendLogOn）+ Enter 快照（window.__enterProbe），找 P8.10 的孤儿插入来源。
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
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe3-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe3-edge-"));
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
  const doc = await api(appPort, "POST", "/api/docs", {
    notebookId: nb.id, title: "探针文档",
    blocks: [
      { type: "paragraph", content: "首段" },
      { type: "paragraph", content: "章节外的段落" },
    ],
  });
  const base = `http://127.0.0.1:${appPort}`;

  const serverTree = async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    return (d.blocks || []).map((b) => `${b.type}/${b.subtype || ""}[${(b.children || []).map((c) => `${c.id.slice(-7)}:${c.content}`).join(",")}]`);
  };

  await send("Page.navigate", { url: `${base}/m/index.html?t=${Date.now()}#/doc/${doc.id}` });
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="doc-body"]'))`), 20000);
  await sleep(800);
  await evalp(`window.__sendLogOn = true`);
  await evalp(`document.querySelector('[data-slot="doc-edit"]')?.click()`);
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="editor-root"]'))`), 10000);
  await sleep(400);

  const typeInto = (slot, text) => evalp(`(() => {
    const ta = document.querySelector('[data-slot="${slot}"]');
    if (!ta) return "MISSING";
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, ${JSON.stringify(text)});
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    return "ok";
  })()`);
  const clickSlot = (slot) => evalp(`(() => { const el = document.querySelector('[data-slot="${slot}"]'); if (!el) return "MISSING"; el.click(); return "ok"; })()`);
  const keyOn = (slot, key) => evalp(`(() => { const ta = document.querySelector('[data-slot="${slot}"]'); if (!ta) return "MISSING"; ta.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true })); return "ok"; })()`);
  const firstRootPara = async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    return (d.blocks || []).find((b) => b.type === "paragraph").id;
  };

  // P8.3 打字
  let pid = await firstRootPara();
  await clickSlot(`ed-text-${pid}`);
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="kbd-bar"]'))`), 6000);
  console.log(ts(), "P8.3 typeInto:", await typeInto(`ed-ta-${pid}`, "编辑器改写的段落"));
  await waitFor(async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    return (d.blocks || []).some((b) => b.content === "编辑器改写的段落");
  }, 10000, 300);
  console.log(ts(), "P8.3 落盘 ✓");
  // P8.7 加粗
  await clickSlot("kbd-bold");
  await waitFor(async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    return (d.blocks || []).some((b) => b.content === "**编辑器改**");
  }, 10000, 300);
  console.log(ts(), "P8.7 落盘 ✓");
  // P8.8 标题快捷标记
  pid = await firstRootPara();
  await clickSlot(`ed-text-${pid}`);
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="kbd-bar"]'))`), 6000);
  console.log(ts(), "P8.8 typeInto:", await typeInto(`ed-ta-${pid}`, "# 速记转标题"));
  await waitFor(async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    return (d.blocks || []).some((b) => b.type === "heading" && b.subtype === "h1" && b.content === "速记转标题");
  }, 10000, 300);
  console.log(ts(), "P8.8 落盘 ✓");
  // P8.9 待办列表
  const d9 = await api(appPort, "GET", `/api/docs/${doc.id}`);
  const para3 = (d9.blocks || []).find((b) => b.type === "paragraph" && b.content === "章节外的段落");
  await clickSlot(`ed-text-${para3.id}`);
  await waitFor(async () => await evalp(`Boolean(document.querySelector('[data-slot="kbd-bar"]'))`), 6000);
  await clickSlot("kbd-t");
  await waitFor(async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    return (d.blocks || []).some((b) => b.type === "list" && b.subtype === "t" && (b.children || []).some((c) => c.content === "章节外的段落"));
  }, 10000, 300);
  console.log(ts(), "P8.9 落盘 ✓", JSON.stringify(await serverTree()));

  // P8.10 冒烟节奏
  const d10 = await api(appPort, "GET", `/api/docs/${doc.id}`);
  const list10 = (d10.blocks || []).find((b) => b.type === "list" && b.subtype === "t" && (b.children || []).some((c) => ["章节外的段落", "第二项准备", "缩进我"].includes(c.content)));
  const c1 = list10.children[0].id;
  console.log(ts(), "P8.10 typeInto:", await typeInto(`ed-ta-${c1}`, "第二项准备"));
  console.log(ts(), "P8.10 Enter:", await keyOn(`ed-ta-${c1}`, "Enter"));
  let item1 = "";
  const pollA = await waitFor(async () => {
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    const list = (d.blocks || []).find((b) => b.type === "list" && b.subtype === "t" && (b.children || []).some((c) => ["章节外的段落", "第二项准备", "缩进我"].includes(c.content)));
    if (list && (list.children || []).length === 2) { item1 = list.children[1].id; return true; }
    return false;
  }, 10000, 300);
  console.log(ts(), "P8.10 poll2:", pollA, "item1:", item1.slice(-7), JSON.stringify(await serverTree()));
  console.log(ts(), "enterProbe:", JSON.stringify(await evalp(`window.__enterProbe || []`)));
  const taHit = await typeInto(`ed-ta-${item1}`, "缩进我");
  const tIndent = Date.now();
  await clickSlot("kbd-indent");
  let nestedAt = -1;
  let contentAt = -1;
  for (let i = 0; i < 60; i += 1) {
    await sleep(500);
    const d = await api(appPort, "GET", `/api/docs/${doc.id}`);
    const list = (d.blocks || []).find((b) => b.type === "list" && b.subtype === "t");
    const first = (list?.children || [])[0];
    const inner = (first?.children || []).flatMap((c) => (c.type === "list" ? c.children : [c]));
    if (nestedAt < 0 && (first?.children || []).length > 0) nestedAt = Date.now() - tIndent;
    if (contentAt < 0 && inner.some((c) => c.content === "缩进我")) contentAt = Date.now() - tIndent;
    if (nestedAt >= 0 && contentAt >= 0) break;
  }
  console.log(ts(), `P8.10 移动落盘 +${nestedAt}ms，内容落盘 +${contentAt}ms`, JSON.stringify(await serverTree()));
  const deep = await api(appPort, "GET", `/api/docs/${doc.id}`);
  const dl = (deep.blocks || []).find((b) => b.type === "list");
  console.log(ts(), "深树:", JSON.stringify(dl && dl.children.map((c) => ({ id: c.id.slice(-7), content: c.content, kids: (c.children || []).map((g) => ({ id: g.id.slice(-7), content: g.content })) }))));
  const mds = fs.readdirSync(dataDir + "/docs").filter((f) => f.endsWith(".md"));
  for (const f of mds) {
    const s = fs.readFileSync(dataDir + "/docs/" + f, "utf8");
    if (s.includes("探针文档")) console.log(ts(), "MD:", JSON.stringify(s.split("\n").slice(14).filter(Boolean)));
  }
  console.log(ts(), "sendLog:", JSON.stringify(await evalp(`(window.__sendLog || []).slice(-12)`)));
  console.log(ts(), "页面异常:", JSON.stringify(pageErrors.slice(0, 5)));
} finally {
  browser.kill();
  try { server.kill(); } catch { /* 忽略 */ }
  await sleep(300);
  try { spawn("taskkill", ["/F", "/IM", "blocknotes.exe"], { stdio: "ignore" }); } catch { /* 忽略 */ }
}
