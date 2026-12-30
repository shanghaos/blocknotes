// 一次性探针：已过期档——过渡结束后的取色、全部顺延后的落点状态、亮/暗/窄三态截图
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
const RUST_BIN = "E:\\workspace\\Project\\blocknotes\\bin\\blocknotes.exe";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { try { if (await fn()) return true; } catch {} await sleep(interval); }
  return false;
}
class Cdp {
  constructor(wsUrl) { this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map();
    this.ws.addEventListener("message", (e) => { const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); } });
    this.ready = new Promise((res, rej) => { this.ws.addEventListener("open", res); this.ws.addEventListener("error", rej); }); }
  send(method, params = {}) { const id = ++this.id; return new Promise((res) => { this.pending.set(id, res); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "eval failed"); return r.result?.result?.value; }
  async shot(file) { const r = await this.send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(file, Buffer.from(r.result.data, "base64")); console.log("shot:", file); }
}
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.unref(); s.on("error", reject); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); }); }

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-od-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-od-edge-"));
const appPort = await freePort();
const cdpPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });
const DOCK_KEY = "todoglobal";
// 页面内取色：芯片 / 令牌探针
const COLOR_SNAP = `(() => {
  const probe = (decl) => { const p = document.createElement('span'); p.style.cssText = 'position:absolute;visibility:hidden;' + decl; document.body.appendChild(p); const v = getComputedStyle(p).backgroundColor; p.remove(); return v; };
  const q = (k) => document.querySelector('.td-quick .td-quick-chip[data-quick="' + k + '"]');
  const cs = (el) => getComputedStyle(el);
  const flag = document.querySelector('.td-overdue-flag');
  const rowDate = document.querySelector('.td-groups .td-task .td-task-date');
  const badge = q('overdue').querySelector('.td-quick-count');
  const pb = document.querySelector('.td-quick [data-quick-postpone]');
  return {
    destructive: probe('background: var(--destructive)'), accent: probe('background: var(--accent)'),
    overdueChip: { cls: q('overdue').className, bg: cs(q('overdue')).backgroundColor, color: cs(q('overdue')).color,
      badgeBg: badge ? cs(badge).backgroundColor : null, badgeColor: badge ? cs(badge).color : null },
    todayChip: { cls: q('today').className, bg: cs(q('today')).backgroundColor, color: cs(q('today')).color },
    flagBg: flag ? cs(flag).backgroundColor : null,
    rowDateColor: rowDate ? cs(rowDate).color : null,
    postpone: pb ? { bg: cs(pb).backgroundColor, color: cs(pb).color, border: cs(pb).borderColor, disabled: pb.disabled } : null,
  };
})()`;
const VIEW_SNAP = `(() => {
  const host = document.querySelector('.td-host');
  const groups = [...document.querySelectorAll('.td-groups .td-group[data-date]')];
  return { quick: host.dataset.todoQuick, overdue: host.dataset.todoOverdue, dates: groups.map(g => g.dataset.date),
    rows: document.querySelectorAll('.td-groups .td-task').length, empty: Boolean(document.querySelector('.td-groups .td-empty')),
    postponeBtn: Boolean(document.querySelector('.td-quick [data-quick-postpone]')) };
})()`;
let cdp = null;
try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok, 20000);
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()), 20000);
  const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 2, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector('.sy-dock-rail'))`), 20000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  await sleep(500);
  console.log("default view:", JSON.stringify(await cdp.eval(VIEW_SNAP)));
  console.log("default colors:", JSON.stringify(await cdp.eval(COLOR_SNAP)));
  await cdp.shot("scratch/probe-od-default.png");

  // 进过期档：先立刻读（过渡中），再等过渡结束读
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host').dataset.todoQuick === 'overdue'`), 8000);
  console.log("overdue t≈0 chip bg:", await cdp.eval(`getComputedStyle(document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]')).backgroundColor`));
  await sleep(400);
  console.log("overdue view:", JSON.stringify(await cdp.eval(VIEW_SNAP)));
  console.log("overdue colors (settled):", JSON.stringify(await cdp.eval(COLOR_SNAP)));
  await cdp.shot("scratch/probe-od-light.png");

  // 全部顺延：逐项打印落点条件
  await cdp.eval(`document.querySelector('.td-quick [data-quick-postpone]').click()`);
  await sleep(1200);
  console.log("after postpone:", JSON.stringify(await cdp.eval(VIEW_SNAP)));
  console.log("after postpone colors:", JSON.stringify(await cdp.eval(COLOR_SNAP)));
  await cdp.shot("scratch/probe-od-after-postpone.png");

  // 暗色下的过期档（重新进：此时已无过期，仅为看空态与禁用按钮；另建任务制造过期）
  await cdp.eval(`localStorage.setItem('bn.theme', 'dark')`);
  await cdp.send("Page.reload", { ignoreCache: false });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector('.sy-dock-rail'))`), 20000);
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  await sleep(400);
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host').dataset.todoQuick === 'overdue'`), 8000);
  await sleep(400);
  console.log("dark overdue-empty view:", JSON.stringify(await cdp.eval(VIEW_SNAP)));
  console.log("dark overdue-empty colors:", JSON.stringify(await cdp.eval(COLOR_SNAP)));
  await cdp.shot("scratch/probe-od-dark-empty.png");

  // 详情栏打开时的三档几何：宽（三栏原宽）/ 中档（日历与详情各收一档）/ 窄（堆叠），均不得横向溢出
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host').dataset.todoQuick === ''`), 8000);
  await cdp.eval(`document.querySelector('.td-groups .td-task .td-task-main').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host').dataset.todoDetail !== ''`), 8000);
  for (const width of [1700, 1500, 1440, 1280, 920]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 2, mobile: false });
    await sleep(500);
    const geo = await cdp.eval(`(() => {
      const body = document.querySelector('.td-body');
      const cols = getComputedStyle(body).gridTemplateColumns.split(' ').map((w) => w.replace('px', ''));
      const widths = [...body.children].map((c) => Math.round(c.getBoundingClientRect().width));
      const host = document.querySelector('.td-host').getBoundingClientRect().width;
      const detail = document.querySelector('.td-detail').getBoundingClientRect();
      return { host: Math.round(host), scrollW: body.scrollWidth, clientW: body.clientWidth, cols, widths,
        quickH: Math.round(document.querySelector('.td-quick').getBoundingClientRect().height),
        detailRight: Math.round(detail.right), bodyRight: Math.round(body.getBoundingClientRect().right) };
    })()`);
    const overflow = geo.scrollW > geo.clientW + 1 || geo.detailRight > geo.bodyRight + 1;
    console.log(`window ${width}:`, JSON.stringify(geo), overflow ? "OVERFLOW" : "ok");
    if (width === 1440) await cdp.shot("scratch/probe-od-mid-detail.png");
  }
  // 中档最窄处 + 过期档激活（筛选行多一枚「全部顺延」）：量筛选行是否折成两行
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1435, height: 900, deviceScaleFactor: 2, mobile: false });
  await sleep(400);
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').click()`);
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host').dataset.todoQuick === 'overdue'`), 8000);
  await sleep(400);
  const quickRow = await cdp.eval(`(() => {
    const quick = document.querySelector('.td-quick');
    const tops = [...quick.children].map((c) => Math.round(c.getBoundingClientRect().top));
    return { quickH: Math.round(quick.getBoundingClientRect().height), childTops: tops,
      lines: new Set(tops).size, mainW: Math.round(document.querySelector('.td-main').getBoundingClientRect().width) };
  })()`);
  console.log("mid + overdue active:", JSON.stringify(quickRow));
  await cdp.shot("scratch/probe-od-mid-overdue.png");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
  await sleep(400);
  await cdp.shot("scratch/probe-od-narrow-detail.png");
} catch (e) { console.error("FATAL", e.stack || e); process.exitCode = 1; }
finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
