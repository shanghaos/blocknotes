// 插件文档类型端到端冒烟（M2 验收，设计 §3.5 / §4）：
// 未知 kind 归一保留（normalize_kind）、GET/PUT /api/docs/:id/data 乐观锁、
// 检索命中 text 投影、导出围栏、页面分发（组件挂载与 onChange 保存）、
// 卸载插件后占位且数据不丢、迁移与快照覆盖 plugin-docs/、启用恢复。
// 用法：node smoke/smoke_plugin_doc_kind.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

const PLUGIN_NAME = "kanban-kit";

let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) {
    passed += 1;
    console.log(`  ok ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name} ${extra}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

async function api(port, method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.mid = 0;
    this.pending = new Map();
    this.events = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      } else if (msg.method) {
        this.events.push(msg);
      }
    };
  }

  send(method, params = {}) {
    return new Promise((resolve) => {
      const id = ++this.mid;
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) {
      throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text || "eval failed");
    }
    return res.result?.result?.value;
  }
}

// ---------- 夹具插件：注册 docKind kanban ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-pdk-"));
const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bn-pdk-spaces-"));
const pluginsDir = path.join(dataDir, "siyuan-plugins");
const fixtureDir = path.join(pluginsDir, PLUGIN_NAME);
fs.mkdirSync(fixtureDir, { recursive: true });
fs.writeFileSync(path.join(fixtureDir, "plugin.json"), JSON.stringify({
  name: PLUGIN_NAME,
  displayName: { default: "Kanban Kit", zh_CN: "看板套件" },
  version: "1.0.0",
  api: "blocknotes",
  engines: { blocknotes: ">=0.2.0" },
  main: "index.js",
  capabilities: ["notes:read", "notes:write"],
  frontends: ["all"],
  backends: ["all"],
}));
fs.writeFileSync(path.join(fixtureDir, "index.js"), `
import { definePlugin } from "blocknotes";
import { createElement } from "react";

export default definePlugin({
  activate(ctx) {
    window.__kanbanState = { registered: true, saved: 0 };
    ctx.docKinds.register({
      kind: "kanban",
      label: "看板",
      icon: "🗂",
      defaultTitle: "无标题看板",
      createData: () => ({ cards: [] }),
      plainText: (data) => (data.cards || []).join(" "),
      component: ({ doc, data, readonly, onChange }) => createElement("div", { className: "kanban-view" },
        createElement("div", { className: "kanban-doc-title" }, String(doc?.title || "")),
        ...(data.cards || []).map((card, i) =>
          createElement("div", { className: "kanban-card", key: \`\${i}:\${card}\`, "data-card": card }, String(card))),
        readonly ? null : createElement("button", {
          className: "kanban-add",
          onClick: () => { window.__kanbanState.saved += 1; onChange({ cards: [...(data.cards || []), \`卡片\${(data.cards || []).length + 1}\`] }); },
        }, "加卡片"),
      ),
    });
    return () => { window.__kanbanState.registered = false; };
  },
});
`);
fs.mkdirSync(path.join(fixtureDir, "i18n"), { recursive: true });
fs.writeFileSync(path.join(fixtureDir, "i18n", "zh_CN.json"), JSON.stringify({ "看板": "看板" }));

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge，跳过插件文档类型冒烟");
  process.exit(0);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-pdk-"));
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=1500,950",
  "about:blank",
], { stdio: "ignore" });

try {
  let targets = null;
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    targets = await res.json();
    return Array.isArray(targets);
  }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  const errors = [];
  const drainErrors = () => {
    for (const event of cdp.events) {
      if (event.method === "Runtime.exceptionThrown") {
        errors.push(event.params.exceptionDetails?.exception?.description || "exception");
      }
    }
    cdp.events.length = 0;
  };

  // ---------- P1 后端：kind 归一保留 + data 端点 + 检索 + 围栏 ----------
  console.log("[P1] REST：kind 保留与数据面");
  let r = await api(appPort, "GET", "/api/bootstrap");
  const nb = r.data.notebooks[0];
  r = await api(appPort, "POST", "/api/docs", { notebookId: nb.id, kind: "kanban", title: "冒烟看板" });
  const docId = r.data?.id;
  check("创建插件类型文档 kind=kanban", r.status === 201 && r.data.kind === "kanban", JSON.stringify(r.data));
  r = await api(appPort, "GET", `/api/docs/${docId}`);
  check("读取附带 pluginData", Boolean(r.data.pluginData) && r.data.pluginData.version === 1, JSON.stringify(r.data.pluginData));
  r = await api(appPort, "PUT", `/api/docs/${docId}/data`, { data: { cards: ["todo", "done"] }, text: "todo done" });
  check("PUT data 写入 v2", r.status === 200 && r.data.result?.version === 2, JSON.stringify(r.data));
  r = await api(appPort, "PUT", `/api/docs/${docId}/data`, { expectedVersion: 1, data: { cards: [] }, text: "" });
  check("旧版本乐观锁 409", r.status === 409 && r.data.error?.code === "VERSION_CONFLICT", JSON.stringify(r.data));
  r = await api(appPort, "GET", `/api/docs/${docId}/data`);
  check("GET data 回读", r.data.version === 2 && r.data.data?.cards?.join(",") === "todo,done" && r.data.text === "todo done", JSON.stringify(r.data));
  r = await api(appPort, "PATCH", `/api/docs/${docId}`, { title: "改名后的看板" });
  r = await api(appPort, "GET", `/api/docs/${docId}`);
  check("改名后 kind 保留", r.data.kind === "kanban", String(r.data.kind));
  r = await api(appPort, "GET", `/api/search?q=todo`);
  const hit = (r.data.results || []).flatMap((d) => d.hits || []).find((h) => h.type === "pluginData" && h.blockId === docId);
  check("检索命中 text 投影", Boolean(hit), JSON.stringify(r.data.results?.slice(0, 2)));
  const exported = await (await fetch(`http://127.0.0.1:${appPort}/api/docs/${docId}/export.md`)).text();
  check("导出含数据围栏", exported.includes("blocknotes-plugin-data") && exported.includes('"cards"'), exported.slice(0, 200));
  const sidecarPath = path.join(dataDir, "plugin-docs", `${docId}.json`);
  check("sidecar 落盘 plugin-docs/", fs.existsSync(sidecarPath));
  const sidecar = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
  check("sidecar 含 kind 与 text", sidecar.kind === "kanban" && sidecar.text === "todo done", JSON.stringify(sidecar));

  // 未知但合规的 kind（无插件提供）：原样保留
  r = await api(appPort, "POST", "/api/docs", { notebookId: nb.id, kind: "flowz", title: "无主流文档" });
  const orphanId = r.data?.id;
  check("未知合规 kind 原样保留", r.status === 201 && r.data.kind === "flowz", JSON.stringify(r.data));
  // 不合规 kind 落回 doc
  r = await api(appPort, "POST", "/api/docs", { notebookId: nb.id, kind: "Bad Kind", title: "不合规" });
  check("不合规 kind 落回 doc", r.status === 201 && r.data.kind === "doc", JSON.stringify(r.data));

  // ---------- P2 页面：分发、组件挂载与保存 ----------
  console.log("[P2] 页面分发与保存");
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)`), 20000);
  await waitFor(async () => await cdp.eval(`window.__kanbanState?.registered === true`), 15000);
  check("插件激活并登记 docKind", await cdp.eval(`window.__kanbanState?.registered === true`));
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docId)})`);
  const viewReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".kanban-view"))`), 15000);
  check("打开插件类型文档挂载组件", viewReady);
  const cardsShown = await cdp.eval(`[...document.querySelectorAll(".kanban-card")].map((el) => el.dataset.card).join(",")`);
  check("sidecar 数据进组件", cardsShown === "todo,done", cardsShown);
  check("标题占位来自注册表", await cdp.eval(`document.getElementById("doc-title")?.value`) === "改名后的看板");
  check("编辑器主区隐藏（editorHidden）", await cdp.eval(`document.getElementById("editor-container")?.classList.contains("hidden")`));
  // 新建入口遍历注册表：顶栏出现看板按钮
  check("顶栏出现插件类型新建按钮", await cdp.eval(`Boolean(document.getElementById("btn-new-kanban"))`));
  await cdp.eval(`document.querySelector(".kanban-add")?.click()`);
  const saved = await waitFor(async () => (await api(appPort, "GET", `/api/docs/${docId}/data`)).data.version >= 3, 10000);
  check("onChange 防抖保存到 sidecar", saved);
  const dataNow = (await api(appPort, "GET", `/api/docs/${docId}/data`)).data;
  check("保存内容正确", dataNow.data?.cards?.join(",") === "todo,done,卡片3", JSON.stringify(dataNow.data));
  check("doc:saved 事件到达插件", await cdp.eval(`window.__kanbanState.saved >= 1`));
  drainErrors();

  // ---------- P3 卸载后占位与数据保留 ----------
  console.log("[P3] 卸载后占位");
  await api(appPort, "PATCH", `/api/siyuan/plugins/${PLUGIN_NAME}`, { enabled: false });
  await cdp.eval(`window.__pluginHost.reload()`);
  await waitFor(async () => await cdp.eval(`window.__kanbanState?.registered === false`), 15000);
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docId)})`);
  const placeholder = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".plugin-doc-placeholder"))`), 15000);
  check("卸载后显示占位", placeholder);
  await cdp.eval(`document.querySelector(".plugin-doc-raw-btn")?.click()`);
  check("占位可查看原始数据", await cdp.eval(`Boolean(document.querySelector(".plugin-doc-raw-pre"))`) && (await cdp.eval(`document.querySelector(".plugin-doc-raw-pre")?.textContent`)).includes("todo"));
  r = await api(appPort, "GET", `/api/docs/${docId}/data`);
  check("卸载不丢数据", r.data.data?.cards?.length === 3, JSON.stringify(r.data));
  // 另一个未注册 kind：同样占位
  await api(appPort, "PUT", `/api/docs/${orphanId}/data`, { data: { node: "x" }, text: "orphan" });
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(orphanId)})`);
  check("未知 kind 同样占位", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".plugin-doc-placeholder"))`), 10000));
  drainErrors();

  // ---------- P4 迁移与快照覆盖 ----------
  console.log("[P4] 迁移与快照");
  r = await api(appPort, "POST", "/api/snapshots", { memo: "plugin-doc snapshot" });
  const snapId = r.data?.id;
  const snapIndex = JSON.parse(fs.readFileSync(path.join(dataDir, "snapshots", "index", `${snapId}.json`), "utf8"));
  check("快照收录 plugin-docs/", (snapIndex.files || []).some((f) => f.path === `plugin-docs/${docId}.json`), JSON.stringify((snapIndex.files || []).slice(0, 6)));
  const spacePath = path.join(customRoot, "pdk-space");
  r = await api(appPort, "POST", "/api/spaces", { name: "看板空间", path: spacePath });
  const spaceId = r.data.space.id;
  r = await api(appPort, "POST", "/api/spaces/migrate", { fromId: "default", toId: spaceId, mode: "copy" });
  check("迁移复制成功", r.status === 200 && r.data.migrated === true, JSON.stringify(r.data));
  check("迁移带走 plugin-docs/", fs.existsSync(path.join(spacePath, "plugin-docs", `${docId}.json`)), spacePath);
  // 恢复：改数据后恢复快照，数据回到快照时点
  await api(appPort, "PUT", `/api/docs/${docId}/data`, { expectedVersion: 3, data: { cards: [" wiped"] }, text: "wiped" });
  r = await api(appPort, "POST", `/api/snapshots/${snapId}/restore`);
  check("快照恢复成功", r.status === 200, JSON.stringify(r.data));
  await waitFor(async () => (await api(appPort, "GET", `/api/docs/${docId}/data`)).data.data?.cards?.join(",") === "todo,done,卡片3", 15000);
  r = await api(appPort, "GET", `/api/docs/${docId}/data`);
  check("恢复后数据回到快照时点", r.data.data?.cards?.join(",") === "todo,done,卡片3", JSON.stringify(r.data));

  // ---------- P5 重新启用恢复 ----------
  console.log("[P5] 启用恢复");
  await api(appPort, "PATCH", `/api/siyuan/plugins/${PLUGIN_NAME}`, { enabled: true });
  await cdp.eval(`window.__pluginHost.reload()`);
  await waitFor(async () => await cdp.eval(`window.__kanbanState?.registered === true`), 15000);
  await cdp.eval(`window.__bnApp.openDoc(${JSON.stringify(docId)})`);
  check("重装后组件恢复", await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".kanban-view"))`), 15000));
  check("恢复后数据完整", (await cdp.eval(`[...document.querySelectorAll(".kanban-card")].length`)) === 3);
  drainErrors();
  check("全程零页面异常", errors.length === 0, errors.join(" | "));
} finally {
  browser.kill();
  server.kill();
}

console.log(`\n插件文档类型冒烟：${passed} 通过，${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
