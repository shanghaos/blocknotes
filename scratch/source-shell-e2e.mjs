// 桌面壳端到端手验（所在目录，docs/2026-12-26-blocknotes-source-dir-pane.zh-CN.md）：
// 用隔离数据目录起一份「独立应用标识」的测试壳（TAURI_CONFIG 改 identifier，单实例锁不与
// 正在运行的安装版冲突——安装版常驻时，同标识的开发态壳带文件参数启动会把参数转发给安装版、
// 导进用户真实空间），走系统级文件关联的两条路——冷启动带文件参数、第二实例转发——
// 断言：源路径记进文档 attrs、左栏自动展开、同一文件再开一次回到已导入的那篇、--quit 收尾。
// 用法：BLOCKNOTES_SHELL_BIN=<独立标识的壳> BLOCKNOTES_KERNEL_PATH=<新内核> node scratch/source-shell-e2e.mjs
// 会在桌面上短暂弹出一个印记窗口。
// 第一步不带参数启动做安全闸：确认内核是本实例拉起的，才继续带文件参数的步骤。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHELL = process.env.BLOCKNOTES_SHELL_BIN || path.join(repo, "desktop", "target", "debug", "blocknotes-desktop.exe");
const KERNEL = path.resolve(process.env.BLOCKNOTES_KERNEL_PATH || path.join(repo, "rust", "target", "release", "blocknotes.exe"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
async function waitFor(fn, ms = 30000, step = 300) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(step); } return false; }
let passed = 0; let failed = 0;
const check = (name, ok, extra = "") => { if (ok) { passed += 1; console.log(`  ok ${name}`); } else { failed += 1; console.log(`  FAIL ${name} ${extra}`); } };
if (!fs.existsSync(SHELL)) { console.error(`壳二进制不存在：${SHELL}（先 cd desktop && cargo build）`); process.exit(2); }
if (!fs.existsSync(KERNEL)) { console.error(`内核不存在：${KERNEL}`); process.exit(2); }

class Cdp {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.mid = 0; this.pending = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = (event) => { const msg = JSON.parse(event.data); if (msg.id && this.pending.has(msg.id)) { this.pending.get(msg.id)(msg); this.pending.delete(msg.id); } };
  }
  send(method, params = {}) { return new Promise((resolve) => { const id = ++this.mid; this.pending.set(id, resolve); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text || "eval failed");
    return res.result?.result?.value;
  }
}

const root = fs.mkdtempSync(path.join(repo, "scratch", "source-e2e-"));
const data = path.join(root, "data");
const notes = path.join(root, "notes");
fs.mkdirSync(notes, { recursive: true });
fs.writeFileSync(path.join(notes, "a.md"), "# 壳端到端甲\n\n正文\n");
fs.writeFileSync(path.join(notes, "b.md"), "乙的正文，没有一级标题\n");
const a = path.join(notes, "a.md"); const b = path.join(notes, "b.md");
const shellPort = await freePort();
const cdpPort = await freePort();
const env = { ...process.env, BLOCKNOTES_DATA: data, BLOCKNOTES_KERNEL_PATH: KERNEL, BLOCKNOTES_SHELL_PORT: String(shellPort),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}` };
delete env.BLOCKNOTES_SHELL_URL; delete env.BLOCKNOTES_SHELL_KEEP_KERNEL;
const api = async (method, url, body) => {
  const res = await fetch(`http://127.0.0.1:${shellPort}${url}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const launch = (args) => spawn(SHELL, args, { env, stdio: ["ignore", "ignore", fs.openSync(path.join(root, "shell-stderr.log"), "a")], cwd: repo });
// 等壳进程真正退出：--quit 之后进程还要收尾（停内核、收托盘），这期间再启动会被当成第二实例转发给正在退出的旧实例
const waitExit = (child) => new Promise((resolve) => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once("exit", resolve); });

let cdp = null; let shell = null;
try {
  // 安全闸：先不带参数启动，确认本实例自己拉起了内核（= 单实例锁独立于安装版）。
  // 过不了就不往下走——带文件参数启动若被转发给安装版，会导进用户真实空间。
  shell = launch([]);
  check("安全闸：测试壳拉起自己的内核（单实例锁独立于安装版）", await waitFor(async () => (await api("GET", "/api/health")).status === 200, 90000));
  if (failed) throw new Error("安全闸未过：不带参数启动也没拉起内核，多半是单实例标识与运行中的安装版相同，中止");
  check("内核是本次指定的新构建", await waitFor(async () => (await api("GET", "/api/extensions/catalog")).data?.catalogVersion === 9, 20000));
  launch(["--quit"]);
  await waitExit(shell);
  check("安全闸实例已退出", await waitFor(async () => { try { await fetch(`http://127.0.0.1:${shellPort}/api/health`); return false; } catch { return true; } }, 40000));
  shell = null;
  await sleep(1000);

  // A. 冷启动带文件参数（印记没开着时双击 .md）
  shell = launch([a]);
  check("壳拉起内核（隔离数据目录）", await waitFor(async () => (await api("GET", "/api/health")).status === 200, 60000));
  check("内核是本次指定的新构建", await waitFor(async () => (await api("GET", "/api/extensions/catalog")).data?.catalogVersion === 9, 20000));
  let target = null;
  check("主窗页面可经 CDP 连上", await waitFor(async () => {
    const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    target = list.find((t) => t.type === "page" && String(t.url).startsWith(`http://127.0.0.1:${shellPort}`));
    return Boolean(target);
  }, 60000));
  cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.connect();
  const evalPage = (expr) => cdp.eval(expr);
  check("页面就绪", await waitFor(() => evalPage(`Boolean(window.__bnApp && window.__bnApp.boot && document.getElementById("btn-left-pane-source-dir"))`), 60000));
  const docsNow = async () => (await api("GET", "/api/docs")).data?.docs || [];
  const byTitle = (list, title) => list.filter((d) => d.title === title);
  let docs = await docsNow();
  const seeded = docs.length - byTitle(docs, "壳端到端甲").length; // 新空间自带欢迎文档（基准不含本次导入的），之后的计数都相对它
  check("冷启动导入文档", byTitle(docs, "壳端到端甲").length === 1 && docs.length === seeded + 1, JSON.stringify(docs.map((d) => d.title)));
  const docA = (await api("GET", `/api/docs/${byTitle(docs, "壳端到端甲")[0].id}`)).data;
  check("源路径记进 attrs（壳带的绝对路径）", docA?.attrs?.["custom-source-path"]?.replace(/\\/g, "/").toLowerCase() === a.replace(/\\/g, "/").toLowerCase(), JSON.stringify(docA?.attrs));
  check("主窗跳到新文档", await waitFor(() => evalPage(`window.__bnApp.currentDocId === ${JSON.stringify(docA.id)}`), 20000));
  check("左栏「所在目录」自动展开并加载", await waitFor(() => evalPage(`document.querySelector('#leftpane .sd-pane')?.dataset.sourceStatus === "ready"`), 20000),
    await evalPage(`document.getElementById("leftpane") ? document.getElementById("leftpane").outerHTML.slice(0, 300) : "no-leftpane"`));
  check("栏内列出同目录的两个文件", await evalPage(`document.querySelectorAll('#leftpane [data-source-entry]').length`) === 2);

  // B. 第二实例转发（印记已开着时再双击另一个文件）
  launch([b]);
  check("转发实例导入第二个文件并跳转", await waitFor(async () => {
    const current = await evalPage(`window.__bnApp.currentDocId`);
    return current && current !== docA.id;
  }, 30000));
  check("左栏仍在且切到新文档的目录", await waitFor(async () => {
    const current = await evalPage(`window.__bnApp.currentDocId`);
    return current !== docA.id && await evalPage(`document.querySelector('#leftpane .sd-pane')?.dataset.sourceStatus === "ready"`);
  }, 20000));
  docs = await docsNow();
  const current = await evalPage(`window.__bnApp.currentDocId`);
  const docB = (await api("GET", `/api/docs/${current}`)).data;
  check("第二个文件：标题取文件名、来源记进 attrs", docs.length === seeded + 2 && byTitle(docs, "b").length === 1 && docB?.title === "b" && typeof docB?.attrs?.["custom-source-path"] === "string", JSON.stringify({ n: docs.length, titles: docs.map((d) => d.title), current: docB?.title }));
  check("a.md 行标为已导入", await evalPage(`document.querySelector('#leftpane [data-source-entry="a.md"]')?.className.includes("is-imported")`));

  // C. 同一文件再开一次：回到已导入的那篇，不新建
  launch([a]);
  check("重复打开回到已导入的那篇", await waitFor(() => evalPage(`window.__bnApp.currentDocId === ${JSON.stringify(docA.id)}`), 30000));
  check("左栏跟着切回 a.md 的文档且 a.md 标为当前", await waitFor(() => evalPage(`document.querySelector('#leftpane [data-source-entry="a.md"]')?.className.includes("is-current")`), 20000));
  await sleep(800);
  docs = await docsNow();
  check("重复打开不新建文档", docs.length === seeded + 2, String(docs.length));

  // D. --quit 优雅退出，壳顺带结束自己拉起的内核
  const quitter = launch(["--quit"]);
  await waitExit(quitter);
  check("壳与内核一并退出", await waitFor(async () => { try { await fetch(`http://127.0.0.1:${shellPort}/api/health`); return false; } catch { return true; } }, 40000));
  await waitExit(shell);
  shell = null;
} finally {
  try { cdp?.ws?.close(); } catch {}
  try { shell?.kill(); } catch {}
  await sleep(1500);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { console.error("清理临时目录失败（内核可能仍占用）：", String(e)); }
}
console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
