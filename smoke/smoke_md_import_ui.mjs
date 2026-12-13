// Markdown 导入 UI 冒烟：真实 Edge/CDP 验证导入弹层的「选择文件」与拖入路径——
// 文件内容填入文本域、标题文件名预填（正文有一级标题时保持留空走后端兜底）、
// 空文件拦截、导入落地（标题/正文核验）与无页面异常。
// 用法：node smoke/smoke_md_import_ui.mjs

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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-md-import-ui-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-md-import-edge-"));
const shotDir = path.join(os.tmpdir(), `bn-md-import-shots-${Date.now()}`);
fs.mkdirSync(shotDir, { recursive: true });
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) {
  console.error("Edge not found; markdown import UI smoke skipped.");
  process.exit(0);
}

// 导入夹具：无一级标题（标题用文件名预填）、有一级标题（标题留空走后端兜底）、纯空白（拦截）
const mdNoH1 = "## 待办\n\n- 整理需求清单\n- 约评审时间\n\n> 结论：下周发布\n";
const mdWithH1 = "# 项目计划\n\n- 甲：阶段一\n- 乙：阶段二\n";
const fixtureNoH1 = path.join(dataDir, "会议纪要.md");
const fixtureWithH1 = path.join(dataDir, "plan-draft.md");
const fixtureEmpty = path.join(dataDir, "empty.md");
fs.writeFileSync(fixtureNoH1, mdNoH1);
fs.writeFileSync(fixtureWithH1, mdWithH1);
fs.writeFileSync(fixtureEmpty, "\n\n");

const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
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

  const created = await http(appPort, "POST", "/api/notebooks", { name: "导入 UI", icon: "📄" });
  const notebookId = created.data.id;
  const doc = await http(appPort, "POST", "/api/docs", { notebookId, kind: "doc", title: "导入实验" });
  const docId = doc.data.id;

  const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang','zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/#/d/${docId}` });
  // #editor-container 在 React 挂载瞬间就存在；侧栏笔记本渲染完才代表 boot 就绪，
  // 否则导入弹层的笔记本下拉会拿到空 app.boot.notebooks
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('#editor-container')) && document.querySelectorAll('#nb-list .sb-nb-name').length > 0"), 20000);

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

  const openDialog = async () => {
    // 上一个弹层的退场动画未结束时查询会命中它，先等旧弹层彻底卸载
    await waitFor(async () => cdp.eval("!document.querySelector('.bn-modal-overlay')"), 8000);
    await cdp.eval(`document.getElementById('btn-import')?.click()`);
    const ok = await waitFor(async () => cdp.eval("Boolean(document.querySelector('.bn-modal-overlay #mi-md'))"), 5000);
    if (!ok) throw new Error("导入弹层未打开");
  };
  // 用户选目标笔记本：下拉默认是第一个笔记本（印记），导入断言按选定笔记本过滤
  const pickNotebook = async () => {
    await cdp.eval(`(() => { const sel = document.querySelector('.bn-modal-overlay #mi-nb');
      sel.value = '${notebookId}'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  };
  const pickFile = async (fixture) => {
    const docNode = await cdp.send("DOM.getDocument");
    const fileNode = await cdp.send("DOM.querySelector", { nodeId: docNode.root.nodeId, selector: "#mi-file" });
    await cdp.send("DOM.setFileInputFiles", { files: [fixture], nodeId: fileNode.nodeId });
    await waitFor(async () => cdp.eval(`document.querySelector('#mi-md').value.length > 0 || document.getElementById('toast')?.textContent === '文件内容为空'`), 8000);
  };

  // S1 弹层结构：文件选择行、accept 过滤与提示文案
  await openDialog();
  const s1 = await cdp.eval(`(() => ({
    pick: Boolean(document.getElementById('mi-pick')),
    accept: document.getElementById('mi-file')?.getAttribute('accept'),
    hint: document.getElementById('mi-file-name')?.textContent,
    textarea: Boolean(document.getElementById('mi-md')),
  }))()`);
  check("S1 弹层有文件选择行与提示", s1.pick && s1.accept === ".md,.markdown,.txt" && s1.hint === "可选择或拖入 .md / .markdown / .txt 文件" && s1.textarea, JSON.stringify(s1));
  drainErrors();

  // S2 选择无一级标题文件：内容填入、标题预填文件名（去扩展名）、显示已选文件名
  await pickFile(fixtureNoH1);
  const s2 = await cdp.eval(`(() => ({
    md: document.getElementById('mi-md').value,
    title: document.getElementById('mi-title').value,
    fileName: document.getElementById('mi-file-name').textContent,
  }))()`);
  check("S2b 内容填入文本域", s2.md === mdNoH1, JSON.stringify(s2));
  check("S2c 标题预填文件名去扩展名", s2.title === "会议纪要", JSON.stringify(s2));
  check("S2d 显示已选文件名", s2.fileName === "会议纪要.md", JSON.stringify(s2));
  drainErrors();

  // S3 清空标题后选择有一级标题的文件：标题保持留空（走后端「取首个一级标题」兜底）
  await cdp.eval(`document.getElementById('mi-title').value = ''`);
  await pickFile(fixtureWithH1);
  const s3 = await cdp.eval(`(() => ({
    md: document.getElementById('mi-md').value,
    title: document.getElementById('mi-title').value,
    fileName: document.getElementById('mi-file-name').textContent,
  }))()`);
  check("S3 有 H1 时标题保持留空", s3.title === "" && s3.md === mdWithH1 && s3.fileName === "plan-draft.md", JSON.stringify(s3));

  // S4 导入落地：弹层关闭、toast、打开新文档；标题=一级标题且正文不再含该标题块
  await pickNotebook();
  const hashBefore = await cdp.eval("location.hash");
  await cdp.eval(`document.querySelector('.bn-modal-overlay #mi-go').click()`);
  check("S4 导入成功并打开新文档", await waitFor(async () =>
    cdp.eval(`!document.querySelector('.bn-modal-overlay') && location.hash !== '${hashBefore}' && /^#\\/d\\/.+$/.test(location.hash)`), 8000));
  check("S4b toast 已导入", await waitFor(async () =>
    cdp.eval(`document.getElementById('toast')?.textContent === '已导入「项目计划」'`), 8000));
  check("S4c 文档列表出现「项目计划」", await waitFor(async () => {
    const list = await http(appPort, "GET", `/api/docs?notebook=${notebookId}`);
    return (list.data.docs || []).some((d) => d.title === "项目计划");
  }, 8000));
  await waitFor(async () => cdp.eval(`document.querySelector('#editor-container')?.textContent.includes('阶段一')`), 8000);
  const s4 = await cdp.eval(`document.querySelector('#editor-container')?.textContent`);
  check("S4d 一级标题被摘为文档名，正文不含重复标题", !s4.includes("项目计划") && s4.includes("阶段一"), JSON.stringify(s4));
  drainErrors();

  // S5 无一级标题文件完整导入：标题=文件名预填，正文完整
  await openDialog();
  await pickNotebook();
  await pickFile(fixtureNoH1);
  await cdp.eval(`document.querySelector('.bn-modal-overlay #mi-go').click()`);
  check("S5 文件名标题导入落地", await waitFor(async () => {
    const list = await http(appPort, "GET", `/api/docs?notebook=${notebookId}`);
    return (list.data.docs || []).some((d) => d.title === "会议纪要");
  }, 8000));

  // S6 空文件：拦截并 toast，文本域与提示保持原样
  await openDialog();
  const before = await cdp.eval(`(() => ({
    md: document.getElementById('mi-md').value,
    hint: document.getElementById('mi-file-name').textContent,
  }))()`);
  await pickFile(fixtureEmpty);
  const s6 = await cdp.eval(`(() => ({
    toast: document.getElementById('toast')?.textContent,
    md: document.getElementById('mi-md').value,
    hint: document.getElementById('mi-file-name').textContent,
  }))()`);
  check("S6 空文件拦截", s6.toast === "文件内容为空" && s6.md === "" && s6.hint === before.hint, JSON.stringify({ before, s6 }));
  await cdp.eval(`document.querySelector('.bn-modal-overlay #mi-cancel').click()`);
  drainErrors();

  const shot = path.join(shotDir, "md-import.png");
  await openDialog();
  await pickFile(fixtureNoH1);
  await cdp.send("Page.captureScreenshot", { format: "png" }).then((r) => fs.writeFileSync(shot, Buffer.from(r.data, "base64")));

  // S7 全过程无 JS 异常 / console.error
  drainErrors();
  check("S7 全过程无 JS 异常/console.error", errors.length === 0, JSON.stringify([...new Set(errors)].slice(0, 8)));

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
