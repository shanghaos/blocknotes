// 数据快照 UI 冒烟：真实 Edge/CDP 验证创建、标签、对比、恢复、删除与手机布局。
// 用法：node smoke/smoke_snapshots_ui.mjs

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
const check = (name, condition, extra = "") => {
  if (condition) {
    passed += 1;
    console.log(`  ok ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name} ${extra}`);
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.unref();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
const waitFor = async (fn, timeoutMs = 15000, interval = 200) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(interval);
  }
  return false;
};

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
      } else if (message.method) this.events.push(message);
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
        if (this.pending.delete(id)) reject(new Error(`CDP 超时：${method}`));
      }, 20000).unref();
    });
  }
  async eval(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result?.value;
  }
}

const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) {
  console.log("未找到 Edge，跳过数据快照 UI 冒烟");
  process.exit(0);
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-snapshots-ui-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-snapshots-edge-"));
const shotDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-snapshots-shots-"));
const appPort = await freePort();
const cdpPort = await freePort();
const server = spawn(RUST_BIN, ["--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=1440,900",
  "about:blank",
], { stdio: "ignore" });
let cdp = null;

try {
  const targetsReady = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    return Array.isArray(await response.json());
  }, 20000);
  if (!targetsReady) throw new Error("Edge 调试端口未就绪");
  const tabResponse = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await tabResponse.json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}",
  });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const shot = async (name) => {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    const file = path.join(shotDir, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    return file;
  };
  const errors = [];
  const drainErrors = () => {
    for (const event of cdp.events) {
      if (event.method === "Runtime.exceptionThrown") {
        errors.push(event.params.exceptionDetails?.exception?.description || "exception");
      }
      if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") {
        errors.push(event.params.args?.map((arg) => arg.value ?? arg.description).join(" "));
      }
    }
    cdp.events.length = 0;
  };

  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/#/d/20260101000000-welcome` });
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".bn-block").length > 10`), 20000);
  drainErrors();
  check("页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 300));

  await cdp.eval(`window.__bnApp.openSettingsDialog("snapshots")`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".cfg-snapshot-overview"))`));
  check("设置页显示数据快照页签", await cdp.eval(`[...document.querySelectorAll(".settings-nav-item")].some((item) => item.textContent.includes("数据快照"))`));
  await shot("01-snapshots-empty.png");

  await cdp.eval(`document.querySelector(".cfg-snapshot-create-bar .bn-btn.primary").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector("#snapshot-memo"))`));
  await cdp.eval(`document.querySelector("#snapshot-memo").focus()`);
  await cdp.send("Input.insertText", { text: "UI 冒烟快照" });
  await cdp.eval(`document.querySelector(".cfg-snapshot-composer-actions .bn-btn.primary").click()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".cfg-snapshot-row").length === 1 && !document.querySelector(".cfg-snapshot-composer")`));
  check("创建快照写入列表", await cdp.eval(`document.querySelector(".cfg-snapshot-title")?.textContent === "UI 冒烟快照"`));

  await cdp.eval(`document.querySelector(".cfg-snapshot-add-tag").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".cfg-snapshot-tag-form input"))`));
  await cdp.eval(`document.querySelector(".cfg-snapshot-tag-form input").focus()`);
  await cdp.send("Input.insertText", { text: "release" });
  await cdp.eval(`document.querySelector('.cfg-snapshot-tag-form button[aria-label="保存标签"]').click()`);
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll(".cfg-snapshot-tag")].some((item) => item.textContent.includes("release"))`));
  check("快照标签保存成功", await cdp.eval(`document.querySelector(".cfg-snapshot-tag")?.textContent.includes("release")`));
  await shot("02-snapshots-list.png");

  await cdp.eval(`document.querySelector(".cfg-snapshot-check input").click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector(".cfg-snapshot-list-head > .bn-btn")?.textContent.includes("与当前数据对比")`));
  await cdp.eval(`document.querySelector(".cfg-snapshot-list-head > .bn-btn").click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".cfg-snapshot-diff"))`));
  check("快照对比面板可用", await cdp.eval(`document.querySelectorAll(".cfg-snapshot-diff-count").length === 3`));
  await cdp.eval(`document.querySelector(".cfg-snapshot-diff-head .bn-btn").click()`);

  const originalContent = await cdp.eval(`(async () => {
    const id = window.__bnApp.currentDocId;
    const doc = await (await fetch("/api/docs/" + id)).json();
    return doc.blocks[0].content;
  })()`);
  const modified = await cdp.eval(`(async () => {
    const id = window.__bnApp.currentDocId;
    const doc = await (await fetch("/api/docs/" + id)).json();
    doc.blocks[0].content = "UI 冒烟修改内容";
    const response = await fetch("/api/docs/" + id + "/tree", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedVersion: doc.version, blocks: doc.blocks }),
    });
    return response.status;
  })()`);
  check("快照创建后文档仍可修改", modified === 200);

  await cdp.eval(`document.querySelector('.cfg-snapshot-actions button[aria-label="恢复此快照"]').click()`);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".cfg-snapshot-confirm"))`));
  await cdp.eval(`document.querySelector(".cfg-snapshot-confirm-actions .bn-btn.primary").click()`);
  await waitFor(async () => await cdp.eval(`!document.querySelector(".settings-dialog")`), 20000);
  const restored = await waitFor(async () => await cdp.eval(`(async () => {
    if (!window.__bnApp?.currentDocId) return false;
    const doc = await (await fetch("/api/docs/" + window.__bnApp.currentDocId)).json();
    return doc.blocks[0].content;
  })()`) === originalContent, 20000);
  check("恢复快照还原文档并自动备份", restored);

  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp) && Boolean(document.querySelector(".topbar"))`), 20000);
  await cdp.eval(`window.__bnApp.openSettingsDialog("snapshots")`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".cfg-snapshot-row").length === 2`));
  const snapshotTitles = await cdp.eval(`[...document.querySelectorAll(".cfg-snapshot-title")].map((item) => item.textContent)`);
  check("恢复前自动备份出现在列表", snapshotTitles.includes("恢复前自动备份"), JSON.stringify(snapshotTitles));

  const backupRowIndex = await cdp.eval(`[...document.querySelectorAll(".cfg-snapshot-row")].findIndex((item) => item.textContent.includes("恢复前自动备份"))`);
  if (backupRowIndex >= 0) {
    await cdp.eval(`document.querySelectorAll(".cfg-snapshot-row")[${backupRowIndex}].querySelector('button[aria-label="删除快照"]').click()`);
  }
  if (backupRowIndex >= 0) {
    await waitFor(async () => await cdp.eval(`Boolean(document.querySelector(".cfg-snapshot-confirm"))`));
    await cdp.eval(`document.querySelector(".cfg-snapshot-confirm-actions .bn-btn.danger").click()`);
    await waitFor(async () => await cdp.eval(`document.querySelectorAll(".cfg-snapshot-row").length === 1`));
    check("删除快照后列表更新", await cdp.eval(`document.querySelectorAll(".cfg-snapshot-row").length === 1`));
  }

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  try { await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, configuration: "mobile", maxTouchPoints: 5 }); } catch { /* 旧协议 */ }
  await cdp.eval(`window.__bnApp.closeSettings()`);
  await waitFor(async () => await cdp.eval(`!document.querySelector(".settings-dialog")`));
  await cdp.eval(`window.__bnApp.openSettingsDialog("snapshots")`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".cfg-snapshot-row").length === 1 && matchMedia("(max-width: 640px)").matches`));
  await sleep(300);
  const mobileLayout = await cdp.eval(`(() => {
    const actions = document.querySelector(".cfg-snapshot-actions");
    const overview = document.querySelector(".cfg-snapshot-overview").getBoundingClientRect();
    const content = document.querySelector(".settings-content").getBoundingClientRect();
    const row = document.querySelector(".cfg-snapshot-row")?.getBoundingClientRect();
    const rect = actions?.getBoundingClientRect();
    return {
      noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
      overviewWidth: overview.width,
      contentWidth: content.width,
      actionsVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
      rowVisible: Boolean(row && row.top >= content.top && row.bottom <= content.bottom + 1),
    };
  })()`);
  check("手机布局无横向溢出", mobileLayout.noHorizontalOverflow, JSON.stringify(mobileLayout));
  check("手机快照内容与操作按钮可见", mobileLayout.overviewWidth > 300 && mobileLayout.contentWidth > 300
    && mobileLayout.actionsVisible && mobileLayout.rowVisible, JSON.stringify(mobileLayout));
  await shot("03-snapshots-mobile.png");

  drainErrors();
  check("数据快照流程零页面异常", errors.length === 0, JSON.stringify(errors).slice(0, 500));
} finally {
  // 先让浏览器自己退、断开调试连接：spawn 到的是启动器，只 browser.kill() 会留下整树僵尸；
  // 调试 WebSocket 不关，僵尸活着时进程也不会退出（12 项跑完后无限挂起）
  try { await cdp?.send("Browser.close"); } catch { /* 已断开 */ }
  try { cdp?.ws.close(); } catch { /* noop */ }
  try { browser.kill(); } catch { /* already exited */ }
  try { server.kill(); } catch { /* already exited */ }
  await sleep(1200);
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* 临时目录保留 */ }
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* Edge 进程退出后会自动释放 */ }
  console.log(`截图目录：${shotDir}`);
  console.log(`数据快照 UI 冒烟：${passed} 通过，${failed} 失败`);
  process.exitCode = failed ? 1 : 0;
}
