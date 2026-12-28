// 「所在目录」面板冒烟（docs/2026-12-26-blocknotes-source-dir-pane.zh-CN.md）：
// [A] 内核——本地来源记账与幂等、同目录清单、打开同目录文件、越界拒绝、重新导入；
// [B] 页面——打开本地文件时左栏自动展开、位置（笔记列与正文之间）、行状态与点击、
//     切换键/关闭键、换文档不收起、刷新恢复、空态与目录丢失态、全程零页面异常。
// 用法：node smoke/smoke_source_dir.mjs（BLOCKNOTES_RUST_BIN 可指向未覆盖 bin/ 的新构建）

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
const PANE_ID = "source-dir";
const OPEN_KEY = "bn.source-open";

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
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(interval);
  }
  return false;
}

// 内核起建库那一下会短暂持有空间写锁（WORKSPACE_BUSY，M5 起既有）：写请求统一重试
async function api(port, method, urlPath, body) {
  for (let attempt = 0; ; attempt += 1) {
    let status = 0;
    let data = null;
    try {
      const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      status = res.status;
      data = await res.json().catch(() => null);
    } catch (error) {
      data = { error: { code: "UNREACHABLE", message: String(error) } };
    }
    // 起步阶段内核还没监听（status 0）或撞上空间写锁（409 WORKSPACE_BUSY）都重试；其余 4xx 是断言对象，原样返回
    const busy = status === 0 || data?.error?.code === "WORKSPACE_BUSY";
    if (busy && attempt < 40) {
      await sleep(250);
      continue;
    }
    return { status, data };
  }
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bn-source-dir-"));
const dataDir = path.join(root, "data");
const sources = path.join(root, "sources");
const appPort = await freePort();
const cdpPort = await freePort();

// 源目录：a.md 有 H1；b.md 是 GBK 无 H1；c.md 是 UTF-8 无 H1；另有非 Markdown 与子目录
fs.mkdirSync(path.join(sources, "sub"), { recursive: true });
fs.writeFileSync(path.join(sources, "a.md"), "# 甲\n\n第一篇正文\n");
fs.writeFileSync(path.join(sources, "b.md"), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, ...Buffer.from(" body without heading")]));
fs.writeFileSync(path.join(sources, "c.md"), "丙的正文，没有一级标题\n");
fs.writeFileSync(path.join(sources, "notes.txt"), "not markdown\n");
fs.writeFileSync(path.join(sources, "sub", "x.md"), "# 子目录里的文件\n");
const src = (name) => path.join(sources, name);

const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: ["ignore", "ignore", "ignore"] });
let browser = null;
let cdp = null;

try {
  check("内核启动", await waitFor(async () => (await api(appPort, "GET", "/api/health")).status === 200));

  // ---------- [A] 内核：来源记账 / 幂等 / 清单 / 打开 ----------
  console.log("[A] 内核：本地来源");
  let r = await api(appPort, "GET", "/api/plugins");
  const plugin = (r.data?.plugins || []).find((p) => p.name === PANE_ID);
  check("默认安装所在目录插件", Boolean(plugin) && plugin.enabled !== false && plugin.main === "index.js" && plugin.css === "index.css"
    && Boolean(plugin.i18n?.zh_CN) && plugin.loadable !== false && (plugin.platforms || []).includes("desktop"), JSON.stringify(plugin || {}).slice(0, 200));
  r = await api(appPort, "GET", "/api/extensions/catalog");
  const leftPaneRow = (r.data?.contributions || []).find((c) => c.id === "leftPanes");
  check("扩展目录登记左栏面板槽位（catalogVersion ≥ 9）", r.data?.catalogVersion >= 9 && leftPaneRow?.ctx === "ctx.ui.registerLeftPane",
    JSON.stringify({ version: r.data?.catalogVersion, row: leftPaneRow }).slice(0, 200));

  const notebooks = (await api(appPort, "GET", "/api/notebooks")).data?.notebooks || [];
  const notebookId = notebooks[0]?.id;
  check("空间有笔记本", Boolean(notebookId));

  const docA = (await api(appPort, "POST", "/api/docs-import", { notebookId, markdown: "# 甲\n\n第一篇正文\n", sourcePath: src("a.md") })).data;
  check("带 sourcePath 导入返回文档", typeof docA?.id === "string" && docA.title === "甲", JSON.stringify(docA).slice(0, 160));
  check("来源路径记进文档 attrs", docA?.attrs?.["custom-source-path"] === src("a.md") && /^\d+$/.test(String(docA?.attrs?.["custom-source-mtime"] || ""))
    && /^\d+$/.test(String(docA?.attrs?.["custom-source-size"] || "")), JSON.stringify(docA?.attrs));
  const frontmatterFile = [path.join(dataDir, "docs", `${docA?.id}.md`), path.join(dataDir, "spaces", "default", "docs", `${docA?.id}.md`)].find((p) => fs.existsSync(p));
  check("来源随 frontmatter 落盘", Boolean(frontmatterFile) && fs.readFileSync(frontmatterFile, "utf8").includes("custom-source-path"), String(frontmatterFile));
  const again = (await api(appPort, "POST", "/api/docs-import", { notebookId, markdown: "# 完全不同的内容\n", sourcePath: src("a.md") })).data;
  check("同一文件再导入回到已导入的那篇（幂等）", again?.id === docA?.id, `${again?.id} vs ${docA?.id}`);
  const docPlain = (await api(appPort, "POST", "/api/docs-import", { notebookId, markdown: "不带来源的普通导入" })).data;
  check("不带 sourcePath 的导入照常新建", typeof docPlain?.id === "string" && docPlain.id !== docA?.id);

  r = await api(appPort, "GET", `/api/docs/${docA.id}/source-dir`);
  const names = (r.data?.files || []).map((file) => file.name);
  check("同目录清单：跳过子目录、Markdown 在前", r.status === 200 && r.data?.exists === true && JSON.stringify(names) === JSON.stringify(["a.md", "b.md", "c.md", "notes.txt"])
    && r.data?.path === sources && r.data?.file === "a.md" && r.data?.truncated === false, JSON.stringify(r.data).slice(0, 240));
  const rowA = r.data.files.find((file) => file.name === "a.md");
  check("清单标出已导入文档、未修改", rowA?.docId === docA.id && rowA?.changed === false && rowA?.markdown === true && typeof rowA?.mtime === "number");
  check("未导入的 Markdown 不带 docId", !r.data.files.find((file) => file.name === "b.md")?.docId);

  fs.appendFileSync(src("a.md"), "\n导入之后又加了一段\n");
  r = await api(appPort, "GET", `/api/docs/${docA.id}/source-dir`);
  check("源文件在导入后变过 → 标「已修改」", r.data?.files?.find((file) => file.name === "a.md")?.changed === true);

  r = await api(appPort, "POST", `/api/docs/${docA.id}/source-open`, { name: "b.md" });
  const docB = r.data?.doc;
  check("打开同目录 GBK 无 H1 文件：201 新建、标题取文件名", r.status === 201 && r.data?.existing === false && docB?.title === "b", JSON.stringify(r.data).slice(0, 160));
  // export.md 回的是纯 Markdown 文本（text/markdown），不是 JSON
  const exportedB = await (await fetch(`http://127.0.0.1:${appPort}/api/docs/${docB?.id}/export.md`)).text();
  check("GBK 正文零乱码", exportedB.includes("中文"), exportedB.slice(0, 80));
  check("落进锚文档同笔记本同父级", docB?.notebookId === docA?.notebookId && docB?.parentId === docA?.parentId);
  r = await api(appPort, "POST", `/api/docs/${docA.id}/source-open`, { name: "b.md" });
  check("同一文件再开一次：200 回到已导入的那篇", r.status === 200 && r.data?.existing === true && r.data?.doc?.id === docB?.id);

  r = await api(appPort, "POST", `/api/docs/${docA.id}/source-open`, { name: "../a.md" });
  check("越出所在目录的文件名被拒", r.status === 400, String(r.status));
  r = await api(appPort, "POST", `/api/docs/${docA.id}/source-open`, { name: "notes.txt" });
  check("非 Markdown 被拒", r.status === 400, String(r.status));
  r = await api(appPort, "POST", `/api/docs/${docA.id}/source-open`, { name: "sub" });
  check("子目录被拒", r.status === 400, String(r.status));
  r = await api(appPort, "POST", `/api/docs/${docA.id}/source-open`, { name: "不存在.md" });
  check("不存在的文件 404", r.status === 404, String(r.status));

  r = await api(appPort, "POST", `/api/docs/${docA.id}/source-open`, { name: "a.md", reimport: true });
  const docA2 = r.data?.doc;
  check("重新导入：新建一篇", r.status === 201 && r.data?.existing === false && typeof docA2?.id === "string" && docA2.id !== docA.id, JSON.stringify(r.data).slice(0, 120));
  const staleA = (await api(appPort, "GET", `/api/docs/${docA.id}`)).data;
  check("重新导入后旧文档解除来源关联", !staleA?.attrs?.["custom-source-path"], JSON.stringify(staleA?.attrs));
  r = await api(appPort, "GET", `/api/docs/${docA2.id}/source-dir`);
  const rowA2 = r.data?.files?.find((file) => file.name === "a.md");
  check("新文档接管来源且状态为未修改", rowA2?.docId === docA2.id && rowA2?.changed === false, JSON.stringify(rowA2));
  r = await api(appPort, "GET", `/api/docs/${docPlain.id}/source-dir`);
  check("没记来源的文档清单 source 为 null", r.status === 200 && r.data?.source === null && Array.isArray(r.data?.files) && r.data.files.length === 0, JSON.stringify(r.data));
  r = await api(appPort, "POST", `/api/docs/${docPlain.id}/source-open`, { name: "a.md" });
  check("没记来源的文档不能打开同目录文件", r.status === 400, String(r.status));

  // ---------- [B] 页面 ----------
  console.log("[B] 页面：左栏「所在目录」");
  const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
  if (!edge) {
    console.error("  未找到 Edge，跳过页面段");
  } else {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-source-dir-"));
    browser = spawn(edge, [
      "--headless=new",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--disable-extensions",
      "--window-size=1400,900",
      "about:blank",
    ], { stdio: "ignore" });
    try {
      await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()), 20000);
      const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
      cdp = new Cdp(tab.webSocketDebuggerUrl);
      await cdp.connect();
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      // 预置语言并清掉上次运行可能残留的左栏偏好——只在页签的首次导航做一次（sessionStorage 标记），刷新要保留偏好
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `try {
        localStorage.setItem('bn.lang', 'zh-CN');
        if (!sessionStorage.getItem('bn-sd-init')) { localStorage.removeItem('bn.leftPane'); sessionStorage.setItem('bn-sd-init', '1'); }
      } catch {}` });
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
      const errors = [];
      const drainErrors = () => {
        for (const ev of cdp.events) {
          if (ev.method === "Runtime.exceptionThrown") errors.push(ev.params.exceptionDetails?.exception?.description || "exception");
          if (ev.method === "Runtime.consoleAPICalled" && ev.params.type === "error") {
            errors.push(ev.params.args?.map((a) => a.value ?? a.description).join(" "));
          }
        }
        cdp.events.length = 0;
      };
      const paneState = () => cdp.eval(`(() => {
        const pane = document.getElementById("leftpane");
        const body = pane?.querySelector(".sd-pane");
        return pane && body ? { status: body.dataset.sourceStatus, path: body.dataset.sourcePath, count: Number(body.dataset.sourceCount || 0) } : null;
      })()`);
      const rowClass = (name) => cdp.eval(`document.querySelector('#leftpane [data-source-entry="${name}"]')?.className || ""`);
      const currentDoc = () => cdp.eval(`window.__bnApp?.currentDocId || null`);
      const openDoc = (id) => cdp.eval(`(async () => { await window.__bnApp.refreshBoot(); window.__bnApp.openDoc(${JSON.stringify(id)}); return true; })()`);

      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
      check("页面就绪", await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && window.__bnApp.boot?.docs?.length && document.querySelector(".sy-dock-rail"))`), 20000));
      check("插件登记出左栏切换键", await waitFor(async () => await cdp.eval(`Boolean(document.getElementById("btn-left-pane-${PANE_ID}"))`), 15000));
      check("未打开本地文件时左栏不出现", await waitFor(async () => (await paneState()) === null, 1500));

      // 冷启动竞态的等价路径：标记先于插件激活写入（这里先落标记再打开文档），面板照常自动展开
      await cdp.eval(`(() => { sessionStorage.setItem('${OPEN_KEY}', ${JSON.stringify(docA2.id)}); return true; })()`);
      await openDoc(docA2.id);
      check("打开本地文件时左栏自动展开并加载", await waitFor(async () => (await paneState())?.status === "ready", 15000), JSON.stringify(await paneState()));
      const first = await paneState();
      check("栏内路径与文件数正确", first?.path === sources && first?.count === 4, JSON.stringify(first));
      check("标记命中后即消费", await cdp.eval(`sessionStorage.getItem('${OPEN_KEY}')`) === null);
      const geometry = await cdp.eval(`(() => {
        const pane = document.getElementById("leftpane");
        const main = document.querySelector(".app-body > main");
        if (!pane || !main) return { missing: true, pane: Boolean(pane), main: Boolean(main) };
        const next = pane.nextElementSibling;
        const rect = pane.getBoundingClientRect();
        const mainRect = main.getBoundingClientRect();
        const round = (value) => Math.round(value * 10) / 10;
        return {
          inDrawer: pane.parentElement.classList.contains("left-drawer"),
          nextIsSplitter: Boolean(next?.classList.contains("lp-splitter")),
          splitterLast: next?.nextElementSibling === null,
          drawerNextIsMain: pane.parentElement.nextElementSibling === main,
          width: Math.round(rect.width), paneRight: round(rect.right), mainLeft: round(mainRect.left),
          paneTop: round(rect.top), mainTop: round(mainRect.top), paneBottom: Math.round(rect.bottom), mainBottom: Math.round(mainRect.bottom),
        };
      })()`);
      // 卡片语义同笔记本栏/文档列表：上下各缩 4px（正文白纸通高，顶边在 app-body 顶缘）
      check("左栏面板是笔记列与正文之间的常驻列", Boolean(geometry.inDrawer && geometry.nextIsSplitter && geometry.splitterLast && geometry.drawerNextIsMain
        && geometry.width >= 200 && geometry.paneRight <= geometry.mainLeft + 0.5
        && Math.abs(geometry.paneTop - geometry.mainTop - 4) < 0.5 && Math.abs(geometry.mainBottom - geometry.paneBottom - 4) < 0.5), JSON.stringify(geometry));
      check("左栏面板高度与文档列表卡片一致", await cdp.eval(`(() => {
        const pane = document.getElementById("leftpane")?.getBoundingClientRect();
        const list = document.querySelector(".dl-pane")?.getBoundingClientRect();
        return Boolean(pane && list) && Math.abs(pane.top - list.top) < 0.5 && Math.abs(pane.bottom - list.bottom) < 0.5;
      })()`));
      check("行状态：当前 / 已导入 / 可打开 / 非 Markdown", (await rowClass("a.md")).includes("is-current") && (await rowClass("b.md")).includes("is-imported")
        && (await rowClass("c.md")).includes("is-openable") && (await rowClass("notes.txt")).includes("is-other"),
        `${await rowClass("a.md")} | ${await rowClass("b.md")} | ${await rowClass("c.md")} | ${await rowClass("notes.txt")}`);
      check("已导入行带文档 id", await cdp.eval(`document.querySelector('#leftpane [data-source-entry="b.md"]')?.dataset.sourceDoc`) === docB.id);

      // 点同目录的另一篇：导入并跳转，栏不收起、自动切到新文档的目录
      await cdp.eval(`document.querySelector('#leftpane [data-source-entry="c.md"]').click()`);
      check("点文件打开并跳转", await waitFor(async () => {
        const state = await paneState();
        return (await currentDoc()) !== docA2.id && state?.status === "ready";
      }, 15000), JSON.stringify({ doc: await currentDoc(), state: await paneState() }));
      const docC = (await api(appPort, "GET", `/api/docs/${await currentDoc()}`)).data;
      check("新文档标题取文件名、来源记在 attrs", docC?.title === "c" && docC?.attrs?.["custom-source-path"] === src("c.md"), JSON.stringify(docC?.attrs));
      check("打开后当前行换成 c.md", (await rowClass("c.md")).includes("is-current") && (await rowClass("a.md")).includes("is-imported"));

      // 源文件改了：刷新后标「已修改」，可重新导入
      fs.appendFileSync(src("c.md"), "\n导入之后改过的内容\n");
      await cdp.eval(`document.getElementById("sd-refresh").click()`);
      check("源文件改过后刷新标「已修改」并给重新导入键", await waitFor(async () => (await rowClass("c.md")).includes("is-changed")
        && await cdp.eval(`Boolean(document.querySelector('#leftpane [data-source-reimport="c.md"]'))`), 10000), await rowClass("c.md"));
      await cdp.eval(`document.querySelector('#leftpane [data-source-reimport="c.md"]').click()`);
      check("重新导入：新建并跳转，栏不收起", await waitFor(async () => {
        const state = await paneState();
        const id = await currentDoc();
        return id !== docC.id && state?.status === "ready" && (await rowClass("c.md")).includes("is-current");
      }, 15000), JSON.stringify({ doc: await currentDoc(), row: await rowClass("c.md") }));
      const docC2 = await currentDoc();
      const staleC = (await api(appPort, "GET", `/api/docs/${docC.id}`)).data;
      check("重新导入后旧文档解除来源关联", !staleC?.attrs?.["custom-source-path"], JSON.stringify(staleC?.attrs));

      // 已导入的行：再点回到原文档，不新建
      const docsBefore = (await api(appPort, "GET", "/api/docs")).data?.docs?.length;
      await cdp.eval(`document.querySelector('#leftpane [data-source-entry="a.md"]').click()`);
      check("点已导入的文件回到原文档", await waitFor(async () => (await currentDoc()) === docA2.id && (await paneState())?.status === "ready", 15000), String(await currentDoc()));
      check("回到原文档不新建", (await api(appPort, "GET", "/api/docs")).data?.docs?.length === docsBefore);

      // 非 Markdown 行不可点
      check("非 Markdown 行不是按钮", await cdp.eval(`document.querySelector('#leftpane [data-source-entry="notes.txt"]').tagName`) === "DIV");

      // 切换键 / 关闭键
      await cdp.eval(`document.getElementById("btn-left-pane-${PANE_ID}").click()`);
      check("切换键收起左栏", await waitFor(async () => (await paneState()) === null, 5000));
      await cdp.eval(`document.getElementById("btn-left-pane-${PANE_ID}").click()`);
      check("切换键重新打开", await waitFor(async () => (await paneState())?.status === "ready", 5000));
      await cdp.eval(`document.getElementById("lp-close").click()`);
      check("关闭键收起左栏", await waitFor(async () => (await paneState()) === null, 5000));

      // 手动切换到无来源文档：显示空态
      await cdp.eval(`document.getElementById("btn-left-pane-${PANE_ID}").click()`);
      await openDoc(docPlain.id);
      check("无来源文档显示「不是从本地文件导入的」空态", await waitFor(async () => (await paneState())?.status === "no-source", 10000), JSON.stringify(await paneState()));
      check("空态提示文案", await cdp.eval(`(document.querySelector("#leftpane .sd-hint")?.textContent || "").includes("不是从本地文件导入")`));

      // 开合随偏好恢复：开着面板刷新
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
      await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector(".sy-dock-rail"))`), 20000);
      check("刷新后左栏按偏好恢复", await waitFor(async () => (await paneState()) !== null, 15000), JSON.stringify(await paneState()));
      check("刷新后标记不残留", await cdp.eval(`sessionStorage.getItem('${OPEN_KEY}')`) === null);

      // 插件已激活时的热路径：标记 + doc:open
      await cdp.eval(`document.getElementById("lp-close").click()`);
      await waitFor(async () => (await paneState()) === null, 5000);
      await cdp.eval(`(() => { sessionStorage.setItem('${OPEN_KEY}', ${JSON.stringify(docC2)}); return true; })()`);
      await openDoc(docC2);
      check("插件已激活时打开本地文件同样自动展开", await waitFor(async () => (await paneState())?.status === "ready", 15000), JSON.stringify(await paneState()));
      check("热路径同样消费标记", await cdp.eval(`sessionStorage.getItem('${OPEN_KEY}')`) === null);

      // 目录被移走：清单 exists=false → 面板显示目录不存在
      fs.renameSync(sources, path.join(root, "moved"));
      const afterMove = await api(appPort, "GET", `/api/docs/${docA2.id}/source-dir`);
      check("目录移走后清单 exists=false、files 为空", afterMove.data?.exists === false && Array.isArray(afterMove.data?.files) && afterMove.data.files.length === 0
        && afterMove.data?.path === sources, JSON.stringify(afterMove.data).slice(0, 200));
      await openDoc(docA2.id);
      check("源目录不存在时显示目录丢失态", await waitFor(async () => (await paneState())?.status === "missing", 10000), JSON.stringify(await paneState()));
      check("目录丢失态提示文案", await cdp.eval(`(document.querySelector("#leftpane .sd-hint")?.textContent || "").includes("不存在")`));

      drainErrors();
      const realErrors = errors.filter((text) => !/Failed to load resource|favicon/i.test(text));
      check("全程零页面异常", realErrors.length === 0, realErrors.slice(0, 3).join(" || ").slice(0, 400));
    } finally {
      try { browser.kill(); } catch { /* 尽力而为 */ }
      for (const delay of [200, 800, 1500]) {
        try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(delay); }
      }
    }
  }
} finally {
  try { server.kill(); } catch { /* 尽力而为 */ }
  await sleep(400);
  for (const delay of [0, 500, 1500]) {
    try { fs.rmSync(root, { recursive: true, force: true }); break; } catch { await sleep(delay); }
  }
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
