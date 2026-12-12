// 链接图谱冒烟（知识图谱插件设计 §4.1）：
//   [A] 接口段：/api/graph 的形状、解析、focus/depth/direction、截断、确定性、
//       出链端点的文档级目标、扩展目录的 graph 路由族。
//   [B] 加密段：锁定后不出链、指向其内部块的引用进 unresolved、解锁恢复。
//   [C] 页签段（无头 Edge）：新空间默认装了 knowledge-graph 且启用；dock 入口开页签；
//       数据通路（kgNodes 与 /api/graph 一致）；布局落定（kgView）；点选/双击打开；
//       详情条邻居与两篇文档间的引用；块级下钻；vault:changed 触发重拉；
//       减少动画下帧计数不再增长；停用插件页签与入口消失、重新启用恢复。
// 用法：node smoke/smoke_graph.mjs（需先构建内核，见 BLOCKNOTES_RUST_BIN）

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

async function waitFor(fn, timeoutMs = 20000, interval = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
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

// 写操作对 WORKSPACE_BUSY 重试：启动收尾（services reconcile 等）有短暂争用窗口
async function callRetry(port, method, urlPath, body, { tries = 40, interval = 250 } = {}) {
  let last = null;
  for (let i = 0; i < tries; i += 1) {
    last = await api(port, method, urlPath, body);
    if (last.data?.error?.code !== "WORKSPACE_BUSY") return last;
    await sleep(interval);
  }
  return last;
}

async function getText(port, urlPath) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`);
  return res.text();
}

// ---------- 夹具 ----------

// 固定块 id（7 位尾，能被 ((…)) 正则引用）
const BLK_B = "20260101000000-b1b0001";
const A_SELF = "20260101000000-a4a0001";
const V_INTERNAL = "20260101000000-v1v0001";
const MISSING = "20260101000000-nn00000";

async function seedGraph(port, { withVaultDocs = false, dataDir = "" } = {}) {
  const nb = (await callRetry(port, "POST", "/api/notebooks", { name: "图谱冒烟" })).data;
  const notebookId = nb?.id || nb?.notebook?.id;
  if (!notebookId) {
    const lockInfo = (() => { try { return fs.readFileSync(path.join(dataDir, ".blocknotes-write.lock"), "utf8"); } catch { return "(absent)"; } })();
    throw new Error(`创建笔记本失败：${JSON.stringify(nb)} dataDir=${dataDir} lock=${lockInfo}`);
  }
  const mk = async (title) => {
    const r = await callRetry(port, "POST", "/api/docs", { notebookId, title, blocks: [] });
    if (!r.data?.id) throw new Error(`创建文档失败：${title} ${r.status} ${JSON.stringify(r.data)}`);
    return r.data.id;
  };
  const put = async (id, blocks) => {
    const r = await callRetry(port, "PUT", `/api/docs/${id}/tree`, { blocks });
    if (r.status !== 200) throw new Error(`写入文档失败：${id} ${r.status} ${JSON.stringify(r.data)}`);
    return r;
  };
  const para = (id, content) => ({ id, type: "paragraph", content });
  // 先建空文档拿 id，再回填内容（内容里要引用彼此的 id）
  const A = await mk("甲");
  const B = await mk("乙");
  const C = await mk("丙");
  const D = await mk("丁");
  const E = await mk("戊");
  await put(B, [
    para(BLK_B, "乙的被引块"),
    para("20260101000000-b2b0001", `指向丙 ((${C}))`),
  ]);
  await put(C, [
    { id: "20260101000000-c1c0001", type: "embed", content: `block:${BLK_B}` },
  ]);
  await put(D, [para("20260101000000-d1d0001", `指向不存在 ((${MISSING}))`)]);
  await put(E, [para("20260101000000-e1e0001", "孤立的戊")]);
  await put(A, [
    para("20260101000000-a1a0001", `整篇见 ((${B}))`),
    para("20260101000000-a2a0001", `某块见 ((${BLK_B}))`),
    para("20260101000000-a3a0001", `自引 ((${A_SELF}))`),
    para(A_SELF, "甲的自引目标块"),
  ]);
  let V = null;
  let D2 = null;
  if (withVaultDocs) {
    V = await mk("加密件");
    D2 = await mk("丁二");
    await put(V, [
      para(V_INTERNAL, "机密块"),
      para("20260101000000-v2v0001", `出链 ((${BLK_B}))`),
    ]);
    await put(D2, [para("20260101000000-d2d0001", `指向加密文档内部 ((${V_INTERNAL}))`)]);
  }
  return { notebookId, A, B, C, D, E, V, D2 };
}

// ---------- 内核进程 ----------

async function startKernel(tag) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `bn-graph-${tag}-`));
  const port = await freePort();
  const server = spawn(RUST_BIN, ["serve", "--port", String(port), "--data", dataDir], { stdio: ["ignore", "ignore", "ignore"] });
  check(`[${tag}] 内核启动`, await waitFor(async () => (await api(port, "GET", "/api/health")).status === 200));
  return { dataDir, port, server };
}

// ---------- CDP ----------

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.mid = 0;
    this.pending = new Map();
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

const INJECT = `(() => {
  window.__kgSmoke = { raf: 0, graphFetches: 0, lastGraph: null };
  // 合成指针点击（CDP 真实事件的双击时序在无头下抖动，插件按 350ms 自判双击）
  window.__kgClick = (x, y) => {
    const el = document.querySelector('.kg-canvas');
    if (!el) return;
    const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, pointerId: 1, isPrimary: true, pointerType: 'mouse' };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    window.dispatchEvent(new PointerEvent('pointerup', opts));
  };
  window.__kgDbl = (x, y) => { window.__kgClick(x, y); setTimeout(() => window.__kgClick(x, y), 60); };
  // 合成悬停：插件把 pointermove 挂在 window 上，命中节点后出 .kg-tooltip
  window.__kgHover = (x, y) => {
    const opts = { bubbles: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true, pointerType: 'mouse' };
    window.dispatchEvent(new PointerEvent('pointermove', opts));
  };
  const origRaf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => origRaf((t) => { window.__kgSmoke.raf += 1; return cb(t); });
  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.includes('/api/graph')) {
      window.__kgSmoke.graphFetches += 1;
      const res = await origFetch(input, init);
      try { window.__kgSmoke.lastGraph = await res.clone().json(); } catch {}
      return res;
    }
    return origFetch(input, init);
  };
})();`;

// ---------- 主流程 ----------

console.log("[A] 接口段");
const kA = await startKernel("api");
try {
  const { port } = kA;
  let r = await api(port, "GET", "/api/graph");
  check("GET /api/graph 基本形状", r.status === 200 && Array.isArray(r.data?.nodes) && Array.isArray(r.data?.edges) && Array.isArray(r.data?.unresolved) && r.data?.stats && "focus" in r.data && "depth" in r.data);
  check("示例空间自带引用与嵌入边", (r.data?.stats?.docs || 0) >= 2, JSON.stringify(r.data?.stats));

  const fx = await seedGraph(port, { dataDir: kA.dataDir });
  r = await api(port, "GET", `/api/graph?notebook=${fx.notebookId}`);
  const g = r.data;
  check("笔记本过滤：5 篇节点", r.status === 200 && g.stats.docs === 5, JSON.stringify(g.stats));
  check("边数 5（含自环与嵌入）", g.stats.edges === 5, JSON.stringify(g.edges));
  const edges = g.edges;
  const docLevel = edges.find((e) => e.from === fx.A && e.via === "ref" && e.toBlockId === fx.B);
  check("文档级目标 toBlockId 等于 to", Boolean(docLevel) && docLevel.to === fx.B, JSON.stringify(docLevel));
  check("块级目标 to 是宿主文档", edges.some((e) => e.from === fx.A && e.toBlockId === BLK_B && e.to === fx.B));
  check("自环保留（from 等于 to）", edges.some((e) => e.from === fx.A && e.to === fx.A && e.toBlockId === A_SELF));
  check("嵌入成边 via=embed", edges.some((e) => e.from === fx.C && e.to === fx.B && e.via === "embed"));
  check("unresolved 形状", g.unresolved.length === 1 && g.unresolved[0].from === fx.D && g.unresolved[0].toBlockId === MISSING && g.unresolved[0].via === "ref", JSON.stringify(g.unresolved));
  check("stats 字段", g.stats.unresolved === 1 && g.stats.lockedDocs === 0 && g.stats.truncated === false);

  r = await api(port, "GET", `/api/graph?focus=${fx.B}&depth=1`);
  const ids = (r.data.nodes || []).map((n) => n.id).sort();
  check("focus depth1 邻域 {A,B,C}", ids.length === 3 && ids.includes(fx.A) && ids.includes(fx.B) && ids.includes(fx.C), JSON.stringify(ids));
  check("focus 响应带 focus/depth", r.data.focus === fx.B && r.data.depth === 1);
  check("邻域内全部边（不只是生成树）", (r.data.edges || []).length === 5, JSON.stringify(r.data.edges?.map((e) => `${e.from}>${e.to}`)));

  r = await api(port, "GET", `/api/graph?focus=${fx.B}&depth=99`);
  check("depth 钳到 3", r.data.depth === 3);
  r = await api(port, "GET", `/api/graph?focus=${fx.B}&depth=1&direction=out`);
  check("direction=out 只剩出边邻居", r.data.nodes.length === 2 && r.data.nodes.some((n) => n.id === fx.C) && r.data.nodes.some((n) => n.id === fx.B), JSON.stringify(r.data.nodes.map((n) => n.id)));
  r = await api(port, "GET", `/api/graph?focus=${fx.B}&depth=1&direction=in`);
  check("direction=in 只剩入边邻居", r.data.nodes.length === 3, JSON.stringify(r.data.nodes.map((n) => n.id)));
  r = await api(port, "GET", `/api/graph?focus=${fx.B}&depth=1&maxNodes=2`);
  check("max_nodes 截断且优先高度数", r.data.stats.truncated === true && r.data.nodes.length === 2 && r.data.nodes.some((n) => n.id === fx.A), JSON.stringify({ nodes: r.data.nodes.map((n) => n.id), stats: r.data.stats }));

  r = await api(port, "GET", `/api/graph?focus=20260101000000-zzzzzzz`);
  check("focus 不存在回 404", r.status === 404);
  r = await api(port, "GET", `/api/graph?focus=short`);
  check("focus 非法回 400", r.status === 400);

  const text1 = await getText(port, `/api/graph?notebook=${fx.notebookId}`);
  const text2 = await getText(port, `/api/graph?notebook=${fx.notebookId}`);
  check("同一份数据两次请求响应体相同", text1 === text2 && text1.length > 50);

  r = await api(port, "GET", `/api/docs/${fx.A}/refs`);
  const refs = r.data?.refs || [];
  const docRef = refs.find((x) => x.toBlockId === fx.B);
  check("出链端点认文档级目标（不再 broken）", r.status === 200 && Boolean(docRef) && docRef.broken === undefined && docRef.targetDocId === fx.B, JSON.stringify(docRef));
  check("文档级 targetPreview 写法与 peek_blocks 一致", docRef?.targetPreview === `文档：乙`, docRef?.targetPreview);
  check("块级目标照旧有效", refs.some((x) => x.toBlockId === BLK_B && x.broken === undefined));

  r = await api(port, "GET", "/api/extensions/catalog");
  check("扩展目录 rest 段含 graph", (r.data?.rest || []).some((f) => f.family === "graph"));

  // ---------- [B] 加密段 ----------
  console.log("[B] 加密段");
  check("保险库设置", (await callRetry(port, "POST", "/api/vault/setup", { password: "master-pass" })).status === 200);
  const fxv = await seedGraph(port, { withVaultDocs: true, dataDir: kA.dataDir });
  const nbId = fxv.notebookId;
  const before = (await api(port, "GET", `/api/graph?notebook=${nbId}`)).data;
  check("解锁态：加密件的出链与指向它的边都在", before.stats.docs === 7 && before.stats.edges === 7 && before.stats.unresolved === 1 && before.stats.lockedDocs === 0, JSON.stringify(before.stats));

  check("加密「加密件」", (await callRetry(port, "POST", `/api/docs/${fxv.V}/encrypt`)).status === 200);
  check("锁定保险库", (await callRetry(port, "POST", "/api/vault/lock", {})).status === 200);
  const locked = (await api(port, "GET", `/api/graph?notebook=${nbId}`)).data;
  const lockedNode = locked.nodes.find((n) => n.id === fxv.V);
  check("锁定后节点带 locked 标记", Boolean(lockedNode) && lockedNode.locked === true);
  check("锁定后不出链", !locked.edges.some((e) => e.from === fxv.V), JSON.stringify(locked.edges.map((e) => `${e.from}>${e.to}`)));
  check("指向其内部块的引用进 unresolved", locked.stats.unresolved === 2 && locked.unresolved.some((u) => u.from === fxv.D2 && u.toBlockId === V_INTERNAL), JSON.stringify(locked.stats));
  check("lockedDocs 计 1", locked.stats.lockedDocs === 1);

  check("解锁保险库", (await callRetry(port, "POST", "/api/vault/unlock", { password: "master-pass" })).status === 200);
  const unlocked = (await api(port, "GET", `/api/graph?notebook=${nbId}`)).data;
  check("解锁后边恢复", unlocked.stats.edges === 7 && unlocked.stats.unresolved === 1 && unlocked.stats.lockedDocs === 0, JSON.stringify(unlocked.stats));
} finally {
  try { kA.server.kill(); } catch { /* 尽力而为 */ }
  fs.rmSync(kA.dataDir, { recursive: true, force: true });
}

// ---------- [C] 页签段 ----------
console.log("[C] 页签段（无头 Edge）");
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("  未找到 Edge，跳过页签段");
} else {
  const kC = await startKernel("tab");
  const cdpPort = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-graph-"));
  const browser = spawn(edge, [
    "--headless=new",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--disable-extensions",
    "--window-size=1400,900",
    "about:blank",
  ], { stdio: "ignore" });
  let cdp = null;
  try {
    const fx = await seedGraph(kC.port, { dataDir: kC.dataDir });
    // 插件默认隐藏未连接文档：期望值按聚合口径算（成对邻接的度数>0 的节点数）
    const rawGraph = (await api(kC.port, "GET", "/api/graph")).data;
    const degree = new Map();
    for (const e of rawGraph.edges) {
      if (e.from === e.to) continue;
      degree.set(e.from, (degree.get(e.from) || 0) + 1);
      degree.set(e.to, (degree.get(e.to) || 0) + 1);
    }
    const expectedDocs = rawGraph.nodes.filter((n) => (degree.get(n.id) || 0) > 0).length;

    let installed = (await api(kC.port, "GET", "/api/siyuan/plugins")).data?.plugins || [];
    check("新空间默认装了 knowledge-graph 且已启用", installed.some((p) => p.name === "knowledge-graph" && p.enabled), JSON.stringify(installed.map((p) => `${p.name}:${p.enabled}`)));

    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      return Array.isArray(await res.json());
    }, 20000);
    const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
    const tab = await newTab.json();
    cdp = new Cdp(tab.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: INJECT });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${kC.port}/?lang=zh-CN` });
    await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)"), 25000);

    check("dock 入口在 rail 上（key = name+type 拼接）", await waitFor(async () =>
      (await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail [data-type="knowledge-graphglobal"]'))`)) === true, 15000));

    await cdp.eval(`window.__bnApp.openPluginTab('knowledge-graphglobal')`);
    check("页签打开且插件挂载", await waitFor(async () => await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgReady === '1'`), 20000));
    const kgNodes = await cdp.eval(`Number(document.querySelector('.kg-root')?.dataset?.kgNodes)`);
    check("节点数与 /api/graph 一致", kgNodes === expectedDocs, `kgNodes=${kgNodes} api=${expectedDocs}`);

    // 布局落定：kgView 出现且两次读取一致
    const readView = async () => JSON.parse(await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgView || 'null'`));
    check("布局落定（kgView 稳定）", await waitFor(async () => {
      const v1 = await readView();
      if (!v1?.nodes?.length) return false;
      await sleep(700);
      const v2 = await readView();
      return JSON.stringify(v1) === JSON.stringify(v2) && v1.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y));
    }, 30000));

    const rect = await cdp.eval(`(() => { const r = document.querySelector('.kg-canvas').getBoundingClientRect(); return { left: r.left, top: r.top }; })()`);
    const posOf = async (docId) => {
      const view = await readView();
      const node = view.nodes.find((n) => n.id === docId);
      return node ? { x: rect.left + node.x, y: rect.top + node.y } : null;
    };
    const clickPage = async (pt) => { await cdp.eval(`window.__kgClick(${JSON.stringify(pt.x)}, ${JSON.stringify(pt.y)})`); };

    // 标签与悬停都是文档标题（回归：布局节点曾丢掉展示字段，标签退化成 id、悬停显示 undefined）
    {
      const view = await readView();
      const labelOf = (docId) => view.nodes.find((n) => n.id === docId)?.label;
      check("节点标签是文档标题（不是 id / undefined）", labelOf(fx.B) === "乙" && labelOf(fx.A) === "甲"
        && view.nodes.every((n) => typeof n.label === "string" && n.label && n.label !== "undefined" && n.label !== n.id),
        JSON.stringify(view.nodes.map((n) => n.label)));
    }
    {
      const at = await posOf(fx.B);
      await cdp.eval(`window.__kgHover(${JSON.stringify(at.x)}, ${JSON.stringify(at.y)}); true`);
      const tip = async () => cdp.eval(`document.querySelector('.kg-tooltip')?.textContent || ''`);
      check("悬停文案是文档标题（不是 undefined）", await waitFor(async () => (await tip()) === "乙", 8000), await tip());
    }

    // 单击选中
    let p = await posOf(fx.B);
    await clickPage(p);
    check("点节点选中", await waitFor(async () => (await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgSelected`)) === fx.B, 8000));
    check("详情条出现", await cdp.eval(`Boolean(document.querySelector('.kg-detail'))`));

    // 双击打开文档（两击间隔 60ms，由页面内定时器保证）
    p = await posOf(fx.B);
    await cdp.eval(`window.__kgDbl(${JSON.stringify(p.x)}, ${JSON.stringify(p.y)}); true`);
    check("双击打开对应文档", await waitFor(async () => (await cdp.eval(`window.__bnApp.currentDocId`)) === fx.B, 8000), await cdp.eval(`window.__bnApp.currentDocId`));

    // 回页签：双击打开文档写入的 location.hash 会让 handleHash 异步把视图抢回 doc，
    // 这里确认真的回到 plugin 视图，没回去就重开（宿主 hash 恢复与页签互抢的竞态）
    await waitFor(async () => {
      if ((await cdp.eval(`window.__bnApp.view`)) !== "plugin") {
        await cdp.eval(`window.__bnApp.openPluginTab('knowledge-graphglobal')`);
      }
      return (await cdp.eval(`window.__bnApp.view`)) === "plugin";
    }, 10000);
    p = await posOf(fx.B);
    await clickPage(p);
    await waitFor(async () => (await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgSelected`)) === fx.B, 8000);
    check("相邻文档列表非空", await cdp.eval(`document.querySelectorAll('.kg-neighbor-row').length`) > 0);
    await cdp.eval(`document.querySelector('.kg-neighbor-weight')?.click()`);
    check("点连线列出两篇文档之间的块级引用", await waitFor(async () => (await cdp.eval(`document.querySelectorAll('.kg-pair-item').length`)) > 0, 8000));

    // 块级下钻
    const drillBtn = await cdp.eval(`[...document.querySelectorAll('.kg-detail button')].find((b) => b.textContent.includes('块级下钻'))?.click(); true`);
    check("块级下钻入口可点", drillBtn === true);
    check("下钻后进入块级视图", await waitFor(async () => (await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgDrill`)) === fx.B, 8000));
    check("下钻视图有块节点", await waitFor(async () => {
      const view = JSON.parse(await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgView || 'null'`));
      return Array.isArray(view?.nodes) && view.nodes.some((n) => String(n.id).startsWith("block:"));
    }, 12000), JSON.stringify({
      appView: await cdp.eval(`window.__bnApp?.view`),
      kgVisible: await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgVisible`),
      kgNodes: await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgNodes`),
    }));
    // 下钻块节点的悬停文案是摘要预览（blocks-peek 异步回填到 sim 节点；不是 block:id）
    check("下钻块节点悬停显示摘要预览", await waitFor(async () => {
      const view = await readView();
      for (const blockNode of (view?.nodes || []).filter((n) => String(n.id).startsWith("block:")).slice(0, 4)) {
        await cdp.eval(`window.__kgHover(${JSON.stringify(rect.left + blockNode.x)}, ${JSON.stringify(rect.top + blockNode.y)}); true`);
        const tip = await cdp.eval(`document.querySelector('.kg-tooltip')?.textContent || ''`);
        // 文档标题夹具全是单字（甲乙丙丁戊）：≥2 字且非 block: 前缀即摘要预览
        if (tip.length >= 2 && !tip.startsWith("block:") && tip !== "undefined") return true;
      }
      return false;
    }, 12000));
    await cdp.eval(`[...document.querySelectorAll('.kg-toolbar button')].find((b) => b.textContent.includes('退出下钻'))?.click(); true`);
    check("退出下钻", await waitFor(async () => (await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgDrill || ''`)) === "", 8000));

    // vault:changed 触发重拉：锁库后插件应自己再拉一次 /api/graph
    check("保险库设置（页签空间）", (await callRetry(kC.port, "POST", "/api/vault/setup", { password: "master-pass" })).status === 200);
    check("加密甲", (await callRetry(kC.port, "POST", `/api/docs/${fx.A}/encrypt`)).status === 200);
    const fetches0 = await cdp.eval(`window.__kgSmoke.graphFetches`);
    check("锁库指令被内核接受", await waitFor(async () => {
      await cdp.eval(`window.__bnApp.lockVault().catch(() => {}); true`);
      const st = await callRetry(kC.port, "GET", "/api/vault/status");
      return st.data?.unlocked === false;
    }, 12000));
    check("vault:changed 触发重拉", await waitFor(async () => (await cdp.eval(`window.__kgSmoke.graphFetches`)) > fetches0, 15000),
      JSON.stringify({
        fetches: await cdp.eval(`window.__kgSmoke.graphFetches`),
        f0: fetches0,
        wrap: await cdp.eval(`window.fetch.toString().includes('api/graph')`),
        kgVisible: await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgVisible`),
        kgDirty: await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgDirty`),
        kgDrill: await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgDrill`),
        viewLen: await cdp.eval(`JSON.parse(document.querySelector('.kg-root')?.dataset?.kgView||'null')?.nodes?.length`),
        rect: await cdp.eval(`JSON.stringify(document.querySelector('.kg-stage')?.getBoundingClientRect())`),
        appView: await cdp.eval(`window.__bnApp?.view`),
        tabKey: await cdp.eval(`window.__bnApp?.pluginTabKey`),
        currentDoc: await cdp.eval(`window.__bnApp?.currentDocId`),
      }));
    check("重拉拿到锁定态", await waitFor(async () => (await cdp.eval(`Boolean((window.__kgSmoke.lastGraph?.nodes || []).some((n) => n.locked))`)), 8000));
    await api(kC.port, "POST", "/api/vault/unlock", { password: "master-pass" });

    // 减少动画：模拟后重载，落定后帧计数不再增长
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await cdp.send("Page.reload");
    await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)"), 25000);
    await cdp.eval(`window.__bnApp.openPluginTab('knowledge-graphglobal')`);
    check("减少动画下页签照常就绪", await waitFor(async () => await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgReady === '1'`), 20000));
    check("减少动画下布局仍落定", await waitFor(async () => Boolean(JSON.parse(await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgView || 'null'`))?.nodes?.length), 20000));
    const raf1 = await cdp.eval(`window.__kgSmoke.raf`);
    await sleep(1500);
    const raf2 = await cdp.eval(`window.__kgSmoke.raf`);
    check("减少动画下帧计数不再增长", raf2 - raf1 <= 2, `raf ${raf1} -> ${raf2}`);
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });

    // 停用 → 页签与入口消失；重新启用恢复
    check("停用 knowledge-graph", (await callRetry(kC.port, "PATCH", "/api/siyuan/plugins/knowledge-graph", { enabled: false })).status === 200);
    await cdp.send("Page.reload");
    await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)"), 25000);
    check("停用后 dock 入口消失", await waitFor(async () => (await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail [data-type="knowledge-graphglobal"]'))`)) === false, 8000));
    await cdp.eval(`window.__bnApp.openPluginTab('knowledge-graphglobal'); true`);
    await sleep(600);
    check("停用后无画布", (await cdp.eval(`Boolean(document.querySelector('.kg-canvas'))`)) === false);
    check("重新启用", (await callRetry(kC.port, "PATCH", "/api/siyuan/plugins/knowledge-graph", { enabled: true })).status === 200);
    await cdp.send("Page.reload");
    await waitFor(async () => await cdp.eval("Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length)"), 25000);
    check("重新启用后 dock 入口恢复", await waitFor(async () => (await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail [data-type="knowledge-graphglobal"]'))`)) === true, 8000));
    await cdp.eval(`window.__bnApp.openPluginTab('knowledge-graphglobal')`);
    check("重新启用后页签可用", await waitFor(async () => await cdp.eval(`document.querySelector('.kg-root')?.dataset?.kgReady === '1'`), 20000));
  } finally {
    try { browser.kill(); } catch { /* 尽力而为 */ }
    try { cdp?.ws?.close?.(); } catch { /* 尽力而为 */ }
    try { kC.server.kill(); } catch { /* 尽力而为 */ }
    for (const delay of [200, 800, 1500]) {
      try { fs.rmSync(profile, { recursive: true, force: true }); fs.rmSync(kC.dataDir, { recursive: true, force: true }); break; } catch { await sleep(delay); }
    }
  }
}

console.log(`\\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
