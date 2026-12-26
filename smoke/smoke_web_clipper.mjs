// 网页剪藏扩展冒烟：三段独立汇报。
//   A 段：真实内核 + 桩抽取结果跑完整保存管线，REST 核对落库形状（无浏览器）。
//   B 段：无头 Edge（不开扩展），把内容脚本注入 fixture 页验证探针与三种抽取。
//   C 段：Edge 以 --load-extension 装载真实扩展（失败回退 CDP Extensions.loadUnpacked，
//         再不行明确跳过并以独立退出码 2 汇报，不混入通过数）。
// 用法：node smoke/smoke_web_clipper.mjs

import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(ROOT, "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
// --load-extension / --disable-extensions-except 在 Windows 上要正斜杠路径（反斜杠会静默装不上）
const EXTENSION_DIR = path.join(ROOT, "web-clipper").replaceAll("\\", "/");
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
let failed = 0;
function check(name, condition, extra = "") {
  if (condition) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
}
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
async function waitFor(fn, timeoutMs = 15000, interval = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(interval);
  }
  return false;
}

// WORKSPACE_BUSY 是「稍后重试」语义：启动建库与紧跟其后的写请求偶发撞锁（与 smoke.mjs 同款）。
async function apiOnce(port, method, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
async function api(port, method, urlPath, body) {
  let last = null;
  for (let i = 0; i < 40; i += 1) {
    last = await apiOnce(port, method, urlPath, body);
    if (last.data?.error?.code !== "WORKSPACE_BUSY") return last;
    await sleep(250);
  }
  return last;
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
      }
    });
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", reject);
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 30000);
    });
  }
  async eval(expression, { awaitPromise = false } = {}) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise,
    });
    if (result.exceptionDetails) {
      throw new Error(`页面脚本异常: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
    }
    return result.result ? result.result.value : undefined;
  }
  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

// ---------- fixture ----------

// 1x1 PNG（唯一的真实图片内容，sha256 由它算出）
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");
const PNG_SHA256 = crypto.createHash("sha256").update(PNG_BYTES).digest("hex");

function articleHtml(port) {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>剪藏冒烟文章</title>
<meta name="author" content="冒烟作者">
<meta property="og:site_name" content="冒烟站">
<meta name="description" content="一篇供剪藏冒烟使用的文章。">
</head><body>
<nav>导航链接不该出现在正文</nav>
<article>
<h1>剪藏冒烟文章</h1>
<p>开头一段，包含 <strong>粗体</strong>、<em>斜体</em>、<del>删除</del>、<mark>高亮</mark>、<u>下划线</u>、<code>行内代码</code> 与一个 <a href="/target(1).html?a=剪 藏">带括号链接</a>。</p>
<p>补充段落一。${"这一段用来把正文长度拉过可抽取判定的阈值，讲述一个完整的小故事，起承转合都要有。".repeat(3)}</p>
<p>补充段落二。${"剪藏工具面对的真实网页远比测试页面复杂，正文抽取永远是在精确与召回之间做权衡，这也是保留整页与选区两种模式的原因。".repeat(3)}</p>
<ul>
  <li>列表项一</li>
  <li>列表项二
    <ul><li>子项 A</li></ul>
  </li>
</ul>
<ul>
  <li><input type="checkbox" checked>已完成事项</li>
  <li><input type="checkbox">待办事项</li>
</ul>
<blockquote><p>引用内容第一行</p><p>引用内容第二行</p></blockquote>
<table><thead><tr><th>列一</th><th>列二</th></tr></thead>
<tbody><tr><td>a</td><td>b</td></tr><tr><td>c|管道</td><td>d</td></tr></tbody></table>
<pre><code class="language-go">fmt.Println("hello")
fmt.Println("world")</code></pre>
<hr>
<figure><img data-src="/img/tea.png" alt="配图"><figcaption>这是一张配图</figcaption></figure>
<p id="article-end">结尾段落。</p>
</article>
<footer>页脚不该出现</footer>
</body></html>`;
}

function selectionHtml() {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>选区冒烟页</title></head><body>
<p>选区之外的段落。</p>
<p id="sel-target">这是<b>被选中</b>的内容，带 <a href="/link.html">一个链接</a>。</p>
<p>另一段不选的内容。</p>
</body></html>`;
}

function thinHtml() {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>薄页</title></head>
<body><div>短内容</div></body></html>`;
}

async function startFixtureServer(port) {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    if (url.pathname === "/img/tea.png") {
      response.writeHead(200, { "content-type": "image/png", "content-length": PNG_BYTES.length });
      response.end(PNG_BYTES);
      return;
    }
    if (url.pathname === "/article") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(articleHtml(port));
      return;
    }
    if (url.pathname === "/target(1).html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<html><body>括号目标页</body></html>");
      return;
    }
    if (url.pathname === "/sel-page") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(selectionHtml());
      return;
    }
    if (url.pathname === "/thin") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(thinHtml());
      return;
    }
    if (url.pathname === "/link.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<html><body>链接目标页</body></html>");
      return;
    }
    response.writeHead(404);
    response.end("not found");
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return server;
}

function memoryStorage() {
  const data = new Map();
  return {
    async get(key) { return data.has(key) ? { [key]: data.get(key) } : {}; },
    async set(patch) { for (const [k, v] of Object.entries(patch)) data.set(k, v); },
  };
}

async function readText(relativePath) {
  return fs.promises.readFile(path.join(EXTENSION_DIR, relativePath), "utf8");
}

// ---------- A 段：真实内核 + 桩抽取跑管线 ----------

async function sectionA(fixturePort) {
  console.log("A 段：真实内核保存管线");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-clipper-kernel-"));
  const kernelPort = await freePort();
  const kernel = spawn(RUST_BIN, ["serve", "--port", String(kernelPort), "--data", dataDir], { stdio: "ignore" });
  let exitCode = null;
  kernel.on("exit", (code) => { exitCode = code; });

  const lib = (name) => import(pathToFileURL(path.join(EXTENSION_DIR, "src", "lib", name)).href);
  const { createKernelClient } = await lib("kernel-client.js");
  const { createSettings } = await lib("settings.js");
  const { createHistory, normalizeUrl } = await lib("history.js");
  const { createImageLocalizer } = await lib("localize-images.js");
  const { runSavePipeline } = await lib("clip.js");

  let kernelReady = false;
  try {
    kernelReady = await waitFor(async () => (await apiOnce(kernelPort, "GET", "/api/health")).status === 200, 30000);
    if (!kernelReady) {
      console.error("  FAIL 内核启动失败，A 段未跑（exit=", exitCode, "）");
      failed += 1;
      return { kernelPort: null, dataDir };
    }
    const kernelClient = createKernelClient({ baseUrl: `http://127.0.0.1:${kernelPort}` });
    const storage = memoryStorage();
    const settings = createSettings({ storage });
    const history = createHistory({ storage: memoryStorage() });
    const localizer = createImageLocalizer({
      upload: (dataUrl, name) => kernelClient.uploadAsset(dataUrl, name),
      limits: { totalMs: 30000 },
    });

    const extraction = {
      title: "剪藏冒烟文章",
      markdown: [
        "## 小节标题",
        "",
        "- 列表项一",
        "- 列表项二",
        "    - 子项 A",
        "",
        "| 列一 | 列二 |",
        "| --- | --- |",
        "| a | b |",
        "",
        "```go",
        "fmt.Println(\"hello\")",
        "```",
        "",
        `![配图](http://127.0.0.1:${fixturePort}/img/tea.png)`,
        "",
        "带 **强调** 的正文段落。",
      ].join("\n"),
      meta: {
        url: `http://127.0.0.1:${fixturePort}/article`,
        byline: "冒烟作者",
        publishedTime: "2026-12-01",
      },
    };

    const result = await runSavePipeline({
      extraction,
      options: { title: "剪藏冒烟", tags: "冒烟标签", note: "冒烟批注" },
      deps: { kernel: kernelClient, settings, history, localizer },
    });

    check("A1 管线返回文档 id", Boolean(result.docId), JSON.stringify(result));
    check("A2 首次保存自动创建专用笔记本", result.notebookCreated === true && Boolean(result.notebookId));
    check("A3 图片本地化 1 张", result.images && result.images.localized === 1, JSON.stringify(result.images));

    const docRes = await api(kernelPort, "GET", `/api/docs/${result.docId}`);
    const doc = docRes.data;
    check("A4 文档是普通 doc（未被误判成数据库/插件文档）", doc.kind === "doc", doc.kind);
    check("A5 文档标题", doc.title === "剪藏冒烟", doc.title);

    const blocks = doc.blocks || [];
    const callout = blocks.find((b) => b.type === "callout");
    check("A6 来源块是 NOTE 提示块", callout && callout.data && callout.data.preset === "NOTE", JSON.stringify(callout));
    check("A7 来源块带原文链接", callout && JSON.stringify(callout.children).includes(`[剪藏冒烟文章](http://127.0.0.1:${fixturePort}/article)`));
    check("A8 heading h2 落库", blocks.some((b) => b.type === "heading" && b.subtype === "h2" && b.content === "小节标题"));
    const list = blocks.find((b) => b.type === "list");
    check("A9 列表嵌套落库", list && list.children.length === 2 && list.children[1].children && list.children[1].children[0].children[0].content === "子项 A", JSON.stringify(list));
    const table = blocks.find((b) => b.type === "table");
    check("A10 表格落库", table && JSON.stringify(table.data.rows) === JSON.stringify([["列一", "列二"], ["a", "b"]]), JSON.stringify(table && table.data.rows));
    const code = blocks.find((b) => b.type === "code");
    check("A11 代码块带语言", code && code.data && code.data.lang === "go" && code.content.includes("fmt.Println"), JSON.stringify(code && code.data));
    const image = blocks.find((b) => b.type === "image");
    check("A12 图片块指向上传资产（sha256 一致）", image && image.data && image.data.assetId === PNG_SHA256, JSON.stringify(image && image.data));
    check("A13 资产文件已落盘", fs.existsSync(path.join(dataDir, "assets", PNG_SHA256)) && fs.existsSync(path.join(dataDir, "assets", `${PNG_SHA256}.json`)));
    check("A14 批注进正文", blocks.some((b) => b.type === "paragraph" && b.content === "冒烟批注"));
    check("A15 标签行进正文", blocks.some((b) => b.type === "paragraph" && b.content.includes("#剪藏#") && b.content.includes("#冒烟标签#")));

    const tagsRes = await api(kernelPort, "GET", "/api/tags");
    const tagNames = JSON.stringify(tagsRes.data.tags || []);
    check("A16 标签索引含 剪藏 与 冒烟标签", tagNames.includes("剪藏") && tagNames.includes("冒烟标签"), tagNames);

    const historyHit = await history.lookup(`http://127.0.0.1:${fixturePort}/article`);
    check("A17 本地历史按规范化 URL 记录", historyHit && historyHit.docId === result.docId, JSON.stringify(historyHit));
    check("A18 规范化剥掉追踪参数", normalizeUrl("http://a.b/x?utm_source=1&id=2") === "http://a.b/x?id=2");

    const prefs = await settings.get();
    check("A19 偏好回写笔记本", prefs.lastNotebookId === result.notebookId);

    // 二次保存同图 → sha256 去重
    const dedupUpload = await kernelClient.uploadAsset(`data:image/png;base64,${PNG_BASE64}`, "again.png");
    check("A20 重复上传命中去重", dedupUpload.deduped === true, JSON.stringify(dedupUpload));

    return { kernelPort, dataDir, kernel, client: kernelClient, notebookId: result.notebookId };
  } finally {
    if (!kernelReady) { try { kernel.kill(); } catch { /* ignore */ } }
  }
}

// ---------- B 段：无头 Edge 验抽取（不装扩展） ----------

async function sectionB(fixturePort) {
  console.log("B 段：无头 Edge 抽取与转换");
  const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!edge) {
    console.error("  SKIP 找不到 Edge，B 段未跑");
    return { skipped: true };
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-clipper-edge-"));
  const cdpPort = await freePort();
  const browser = spawn(edge, [
    "--headless=new", `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions",
    "--window-size=1200,900", "about:blank",
  ], { stdio: "ignore" });

  let cdp = null;
  try {
    await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      return Array.isArray(await response.json());
    }, 20000);

    const created = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
    cdp = new Cdp(created.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    // 注入内容脚本文件（页面世界按顺序执行）
    const files = [
      "vendor/@mozilla/readability/Readability.js",
      "vendor/@mozilla/readability/Readability-readerable.js",
      "src/shared/inline-markdown.js",
      "src/content/dom-to-markdown.js",
      "src/content/extract.js",
    ];
    const sources = [];
    for (const file of files) sources.push(await readText(file));

    async function openPage(pathname) {
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${fixturePort}${pathname}` });
      await waitFor(async () => {
        const result = await cdp.eval("document.readyState");
        return result === "complete";
      }, 15000);
      for (const source of sources) {
        await cdp.eval(source);
      }
    }

    // 文章页
    await openPage("/article");
    const probe = await cdp.eval("BNClipper.extract.probe()");
    check("B1 探针取到标题与作者", probe && probe.title === "剪藏冒烟文章" && probe.byline === "冒烟作者", JSON.stringify(probe && probe.title));
    check("B2 探针判定可抽取", probe && probe.canExtract === true, JSON.stringify(probe && probe.canExtract));
    check("B3 非受限页", probe && probe.restricted === false);

    const article = await cdp.eval("BNClipper.extract.clipArticle()");
    check("B4 文章模式产出正文", article && article.markdown.includes("开头一段"), article ? article.markdown.slice(0, 80) : "null");
    check("B5 与文档标题相同的 h1 已去重", article && !article.markdown.includes("# 剪藏冒烟文章"));
    check("B6 行内样式保真", article && article.markdown.includes("**粗体**") && article.markdown.includes("*斜体*") && article.markdown.includes("~~删除~~") && article.markdown.includes("==高亮==") && article.markdown.includes("<u>下划线</u>") && article.markdown.includes("`行内代码`"), article ? article.markdown.slice(0, 300) : "");
    check("B7 括号链接被编码", article && article.markdown.includes("](http://127.0.0.1:" + fixturePort + "/target%281%29.html?a=%E5%89%AA%20%E8%97%8F)"), article ? article.markdown : "");
    check("B9 嵌套列表四空格缩进", article && article.markdown.includes("- 列表项二\n    - 子项 A"), article ? article.markdown : "");
    check("B10 表格与管道转义", article && article.markdown.includes("| 列一 | 列二 |") && article.markdown.includes("| c\\|管道 | d |"), article ? article.markdown : "");
    check("B11 代码围栏带语言", article && article.markdown.includes("```go\nfmt.Println(\"hello\")"), article ? article.markdown : "");
    check("B12 引用块", article && article.markdown.includes("> 引用内容第一行") && article.markdown.includes("> 引用内容第二行"));
    check("B13 懒加载图回填为绝对地址", article && article.markdown.includes(`![配图](http://127.0.0.1:${fixturePort}/img/tea.png)`), article ? article.markdown : "");
    check("B14 图注紧贴图片行", article && article.markdown.includes("![配图](http://127.0.0.1:" + fixturePort + "/img/tea.png)\n这是一张配图"));
    check("B15 噪音剥离", article && !article.markdown.includes("导航链接") && !article.markdown.includes("页脚不该出现"));

    const fullPage = await cdp.eval("BNClipper.extract.clipFullPage()");
    check("B16 整页模式产出且剥噪音", fullPage && fullPage.markdown.includes("结尾段落") && !fullPage.markdown.includes("导航链接"));
    // Readability 会剥掉 checkbox 输入框，待办列表靠整页模式保真
    check("B16b 整页模式待办列表落 Markdown", fullPage && fullPage.markdown.includes("- [x] 已完成事项") && fullPage.markdown.includes("- [ ] 待办事项"), fullPage ? fullPage.markdown.slice(-600) : "");

    // 选区页
    await openPage("/sel-page");
    await cdp.eval(`(() => {
      const target = document.getElementById("sel-target");
      const range = document.createRange();
      range.selectNodeContents(target);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    })()`);
    const selection = await cdp.eval("BNClipper.extract.clipSelection()");
    check("B17 选区只含选中内容", selection && selection.markdown.includes("被选中") && !selection.markdown.includes("选区之外"), selection ? selection.markdown : "");
    check("B18 选区内链接保留", selection && selection.markdown.includes("](http://127.0.0.1:" + fixturePort + "/link.html)"), selection ? selection.markdown : "");

    // 薄页：不可抽取
    await openPage("/thin");
    const thinProbe = await cdp.eval("BNClipper.extract.probe()");
    check("B19 薄页判定不可抽取", thinProbe && thinProbe.canExtract === false, JSON.stringify(thinProbe && thinProbe.canExtract));
    const thinArticle = await cdp.eval("BNClipper.extract.clipArticle()");
    check("B20 薄页文章模式退 null", thinArticle === null, String(thinArticle));

    return { cdpPort, browser, cdp, profile, fixtureTabId: null };
  } catch (error) {
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    try { browser.kill(); } catch { /* ignore */ }
    throw error;
  }
}

// ---------- C 段：真实扩展接线 ----------

async function sectionC(kernelPort, fixturePort) {
  console.log("C 段：真实扩展接线（弹窗 / 设置页 / 快速剪藏）");
  const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!edge) {
    console.error("  SKIP 找不到 Edge，C 段跳过");
    return { skipped: true };
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-clipper-ext-"));
  const cdpPort = await freePort();
  // --enable-unsafe-extension-debugging：为 CDP Extensions.loadUnpacked 回退路准备的开关
  const browser = spawn(edge, [
    "--headless=new", `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`, "--no-first-run",
    `--disable-extensions-except=${EXTENSION_DIR}`, `--load-extension=${EXTENSION_DIR}`,
    "--enable-unsafe-extension-debugging",
    "--window-size=1200,900", "about:blank",
  ], { stdio: "ignore" });

  const findTargets = async () => {
    const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    return response.json();
  };

  // Edge 自带一堆内置扩展（thunk.js、background.rollup.js 等）——必须精确匹配本扩展的 SW，
  // 且连接后验证上下文可用（早期瞬态目标的 evaluate 会报 chrome is not defined）
  const findOwnSw = async () => {
    const targets = await findTargets();
    return targets.find((t) => t.type === "service_worker" && t.url.endsWith("/src/background.js")) || null;
  };

  let swTarget = null;
  await waitFor(async () => {
    swTarget = await findOwnSw();
    return Boolean(swTarget);
  }, 20000, 250);

  let usedFallback = false;
  if (!swTarget) {
    // 回退：CDP Extensions.loadUnpacked
    try {
      const version = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.json());
      const browserCdp = new Cdp(version.webSocketDebuggerUrl);
      await browserCdp.ready;
      await browserCdp.send("Extensions.loadUnpacked", { path: EXTENSION_DIR });
      browserCdp.close();
      usedFallback = true;
      await waitFor(async () => {
        swTarget = await findOwnSw();
        return Boolean(swTarget);
      }, 15000, 250);
    } catch (error) {
      console.error("  loadUnpacked 回退也失败：", error.message);
    }
  }

  if (!swTarget) {
    console.error("  SKIP 本机浏览器不支持加载未打包扩展（--load-extension 与 CDP 回退均失败），C 段跳过");
    try { browser.kill(); } catch { /* ignore */ }
    return { skipped: true, fallbackTried: true };
  }
  if (usedFallback) console.log("  （--load-extension 不可用，经 CDP Extensions.loadUnpacked 装载）");

  const extensionId = new URL(swTarget.url).host;

  // SW 目标刚出现时首个执行上下文可能还没就绪（evaluate 得到 chrome undefined），
  // 且 Runtime.enable 会破坏 Edge 对 worker 目标的 evaluate 响应——这里只做「连接 → 验活 → 失败重连」。
  let swCdp = null;
  const connectSw = async () => {
    const fresh = await findOwnSw();
    if (!fresh) return false;
    const candidate = new Cdp(fresh.webSocketDebuggerUrl);
    await candidate.ready;
    let id = null;
    try {
      id = await candidate.eval("typeof chrome !== 'undefined' && chrome.runtime ? chrome.runtime.id : null");
    } catch {
      id = null;
    }
    if (id === extensionId) {
      if (swCdp) { try { swCdp.close(); } catch { /* ignore */ } }
      swCdp = candidate;
      return true;
    }
    candidate.close();
    return false;
  };
  await waitFor(connectSw, 20000, 400);

  try {
    check("C1 扩展已装载", Boolean(extensionId), swTarget.url);
    check("C1b SW 上下文可用", Boolean(swCdp));

    // 配置指向冒烟内核（内核端口，不是 fixture 端口）
    await swCdp.eval(`chrome.storage.local.set({ bnSettings: { customBaseUrl: "http://127.0.0.1:${kernelPort}", autoDiscover: false, localizeImages: true, defaultTags: "剪藏" } })`, { awaitPromise: true });

    // 打开 fixture 页签（探针/剪藏目标）；CDP 的 target id 与 chrome.tabs 的数字 id 不同源，
    // 且 headless 下新页签不一定是活动页签——遍历页签注入 location.href 精确匹配（无 tabs 权限拿不到 url）
    await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`http://127.0.0.1:${fixturePort}/article`)}`, { method: "PUT" }).then((r) => r.json());
    let fixtureTabId = null;
    await waitFor(async () => {
      const tabIds = await swCdp.eval("chrome.tabs.query({}).then((tabs) => tabs.map((t) => t.id)).catch(() => [])", { awaitPromise: true });
      for (const id of tabIds || []) {
        const href = await swCdp.eval(
          `chrome.scripting.executeScript({ target: { tabId: ${JSON.stringify(id)} }, func: () => location.href }).then((r) => (r[0] && r[0].result) || null).catch(() => null)`,
          { awaitPromise: true }
        );
        if (href === `http://127.0.0.1:${fixturePort}/article`) {
          fixtureTabId = id;
          return true;
        }
      }
      return false;
    }, 20000, 300);
    check("C1b 拿到 fixture 页签 id", typeof fixtureTabId === "number", String(fixtureTabId));
    // href 在导航开始时就存在，title 要等页面加载完——探针前先等 readyState
    await waitFor(async () => {
      const ready = await swCdp.eval(
        `chrome.scripting.executeScript({ target: { tabId: ${JSON.stringify(fixtureTabId)} }, func: () => document.readyState }).then((r) => (r[0] && r[0].result) || "").catch(() => "")`,
        { awaitPromise: true }
      );
      return ready === "complete";
    }, 15000, 200);

    // 打开弹窗页签（?tab= 指定目标页签）
    const popupTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/src/popup/popup.html?tab=${fixtureTabId}`)}`, { method: "PUT" }).then((r) => r.json());
    const popupCdp = new Cdp(popupTab.webSocketDebuggerUrl);
    await popupCdp.ready;
    await popupCdp.send("Runtime.enable");

    const popupReady = await waitFor(async () => {
      try {
        return await popupCdp.eval("Boolean(document.getElementById('btn-save'))");
      } catch {
        return false;
      }
    }, 15000);
    check("C2 弹窗页在页签中打开且渲染", popupReady === true);

    const connected = await waitFor(async () => {
      try {
        return await popupCdp.eval("document.getElementById('status-dot').classList.contains('on')");
      } catch {
        return false;
      }
    }, 15000);
    check("C3 弹窗连上内核", connected === true);

    const titleFilled = await waitFor(async () => {
      try {
        return await popupCdp.eval("(document.getElementById('title').value || '').length > 0");
      } catch {
        return false;
      }
    }, 15000);
    check("C4 探针填了标题", titleFilled === true);
    const popupTitle = await popupCdp.eval("document.getElementById('title').value").catch(() => "");
    check("C4b 标题来自 fixture 页（非错误页签）", popupTitle === "剪藏冒烟文章", popupTitle);

    const selectionModeOn = await popupCdp.eval("document.querySelector('.mode-chip[data-mode=article]').classList.contains('selected')");
    check("C5 默认文章模式选中", selectionModeOn === true);

    // 改标题并保存
    await popupCdp.eval("document.getElementById('title').value = 'C 段弹窗保存'");
    await popupCdp.eval("document.getElementById('btn-save').click()");
    const saved = await waitFor(async () => {
      try {
        return await popupCdp.eval("!document.getElementById('success').classList.contains('hidden')");
      } catch {
        return false;
      }
    }, 30000);
    check("C6 弹窗保存成功", saved === true);

    const docFound = await waitFor(async () => {
      const res = await api(kernelPort, "GET", "/api/docs");
      const docs = res.data.docs || [];
      return docs.some((d) => d.title === "C 段弹窗保存");
    }, 15000);
    check("C7 文档落库（标题可查）", docFound === true);
    // 防虚过：正文必须是 fixture 文章的抽取结果，不是空文档
    const savedDoc = (await api(kernelPort, "GET", "/api/docs")).data.docs.find((d) => d.title === "C 段弹窗保存");
    const savedDetail = savedDoc ? await api(kernelPort, "GET", `/api/docs/${savedDoc.id}`) : null;
    const savedBlocks = savedDetail ? savedDetail.data.blocks || [] : [];
    check("C7b 正文来自真实抽取", savedBlocks.some((b) => b.type === "paragraph" && (b.content || "").includes("开头一段")), JSON.stringify(savedBlocks).slice(0, 200));

    // 快速书签 + 角标（书签指向 fixture 地址，落库走内核）
    const quick = await popupCdp.eval(`chrome.runtime.sendMessage({ type: "clip", tabId: ${JSON.stringify(fixtureTabId)}, mode: "bookmark", options: { url: "http://127.0.0.1:${fixturePort}/article", title: "C 段快速书签", fromQuick: true } }).then((r) => r, (e) => ({ ok: false, error: String(e) }))`, { awaitPromise: true });
    check("C8 快速书签保存成功", quick && quick.ok === true, JSON.stringify(quick));
    const bookmarkFound = await waitFor(async () => {
      const res = await api(kernelPort, "GET", "/api/docs");
      return (res.data.docs || []).some((d) => d.title === "C 段快速书签");
    }, 15000);
    check("C9 快速书签文档落库", bookmarkFound === true);
    const badge = await swCdp.eval(`chrome.action.getBadgeText({ tabId: ${JSON.stringify(fixtureTabId)} }).then((v) => v)`, { awaitPromise: true });
    check("C10 角标反馈 ✓", badge === "✓", String(badge));

    // 设置页
    const optionsTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/src/options/options.html`)}`, { method: "PUT" }).then((r) => r.json());
    const optionsCdp = new Cdp(optionsTab.webSocketDebuggerUrl);
    await optionsCdp.ready;
    const optionsReady = await waitFor(async () => {
      try {
        return await optionsCdp.eval("Boolean(document.getElementById('btn-test'))");
      } catch {
        return false;
      }
    }, 15000);
    check("C11 设置页渲染", optionsReady === true);
    await optionsCdp.eval("document.getElementById('btn-test').click()");
    const testOk = await waitFor(async () => {
      try {
        const text = await optionsCdp.eval("document.getElementById('test-result').textContent");
        return text.includes("连接成功") || text.includes("Connected");
      } catch {
        return false;
      }
    }, 15000);
    check("C12 测试连接显示版本与空间", testOk === true);

    // 关掉图片本地化偏好（自动保存防抖 300ms）
    await optionsCdp.eval("document.getElementById('localize-images').click()");
    await sleep(700);
    const stored = await swCdp.eval("chrome.storage.local.get({ bnSettings: {} }).then((v) => v.bnSettings)", { awaitPromise: true });
    check("C13 设置改动持久化", stored && stored.localizeImages === false, JSON.stringify(stored));

    popupCdp.close();
    optionsCdp.close();
    return { skipped: false, browser };
  } finally {
    if (swCdp) swCdp.close();
  }
}

// ---------- 主流程 ----------

async function main() {
  const fixturePort = await freePort();
  const fixture = await startFixtureServer(fixturePort);
  let kernelHandle = null;
  let browserB = null;
  let browserC = null;
  let cSkipped = false;
  try {
    kernelHandle = await sectionA(fixturePort);
    try {
      const b = await sectionB(fixturePort);
      browserB = b && b.browser;
    } catch (error) {
      console.error("  B 段异常：", error.message);
      failed += 1;
    }
    if (kernelHandle.kernelPort) {
      try {
        const c = await sectionC(kernelHandle.kernelPort, fixturePort);
        browserC = c && c.browser;
        cSkipped = Boolean(c && c.skipped);
      } catch (error) {
        console.error("  C 段异常：", error.message);
        failed += 1;
      }
    }
  } finally {
    if (kernelHandle && kernelHandle.kernel) { try { kernelHandle.kernel.kill(); } catch { /* ignore */ } }
    if (browserB) { try { browserB.kill(); } catch { /* ignore */ } }
    if (browserC) { try { browserC.kill(); } catch { /* ignore */ } }
    try { fixture.close(); } catch { /* ignore */ }
    try { fs.rmSync(kernelHandle && kernelHandle.dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\n共 ${passed + failed} 项：通过 ${passed}，失败 ${failed}${cSkipped ? "（C 段跳过，单独退出码）" : ""}`);
  if (failed > 0) {
    process.exitCode = 1;
  } else if (cSkipped) {
    process.exitCode = 2;
  }
  setTimeout(() => process.exit(process.exitCode || 0), 300);
}

main().catch((error) => {
  console.error("冒烟异常终止：", error);
  process.exit(1);
});
