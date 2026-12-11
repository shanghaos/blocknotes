// 多维表格导入 UI 冒烟：真实 Edge/CDP 验证导入弹层、xlsx 解析预览、
// 清空导入落地、表格渲染与防抖保存持久化，以及无页面异常。
// 用法：node smoke/smoke_db_import_ui.mjs

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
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
// xlsx 夹具生成经 web-src 的依赖解析（冒烟目录在 web-src 之外）
const requireFromWebSrc = createRequire(new URL("../web-src/package.json", import.meta.url));
const XLSX = requireFromWebSrc("xlsx");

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
      }, 20000);
    });
  }
  async eval(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result?.value;
  }
}
async function http(port, method, urlPath, body) {
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-import-ui-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-import-edge-"));
const shotDir = path.join(os.tmpdir(), `bn-import-shots-${Date.now()}`);
fs.mkdirSync(shotDir, { recursive: true });
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) {
  console.error("Edge not found; db import UI smoke skipped.");
  process.exit(0);
}

// 导入夹具：两个工作表，首个含数字 / 日期 / 布尔 / 低去重列
const fixturePath = path.join(dataDir, "import-fixture.xlsx");
{
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["任务", "预算", "截止日", "负责人", "完成"],
    ["写周报", 1200.5, new Date(2026, 0, 5), "阿明", "是"],
    ["评审", 300, new Date(2026, 1, 14), "阿明", "否"],
    ["发布", "1,000", new Date(2026, 2, 1), "小李", "是"],
  ]), "任务表");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["占位"]]), "备注表");
  fs.writeFileSync(fixturePath, XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }));
}

const server = spawn(RUST_BIN, ["--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions",
  "--window-size=1500,950", "about:blank",
], { stdio: "ignore" });

let cdp = null;
try {
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    return Array.isArray(await response.json());
  }, 20000);
  await waitFor(async () => (await http(appPort, "GET", "/api/health")).status === 200, 20000);

  const created = await http(appPort, "POST", "/api/notebooks", { name: "导入 UI", icon: "⊞" });
  const notebookId = created.data.id;
  const doc = await http(appPort, "POST", "/api/docs", { notebookId, kind: "database", title: "导入任务" });
  const docId = doc.data.id;

  const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang','zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/#/d/${docId}` });
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('.db-root .db-grid'))"), 20000);

  const errors = [];
  const drainErrors = () => {
    for (const event of cdp.events) {
      if (event.method === "Runtime.exceptionThrown") errors.push(event.params.exceptionDetails?.exception?.description || "exception");
      if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") {
        errors.push(event.params.args?.map((arg) => arg.value ?? arg.description).join(" "));
      }
    }
    cdp.events.length = 0;
  };
  drainErrors();

  // S1 工具栏有导入按钮，点击弹出导入弹层
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.db-toolbar .db-tool-btn')].find((b) => b.textContent.trim() === '导入');
    btn?.click();
    return Boolean(btn);
  })()`);
  check("S1 点击导入打开弹层", await waitFor(async () => cdp.eval("Boolean(document.querySelector('.db-import-drop'))"), 5000));

  // S2 CDP 塞入 xlsx 文件 → 出预览，表头与工作表选择正确，新表默认清空导入
  const docNode = await cdp.send("DOM.getDocument");
  const fileNode = await cdp.send("DOM.querySelector", { nodeId: docNode.root.nodeId, selector: ".db-import-drop input[type=file]" });
  check("S2 弹层内有文件输入", Boolean(fileNode.nodeId));
  await cdp.send("DOM.setFileInputFiles", { files: [fixturePath], nodeId: fileNode.nodeId });
  check("S2b 选择文件后出现预览", await waitFor(async () => cdp.eval("Boolean(document.querySelector('.db-import-preview table'))"), 8000));
  const s2 = await cdp.eval(`(() => ({
    fileName: document.querySelector('.db-import-drop-text')?.textContent,
    sheet: document.querySelector('.db-modal label select')?.value,
    sheetOptions: [...document.querySelectorAll('.db-modal label select option')].map((o) => o.textContent),
    headerCells: [...document.querySelectorAll('.db-import-preview th')].map((th) => th.textContent),
    previewRow1: [...document.querySelectorAll('.db-import-preview tbody tr')][0]?.textContent,
    replaceChecked: document.querySelectorAll('.db-import-modes input[type=radio]')[1]?.checked,
    stats: document.querySelector('.db-import-stats')?.textContent,
  }))()`);
  check("S2c 文件名与工作表下拉正确", s2.fileName === "import-fixture.xlsx" && s2.sheet === "任务表" && s2.sheetOptions.join("/") === "任务表/备注表", JSON.stringify(s2));
  check("S2d 预览表头与数据行", s2.headerCells.join("|") === "任务|预算|截止日|负责人|完成" && s2.previewRow1.includes("写周报") && s2.previewRow1.includes("2026-01-05"), JSON.stringify(s2));
  check("S2e 新表默认清空导入", s2.replaceChecked === true, JSON.stringify(s2));
  check("S2f 行数统计（含表头 4 行）", s2.stats?.replace(/\s/g, "").includes("4行"), s2.stats);
  drainErrors();

  // S3 确认导入 → 网格渲染导入记录
  await cdp.eval(`document.querySelector('.db-modal-actions button.primary')?.click()`);
  check("S3 弹层关闭且网格出现导入数据", await waitFor(async () =>
    cdp.eval("!document.querySelector('.db-import-drop') && document.querySelector('.db-grid')?.textContent.includes('写周报')"), 8000));
  const s3 = await cdp.eval(`(() => ({
    rows: document.querySelectorAll('.db-grid tbody tr').length,
    dateCell: [...document.querySelectorAll('.db-grid tbody td')].some((td) => td.textContent === '2026-01-05'),
  }))()`);
  check("S3b 替换后只有导入的 3 行记录", s3.rows === 3, JSON.stringify(s3));
  check("S3c 日期零填充渲染", s3.dateCell === true);
  drainErrors();

  // S4 防抖保存落盘：REST 读回的字段数 / 记录数与导入结果一致
  // （waitFor 只返回布尔，数据需等待后再取一次）
  check("S4 导入结果持久化（5 字段 3 记录）", await waitFor(async () => {
    const result = await http(appPort, "GET", `/api/docs/${docId}/database`);
    const database = result.data?.database;
    return database?.fields?.length === 5 && database?.records?.length === 3;
  }, 20000));
  const s4 = await http(appPort, "GET", `/api/docs/${docId}/database`).then((r) => r.data?.database);
  if (s4) {
    const budget = s4.fields.find((f) => f.name === "预算");
    const due = s4.fields.find((f) => f.name === "截止日");
    const done = s4.fields.find((f) => f.name === "完成");
    const firstRow = s4.records[0].values;
    check("S4b 字段类型与值落盘", budget?.type === "number" && due?.type === "date" && done?.type === "checkbox"
      && firstRow[budget.id] === 1200.5 && firstRow[due.id] === "2026-01-05" && firstRow[done.id] === true,
      JSON.stringify({ fields: s4.fields, firstRow }));
  }

  const shot = path.join(shotDir, "db-import.png");
  await cdp.send("Page.captureScreenshot", { format: "png" }).then((r) => fs.writeFileSync(shot, Buffer.from(r.data, "base64")));

  // S5 全过程无 JS 异常 / console.error
  drainErrors();
  check("S5 全过程无 JS 异常/console.error", errors.length === 0, JSON.stringify([...new Set(errors)].slice(0, 8)));

  console.log(`\n截图: ${shot}`);
  console.log(`\n=== 结果: ${passed} passed, ${failed} failed ===`);
} catch (err) {
  console.error("SMOKE ERROR", err);
  process.exitCode = 1;
} finally {
  try { cdp?.ws.close(); } catch { /* noop */ }
  browser.kill("SIGKILL");
  server.kill("SIGKILL");
  setTimeout(() => process.exit(process.exitCode || (failed ? 1 : 0)), 300);
}
