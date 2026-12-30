// 一次性探针：无头 Edge CDP 最小客户端——在指定页面开设置页签、刷新，验证页签与视图是否恢复。
// 独立 user-data-dir，localStorage 与用户浏览器隔离。用法：node probe-settings-tab-reload.mjs <url>
import { spawn } from "node:child_process";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const url = process.argv[2] || "http://127.0.0.1:5183/";
const cdpPort = 9777;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-settings-"));
const edge = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--disable-gpu", "--no-first-run", "--window-size=1400,900", "about:blank",
], { stdio: "ignore" });

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let nextId = 1;
    ws.addEventListener("open", () => resolve({
      send(method, params = {}, timeoutMs = 15000) {
        const id = nextId++;
        return new Promise((res, rej) => {
          pending.set(id, { resolve: res, reject: rej });
          setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error(`CDP 超时：${method}`)); } }, timeoutMs);
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      async eval(expr, timeoutMs = 15000) {
        let r;
        try {
          r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, timeoutMs);
        } catch (e) {
          if (/超时/.test(e.message)) {
            // 主线程卡死：调试器暂停抓栈，定位死循环所在函数
            const frames = await new Promise((res) => {
              this.on("Debugger.paused", (p2) => res(p2.callFrames || []));
              this.send("Debugger.enable").catch(() => {});
              this.send("Debugger.pause", {}, 8000).catch(() => {});
              setTimeout(() => res([]), 8000);
            });
            console.log("  主线程卡死，调用栈顶：");
            for (const f of frames.slice(0, 14)) console.log(`    ${f.functionName || "(匿名)"} @ ${String(f.url).replace(/^.*\/(src\/)?/, "")}:${f.location.lineNumber + 1}`);
            await this.send("Debugger.resume", {}, 3000).catch(() => {});
          }
          throw e;
        }
        if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r?.result?.value;
      },
      on(method, fn) {
        if (!listeners.has(method)) listeners.set(method, []);
        listeners.get(method).push(fn);
      },
      close() { ws.close(); },
    }));
    const listeners = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method) for (const fn of listeners.get(msg.method) || []) fn(msg.params);
      if (msg.id && pending.has(msg.id)) { const { resolve: res, reject: rej } = pending.get(msg.id); pending.delete(msg.id); msg.error ? rej(new Error(msg.error.message)) : res(msg.result); }
    });
    ws.addEventListener("error", reject);
  });
}

async function waitFor(fn, timeoutMs, stepMs = 300) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
    await sleep(stepMs);
  }
  return false;
}

const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`  ${ok ? "ok" : "FAIL"} ${name}${detail ? ` ${detail}` : ""}`); };
const state = (cdp) => cdp.eval(`JSON.stringify({ s: window.__bnApp?.settingsTabOpen, v: window.__bnApp?.view, dom: Boolean(document.querySelector('#tabs .tab--settings')), active: Boolean(document.querySelector('#tabs .tab--settings.active')), surface: Boolean(document.querySelector('.doc-area.is-settings-view')) })`);

let cdp;
try {
  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(250);
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      wsUrl = list.find((t) => t.type === "page")?.webSocketDebuggerUrl || null;
    } catch { /* 浏览器还没起来 */ }
  }
  if (!wsUrl) throw new Error("无头 Edge 没起来");
  cdp = await connect(wsUrl);
  await cdp.send("Page.enable");
  await cdp.send("Page.navigate", { url });
  const booted = await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && window.__pluginHost?.status === "ready")`), 40000);
  check("页面就绪", booted);
  // 前置：若我的独立 profile 里残留着设置页签，先关掉，从干净态开始
  await cdp.eval(`window.__bnApp.settingsTabOpen && window.__bnApp.closeSettingsTab()`);
  await cdp.eval(`window.__bnApp.openSettingsTab()`);
  const opened = await waitFor(async () => (JSON.parse(await state(cdp))).v === "settings", 8000);
  check("开设置页签", opened, await state(cdp).catch(() => "eval 失败"));

  await cdp.send("Page.reload", { ignoreCache: true });
  const resumed = await waitFor(async () => {
    const s = JSON.parse(await state(cdp));
    return window => true, s.v === "settings" && s.s === true && s.dom && s.active && s.surface;
  }, 40000);
  await sleep(800);
  check("停在设置页签时刷新：页签还在、仍停在设置视图、面板已渲染", resumed, await state(cdp).catch((e) => e.message));

  await cdp.send("Page.reload", { ignoreCache: true });
  const twice = await waitFor(async () => JSON.parse(await state(cdp)).v === "settings", 40000);
  check("连刷第二次仍恢复", twice, await state(cdp).catch((e) => e.message));

  await cdp.eval(`window.__bnApp.closeSettingsTab()`);
  await cdp.send("Page.reload", { ignoreCache: true });
  const gone = await waitFor(async () => { const s = JSON.parse(await state(cdp)); return s.s === false && !s.dom; }, 40000);
  check("关掉后刷新不复活", gone, await state(cdp).catch((e) => e.message));
} catch (e) {
  console.log("  探针异常：", e.message);
  results.push(false);
} finally {
  cdp?.close();
  browser.kill();
  await sleep(500);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Edge 还占着就留着临时目录 */ }
}
const failed = results.filter((x) => !x).length;
console.log(`通过 ${results.length - failed} 项，失败 ${failed} 项`);
process.exit(failed ? 1 : 0);
