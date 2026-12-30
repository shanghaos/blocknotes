// 待办清单插件冒烟：默认安装+dock 页签 + 日历/分组渲染 + 任务增删改勾选 +
// 按日分组/农历节气 + 快速筛选（含已过期档与全部顺延）+ 详情面板（子任务/检查项/删除） +
// 拖拽改期 + 关联笔记 + 到点提醒（内核通知入队/防重复）+ 刷新持久化 + 亮暗主题适配。
// 用法：node smoke/smoke_todo.mjs（需先构建内核 bin，见 BLOCKNOTES_RUST_BIN）

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUST_BIN = process.env.BLOCKNOTES_RUST_BIN || path.join(__dirname, "..", "bin", process.platform === "win32" ? "blocknotes.exe" : "blocknotes");
const DOCK_KEY = "todoglobal"; // 原生方言：plugin.name + type 无分隔符
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) { passed += 1; console.log(`  ok ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name} ${extra}`); }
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
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 原样 */ }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${urlPath}: ${text.slice(0, 200)}`);
  return data;
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) this.events.push(msg);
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
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时：${method}`)); }
      }, 20000);
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(`页面异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    return res.result?.value;
  }
}

// ---------- main ----------
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-todo-"));
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) { console.error("未找到 Edge，跳过待办清单插件 UI 冒烟"); process.exit(0); }

const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-todo-"));
const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--window-size=1500,950", "about:blank",
], { stdio: "ignore" });

let cdp = null;
try {
  // 等内核就绪
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok, 20000);
  let targets = null;
  await waitFor(async () => {
    targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    return Array.isArray(targets);
  }, 20000);
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });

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

  // ---------- S0 加载 ----------
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp && document.querySelector(".sy-dock-rail"))`), 20000);
  drainErrors();
  check("S0 页面加载零异常", errors.length === 0, JSON.stringify(errors).slice(0, 200));

  // ---------- S1 默认安装 + 插件清单 ----------
  await waitFor(async () => {
    const plugins = await api(appPort, "GET", "/api/plugins").catch(() => ({ plugins: [] }));
    return (plugins.plugins || []).some((p) => p.name === "todo");
  }, 20000);
  const plugins = await api(appPort, "GET", "/api/plugins");
  const native = (plugins.plugins || []).find((p) => p.name === "todo");
  check("S1 默认安装 todo 且清单读出 main/css/i18n", Boolean(native) && native.main === "index.js"
    && native.css === "index.css" && native.api === "blocknotes"
    && Object.keys(native.i18n || {}).length >= 2, JSON.stringify({ i18n: native && Object.keys(native.i18n || {}) }));

  // ---------- S2 dock 入口 ----------
  const dockReady = await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]'))`), 15000);
  check("S2 dock 栏出现待办图标", dockReady);

  // ---------- S2b 播种测试数据 ----------
  // 插件安装后不再自带演示数据（空白清单起步），冒烟所需的分布由这里经私有存储 API 预置，
  // 必须在点开页签前写入：与旧内置种子同分布（今日 2 / 明天 0 / 两天后 7 / 三天后 2 / 过期 11，
  // 其中今天-7 那天 3 条），后续各节断言只依赖这份分布。
  const pad2 = (n) => String(n).padStart(2, "0");
  const dayKey = (offset) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  };
  const fixtureTask = (title, offset, time, color, tags) => ({
    title, date: dayKey(offset), time, done: false, tags, color,
  });
  const fixtureTasks = [
    // 今日 2 条
    fixtureTask("今日·修剪阳台花草", 0, "全天", "peach", ["生活"]),
    fixtureTask("今日·给父母打电话", 0, "11:00~11:30", "blue", ["家庭"]),
    // 两天后 7 条
    fixtureTask("梳理 OKR 进度", 2, "全天", "blue", ["工作"]),
    fixtureTask("整理书房", 2, "全天", "peach", ["生活"]),
    fixtureTask("编写季度汇报材料", 2, "全天", "gray", ["工作"]),
    fixtureTask("更新 API 文档", 2, "全天", "peach", ["工作"]),
    fixtureTask("整理需求池", 2, "全天", "gray", ["工作"]),
    fixtureTask("修复登录页缺陷", 2, "11:00", "blue", ["工作"]),
    fixtureTask("撰写设计文档", 2, "13:30", "blue", ["工作"]),
    // 三天后 2 条
    fixtureTask("团队周会", 3, "10:00", "mint", ["工作", "本周"]),
    fixtureTask("取快递", 3, "全天", "gray", ["生活"]),
    // 过期 11 条（今天-7 那天 3 条：S3d 回退 7 天要落在有任务的日子）
    fixtureTask("过期·输出周报", -27, "全天", "peach", ["家庭"]),
    fixtureTask("过期·整理书房", -20, "全天", "blue", ["工作"]),
    fixtureTask("过期·输出周报", -15, "全天", "gray", ["生活"]),
    fixtureTask("过期·整理需求文档", -10, "全天", "peach", ["工作"]),
    fixtureTask("过期·更新 API 文档", -9, "全天", "blue", ["工作"]),
    fixtureTask("过期·预约体检", -8, "全天", "mint", ["健康"]),
    fixtureTask("过期·技术分享准备", -8, "全天", "peach", ["工作"]),
    fixtureTask("过期·梳理 OKR 进度", -7, "全天", "peach", ["工作", "重要"]),
    fixtureTask("过期·整理需求文档", -7, "全天", "blue", ["工作", "重要"]),
    fixtureTask("过期·修复登录页缺陷", -7, "全天", "gray", ["工作"]),
    fixtureTask("过期·任务 A", -6, "全天", "gray", ["工作"]),
  ];
  const seeded = await api(appPort, "PUT", "/api/plugin-storage/todo/data", {
    value: { version: 1, listName: "达成清单", tasks: fixtureTasks },
  });
  check("S2b 预置测试数据写入私有存储", seeded.ok === true, JSON.stringify(seeded).slice(0, 120));

  // ---------- S3 开页签：日历 + 筛选/分组 + 预置数据 ----------
  await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
  const tabReady = await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.td-host .td-app') && document.querySelector('.td-calendar') && document.querySelector('.td-groups'))`), 15000);
  const ready = await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  check("S3 dock 点击开页签且数据就绪", tabReady && ready);
  const view = await cdp.eval(`window.__bnApp.view`);
  check("S3 处于插件视图而非设置对话框", view === "plugin", String(view));

  const initial = await cdp.eval(`(() => {
    const host = document.querySelector('.td-host');
    return {
      tasks: Number(host.dataset.todoTasks),
      overdue: Number(host.dataset.todoOverdue),
      groups: Number(host.dataset.todoGroups),
      listName: host.dataset.todoList,
      calCells: document.querySelectorAll('.td-cal-days .td-cal-cell').length,
      groupRows: document.querySelectorAll('.td-groups .td-group').length,
      hasLunarBadge: [...document.querySelectorAll('.td-cal-badge')].some(e => /初|廿|十|月|大雪|冬至|元旦|春节/.test(e.textContent)),
      firstTitle: document.querySelector('.td-groups .td-task-title')?.textContent || '',
      // 过期面板已移除：过期任务并入筛选「已过期」档
      overduePanelGone: !document.querySelector('.td-overdue, .td-overdue-list'),
      toolbarBtns: document.querySelectorAll('.td-toolbar-right .td-icon-btn').length,
      overdueChipCount: document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"] .td-quick-count')?.textContent || '',
    };
  })()`);
  check("S3 预置任务与分组落 DOM", initial.tasks >= 20 && initial.groups >= 2 && initial.groupRows === initial.groups,
    JSON.stringify(initial));
  check("S3 日历 42 格且带农历/节气角标", initial.calCells === 42 && initial.hasLunarBadge, JSON.stringify({ calCells: initial.calCells, hasLunarBadge: initial.hasLunarBadge }));
  // 工具栏右侧只剩「清除已完成」「回到今天」两枚图标钮（过期面板开关一并移除）
  check("S3 过期面板已移除，过期数由「已过期」芯片承载", initial.overdue >= 10 && initial.overduePanelGone
    && initial.toolbarBtns === 2 && initial.overdueChipCount === String(initial.overdue),
    JSON.stringify({ overdue: initial.overdue, panelGone: initial.overduePanelGone, toolbarBtns: initial.toolbarBtns, chip: initial.overdueChipCount }));

  // ---------- S3b 快速筛选：已过期 / 今日 / 明天 / 最近 7 天 ----------
  const chipsReady = await waitFor(async () => await cdp.eval(
    `document.querySelectorAll('.td-quick .td-quick-chip[data-quick]').length === 4`), 8000);
  const quickTotals0 = await cdp.eval(
    `JSON.parse(document.querySelector('.td-host').dataset.todoQuickCounts)`);
  const chipCountTexts = await cdp.eval(`(() => {
    const q = (k) => document.querySelector('.td-quick .td-quick-chip[data-quick="' + k + '"] .td-quick-count');
    return { today: q('today')?.textContent || '', tomorrow: q('tomorrow')?.textContent || '' };
  })()`);
  // 预置分布：过期 11 条（单列，不进前向档）、今天 2 条、明天 0 条（无徽标）、7 天窗内 11 条（今天 2 + 两天后 7 + 三天后 2）
  check("S3b 快速筛选条渲染四枚芯片且计数随预置分布", chipsReady
    && quickTotals0.overdue === initial.overdue && quickTotals0.today === 2 && quickTotals0.tomorrow === 0 && quickTotals0.week === 11
    && chipCountTexts.today === '2' && chipCountTexts.tomorrow === '',
    JSON.stringify({ chipsReady, quickTotals0, chipCountTexts }));

  const localToday = await cdp.eval(
    `(() => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })()`);
  // 今日：只剩今天分组
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="today"]').click()`);
  const todayOnly = await waitFor(async () => await cdp.eval(`(() => {
    const groups = [...document.querySelectorAll('.td-groups .td-group[data-date]')];
    return document.querySelector('.td-host').dataset.todoQuick === 'today'
      && groups.length === 1 && groups[0].dataset.date === '${localToday}';
  })()`), 8000);
  check("S3b 今日筛选只剩今天分组", todayOnly);

  // 明天：预置无明天任务 → 分档空态
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="tomorrow"]').click()`);
  const tomorrowEmpty = await waitFor(async () => await cdp.eval(`(() => {
    return document.querySelector('.td-host').dataset.todoQuick === 'tomorrow'
      && Boolean(document.querySelector('.td-groups .td-empty'))
      && document.querySelectorAll('.td-groups .td-group').length === 0;
  })()`), 8000);
  check("S3b 明天筛选显示分档空态（预置无明天任务）", tomorrowEmpty);

  // 最近 7 天：今天 + 两天后 + 三天后三组（waitFor 只回布尔，数组单独 eval 取）
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="week"]').click()`);
  const weekReady = await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoQuick === 'week'`), 8000);
  const weekDates = await cdp.eval(
    `[...document.querySelectorAll('.td-groups .td-group[data-date]')].map(g => g.dataset.date)`);
  check("S3b 最近 7 天筛选出今天与未来分组", weekReady && weekDates.length === 3
    && weekDates[0] === localToday, JSON.stringify(weekDates));

  // 再点同档还原默认视图
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="week"]').click()`);
  const quickOff = await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoQuick === ''`), 8000);
  const groupsRestored = await cdp.eval(
    `Number(document.querySelector('.td-host').dataset.todoGroups)`);
  check("S3b 再点同芯片退出筛选恢复默认视图", quickOff && groupsRestored === initial.groups,
    JSON.stringify({ quickOff, groupsRestored, expected: initial.groups }));

  // 点日历日期退出筛选（先开「今日」档，再点一个当月格），最后「今日」按钮复位
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="today"]').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoQuick === 'today'`), 8000);
  await cdp.eval(`(() => {
    const cells = [...document.querySelectorAll('.td-cal-cell')]
      .filter(c => !c.classList.contains('is-muted') && !c.classList.contains('is-today'));
    if (cells.length) cells[Math.min(2, cells.length - 1)].click();
  })()`);
  const clearedByCal = await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoQuick === ''`), 8000);
  check("S3b 点击日历日期退出筛选", clearedByCal);
  await cdp.eval(`document.querySelector('.td-cal-head .td-today-btn').click()`);
  const resetToday = await waitFor(async () => await cdp.eval(`(() => {
    const host = document.querySelector('.td-host');
    return host.dataset.todoQuick === ''
      && [...document.querySelectorAll('.td-groups .td-group[data-date]')].some(g => g.dataset.date === '${localToday}');
  })()`), 8000);
  check("S3b 复位后回到默认视图（含今天分组）", resetToday);

  // ---------- S3d 已过期档：按过去的日期成组 + 警示红标示 + 全部顺延入口 ----------
  // 取色对照：在同一页面里把宿主令牌解析成 rgb 再比。默认主题里 --destructive 与 --accent 同为朱砂，
  // 色值分不开，所以另断言「今日」档激活态是淡染而非实心——两档靠状态造型区分。
  const tokenColor = (decl) => cdp.eval(`(() => {
    const p = document.createElement('span');
    p.style.cssText = 'position:absolute;visibility:hidden;${decl}';
    document.body.appendChild(p);
    const v = getComputedStyle(p).backgroundColor;
    p.remove();
    return v;
  })()`);
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').click()`);
  const overdueViewReady = await waitFor(async () => await cdp.eval(`(() => {
    const groups = [...document.querySelectorAll('.td-groups .td-group[data-date]')];
    return document.querySelector('.td-host').dataset.todoQuick === 'overdue'
      && groups.length > 0 && groups.every(g => g.dataset.date < '${localToday}');
  })()`), 8000);
  await sleep(300); // 芯片底色有 0.12s 过渡：读计算样式前等过渡走完，否则量在起点（透明）上
  const overdueViewSnap = await cdp.eval(`(() => {
    const groups = [...document.querySelectorAll('.td-groups .td-group[data-date]')];
    const chip = document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]');
    const btn = document.querySelector('.td-quick [data-quick-postpone]');
    const row = document.querySelector('.td-groups .td-task');
    return {
      dates: groups.map(g => g.dataset.date),
      ascending: groups.every((g, i) => i === 0 || groups[i - 1].dataset.date < g.dataset.date),
      allFlagged: groups.every(g => g.classList.contains('is-overdue') && Boolean(g.querySelector('.td-group-head .td-overdue-flag'))),
      noAdd: groups.every(g => !g.querySelector('.td-group-add')),
      rows: document.querySelectorAll('.td-groups .td-task').length,
      rowsOverdue: document.querySelectorAll('.td-groups .td-task.is-overdue').length,
      chipOn: chip.classList.contains('is-danger') && chip.classList.contains('is-on'),
      chipBg: getComputedStyle(chip).backgroundColor,
      flagBg: getComputedStyle(document.querySelector('.td-overdue-flag')).backgroundColor,
      rowDateColor: getComputedStyle(row.querySelector('.td-task-date')).color,
      btnPresent: Boolean(btn), btnDisabled: btn ? btn.disabled : null,
    };
  })()`);
  const destructiveRgb = await tokenColor('background: var(--destructive)');
  check("S3d 已过期档只列今天之前的日期组（升序、带过期旗、不给新建）", overdueViewReady
    && overdueViewSnap.dates.length > 0 && overdueViewSnap.ascending && overdueViewSnap.allFlagged
    && overdueViewSnap.noAdd && overdueViewSnap.rows === overdueViewSnap.rowsOverdue
    && overdueViewSnap.rows === initial.overdue,
    JSON.stringify({ overdueViewReady, ...overdueViewSnap }));
  check("S3d 过期档取色走警示红：芯片实心 / 过期旗 / 行内日期", Boolean(destructiveRgb) && overdueViewSnap.chipOn
    && overdueViewSnap.chipBg === destructiveRgb && overdueViewSnap.flagBg === destructiveRgb
    && overdueViewSnap.rowDateColor === destructiveRgb,
    JSON.stringify({ chipBg: overdueViewSnap.chipBg, flagBg: overdueViewSnap.flagBg, rowDateColor: overdueViewSnap.rowDateColor, destructiveRgb }));
  check("S3d 过期档内有可用的「全部顺延」", overdueViewSnap.btnPresent && overdueViewSnap.btnDisabled === false,
    JSON.stringify({ btnPresent: overdueViewSnap.btnPresent, btnDisabled: overdueViewSnap.btnDisabled }));

  // 对照：切到「今日」档——激活态是强调色淡染（非实心），且「全部顺延」只属于过期档
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="today"]').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoQuick === 'today'`), 8000);
  await sleep(300); // 同上：等过渡结束再取色
  const todayChipSnap = await cdp.eval(`(() => {
    const chip = document.querySelector('.td-quick .td-quick-chip[data-quick="today"]');
    return { on: chip.classList.contains('is-on'), danger: chip.classList.contains('is-danger'),
      bg: getComputedStyle(chip).backgroundColor,
      overdueChipOn: document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').classList.contains('is-on'),
      btnGone: !document.querySelector('.td-quick [data-quick-postpone]') };
  })()`);
  check("S3d 其它档激活为淡染且互斥，区别于过期档的实心红", todayChipSnap.on && !todayChipSnap.danger
    && !todayChipSnap.overdueChipOn && todayChipSnap.btnGone
    && todayChipSnap.bg !== overdueViewSnap.chipBg && todayChipSnap.bg !== destructiveRgb,
    JSON.stringify({ todayChipSnap, overdueChipBg: overdueViewSnap.chipBg }));

  // 默认视图里选中日早于今天：过去的日期组同样按过期标示（不只在过期档里才标），今天组不标
  const pastKey = await cdp.eval(`(() => {
    const d = new Date(); d.setDate(d.getDate() - 7);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  })()`);
  for (let i = 0; i < 7; i += 1) { // 「前一天」连点 7 次：选中日退到今天-7（预置那天有三条任务）
    await cdp.eval(`document.querySelector('.td-toolbar-left .td-icon-btn').click()`);
  }
  const pastView = await waitFor(async () => await cdp.eval(`(() => {
    const groups = [...document.querySelectorAll('.td-groups .td-group[data-date]')];
    return document.querySelector('.td-host').dataset.todoQuick === '' && groups.length > 0
      && groups[0].dataset.date === '${pastKey}' && groups[0].classList.contains('is-overdue');
  })()`), 8000);
  const pastSnap = await cdp.eval(`(() => {
    const groups = [...document.querySelectorAll('.td-groups .td-group[data-date]')];
    const past = groups.filter(g => g.dataset.date < '${localToday}');
    const today = groups.filter(g => g.dataset.date === '${localToday}');
    return {
      pastFlagged: past.every(g => g.classList.contains('is-overdue') && Boolean(g.querySelector('.td-overdue-flag')) && !g.querySelector('.td-group-add')),
      hasToday: today.length > 0,
      todayNotFlagged: today.every(g => !g.classList.contains('is-overdue') && !g.querySelector('.td-overdue-flag') && Boolean(g.querySelector('.td-group-add'))),
    };
  })()`);
  check("S3d 默认视图选中日早于今天时过去的日期组同样标过期", pastView && pastSnap.pastFlagged
    && pastSnap.hasToday && pastSnap.todayNotFlagged, JSON.stringify({ pastView, pastKey, ...pastSnap }));
  await cdp.eval(`document.querySelector('.td-cal-head .td-today-btn').click()`);
  const backToToday = await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoQuick === ''
      && document.querySelector('.td-groups .td-group')?.dataset.date === '${localToday}'`), 8000);
  check("S3d 复位：回到今天仍是默认视图", backToToday);

  // ---------- S3c 详情面板：选中 + 行内标题 + 子任务 + 检查项进度条 + 删除 ----------
  const detailRowId = await cdp.eval(
    `document.querySelector('.td-groups .td-task').getAttribute('data-task-id')`);
  await cdp.eval(`document.querySelector('.td-groups .td-task .td-task-main').click()`);
  const panelReady = await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoDetail === '${detailRowId}'
      && Boolean(document.querySelector('.td-detail[data-task-id="${detailRowId}"]'))`), 8000);
  check("S3c 点任务行打开详情面板", panelReady);

  // 标题行内编辑同步任务行
  await cdp.eval(`(() => {
    const input = document.querySelector('.td-detail [data-detail-title]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '冒烟详情任务');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const titleSynced = await waitFor(async () => await cdp.eval(
    `[...document.querySelectorAll('.td-task-title')].some(el => el.textContent === '冒烟详情任务')`), 8000);
  check("S3c 面板标题行内编辑同步任务行", titleSynced);

  // 子任务：连续录入两条（Enter 提交并保持输入）
  await cdp.eval(`document.querySelector('.td-detail [data-detail-add="subtasks"]').click()`);
  await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.td-detail .td-detail-add-input'))`), 8000);
  await cdp.eval(`(() => {
    const input = document.querySelector('.td-detail .td-detail-add-input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '子任务一');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    setter.call(input, '子任务二');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`);
  const subAdded = await waitFor(async () => await cdp.eval(
    `Number(document.querySelector('.td-detail').dataset.subtasks) === 2
      && Boolean(document.querySelector('.td-detail .td-detail-add-input'))`), 8000);
  await cdp.eval(`document.querySelector('.td-detail .td-detail-item .td-item-check').click()`);
  const subDone = await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-detail .td-detail-item').classList.contains('is-done')`), 8000);
  check("S3c 子任务连续录入且可勾选完成", subAdded && subDone, JSON.stringify({ subAdded, subDone }));

  // 检查项：三条连录 + Esc 收起输入 + 勾一条 → 进度条 1/3 + 删一条 → 1/2
  await cdp.eval(`document.querySelector('.td-detail [data-detail-add="checklist"]').click()`);
  await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.td-detail .td-detail-add-input'))`), 8000);
  await cdp.eval(`(() => {
    const input = document.querySelector('.td-detail .td-detail-add-input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    for (const name of ['核对样稿', '确认字号', '发送印厂']) {
      setter.call(input, name);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    }
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  })()`);
  const ckAdded = await waitFor(async () => await cdp.eval(
    `Number(document.querySelector('.td-detail').dataset.checklist) === 3
      && !document.querySelector('.td-detail .td-detail-add-input')`), 8000);
  const ckNum0 = await cdp.eval(
    `document.querySelector('.td-detail .td-detail-progress-num')?.textContent || ''`);
  await cdp.eval(`(() => {
    const ckItems = [...document.querySelectorAll('.td-detail .td-detail-section')]
      .find(s => s.querySelector('.td-detail-progress'));
    ckItems.querySelectorAll('.td-detail-item')[1].querySelector('.td-item-check').click();
  })()`);
  const ckProgress = await waitFor(async () => await cdp.eval(
    `Number(document.querySelector('.td-detail').dataset.checklistDone) === 1
      && document.querySelector('.td-detail .td-detail-progress-num')?.textContent === '1/3'`), 8000);
  check("S3c 检查项录入、勾选后进度条 1/3", ckAdded && ckNum0 === '0/3' && ckProgress,
    JSON.stringify({ ckAdded, ckNum0, ckProgress }));

  await cdp.eval(`(() => {
    const ckItems = [...document.querySelectorAll('.td-detail .td-detail-section')]
      .find(s => s.querySelector('.td-detail-progress'));
    ckItems.querySelectorAll('.td-detail-item')[2].querySelector('.td-item-remove').click();
  })()`);
  const ckRemoved = await waitFor(async () => await cdp.eval(
    `Number(document.querySelector('.td-detail').dataset.checklist) === 2
      && document.querySelector('.td-detail .td-detail-progress-num')?.textContent === '1/2'`), 8000);
  check("S3c 删除检查项即时更新进度", ckRemoved);

  // 过期档里的行点击同样开面板；收起按钮关闭
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoQuick === 'overdue'`), 8000);
  const overdueRowId = await cdp.eval(
    `document.querySelector('.td-group.is-overdue .td-task').getAttribute('data-task-id')`);
  await cdp.eval(`document.querySelector('.td-group.is-overdue .td-task .td-task-main').click()`);
  const overdueSelected = await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoDetail === '${overdueRowId}'`), 8000);
  check("S3c 过期档里的行点击同样打开详情面板", overdueSelected);
  await cdp.eval(`document.querySelector('.td-detail [data-detail-close]').click()`);
  const panelClosed = await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoDetail === ''
      && !document.querySelector('.td-detail')`), 8000);
  check("S3c 收起按钮关闭面板", panelClosed);
  // 退出过期档回默认视图（后面的删除步骤落在默认视图的首行）
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').click()`);
  const backToDefault = await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoQuick === ''
      && document.querySelector('.td-groups .td-group')?.dataset.date === '${localToday}'`), 8000);

  // 删除任务：垃圾桶 → 确认弹层 → 移除并收起（removeTask 的 UI 入口）
  await cdp.eval(`document.querySelector('.td-groups .td-task .td-task-main').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoDetail !== ''`), 8000);
  await cdp.eval(`document.querySelector('.td-detail [data-detail-delete]').click()`);
  const confirmReady = await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.td-overlay .td-confirm'))`), 8000);
  await cdp.eval(`document.querySelector('.td-overlay .td-confirm .bn-btn.danger').click()`);
  const deleted = await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoDetail === ''
      && ![...document.querySelectorAll('.td-task-title')].some(el => el.textContent === '冒烟详情任务')`), 8000);
  const tasksAfterDelete = await cdp.eval(
    `Number(document.querySelector('.td-host').dataset.todoTasks)`);
  check("S3c 详情面板删除任务（确认后移除并收起）", backToDefault && confirmReady && deleted && tasksAfterDelete === initial.tasks - 1,
    JSON.stringify({ backToDefault, confirmReady, deleted, tasksAfterDelete, initial: initial.tasks }));

  // ---------- S4 勾选完成 + 消散动画 ----------
  const doneBefore = await cdp.eval(`Number(document.querySelector('.td-host').dataset.todoDone)`);
  const firstId = await cdp.eval(`document.querySelector('.td-groups .td-task')?.getAttribute('data-task-id')`);
  await cdp.eval(`document.querySelector('.td-groups .td-task .td-check').click()`);
  // 关键时序：动画标记出现时数据尚未改变（toggle 在动画结束后才执行）
  // 同时验证粒子层已撒出粒子（canvas 挂 body、粒子数 ≥40，逻辑见 particles.js）
  const animSeen = await waitFor(async () => await cdp.eval(`(() => {
    const row = document.querySelector('.td-groups .td-task[data-task-id="${firstId}"]');
    const canvas = document.querySelector('.td-particle-canvas');
    const snap = {
      on: !!row && row.getAttribute('data-dissolving') === '1' && row.classList.contains('is-dissolving'),
      cnt: Number(document.querySelector('.td-host').dataset.todoDissolving),
      done: Number(document.querySelector('.td-host').dataset.todoDone),
      canvas: !!canvas && canvas.width > 0 && canvas.height > 0,
      particles: Number(document.querySelector('.td-host').dataset.todoParticles),
    };
    window.__tdAnimSnap = snap;
    return snap.on && snap.particles >= 40;
  })()`), 3000);
  const animSnapshot = animSeen ? await cdp.eval(`window.__tdAnimSnap`) : null;
  // 动画期间重复点击应被 ref 同步拦截，不能重复记账
  await cdp.eval(`document.querySelector('.td-groups .td-task[data-task-id="${firstId}"] .td-check')?.click()`);
  const checked = await waitFor(async () => {
    const n = await cdp.eval(`Number(document.querySelector('.td-host').dataset.todoDone)`);
    return n === doneBefore + 1 ? true : false;
  }, 8000);
  // 已完成项从待办分组里移除（groupTasks 跳过 done）
  const goneFromGroups = await cdp.eval(
    `!document.querySelector('.td-groups .td-task[data-task-id="${firstId}"]')`);
  check("S4 勾选任务标记完成并更新计数", checked && goneFromGroups, JSON.stringify({ doneBefore, checked, goneFromGroups }));
  const dissolveCleared = await waitFor(async () => await cdp.eval(
    `Number(document.querySelector('.td-host').dataset.todoDissolving) === 0`), 3000);
  check("S4b 勾选先播消散动画再改数据（含防重复）",
    Boolean(animSnapshot) && animSnapshot.cnt >= 1 && animSnapshot.done === doneBefore && dissolveCleared,
    JSON.stringify({ animSnapshot, dissolveCleared, doneBefore }));
  check("S4c 勾选撒出粒子且动画结束后粒子清空",
    Boolean(animSnapshot) && animSnapshot.canvas && animSnapshot.particles >= 40
      && dissolveCleared && await cdp.eval(
        `Number(document.querySelector('.td-host').dataset.todoParticles) === 0`),
    JSON.stringify({ canvas: animSnapshot?.canvas, particles: animSnapshot?.particles, dissolveCleared }));

  // ---------- S5 新建任务 ----------
  await cdp.eval(`document.querySelector('.td-toolbar-right .td-btn-add').click()`);
  const dialogReady = await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('.td-dialog .td-input'))`), 8000);
  check("S5 新建对话框打开", dialogReady);
  await cdp.eval(`(() => {
    const input = document.querySelector('.td-dialog .td-input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '冒烟新任务');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await cdp.eval(`document.querySelector('.td-dialog button[type=submit]').click()`);
  const added = await waitFor(async () => await cdp.eval(
    `[...document.querySelectorAll('.td-task-title')].some(el => el.textContent === '冒烟新任务')`), 8000);
  check("S5 新建任务出现在列表", added);

  // ---------- S6 拖拽改期（过期档里的过期任务拖到日历，先于顺延执行） ----------
  const overdueBeforeDrag = await cdp.eval(`Number(document.querySelector('.td-host').dataset.todoOverdue)`);
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoQuick === 'overdue'`), 8000);
  // 合成 DragEvent：dragstart 设 dataTransfer 与 dragId，随后同一 DataTransfer drop 到日历格
  const dragResult = await cdp.eval(`(async () => {
    const src = document.querySelector('.td-groups .td-group.is-overdue .td-task');
    // 选一个日期晚于今天的当月格（title 前 10 位是 YYYY-MM-DD），确保改期后不再算过期
    const cells = [...document.querySelectorAll('.td-cal-cell')]
      .filter(c => !c.classList.contains('is-muted') && c.title.slice(0, 10) > '${localToday}');
    const cell = cells[cells.length - 1];
    if (!src || !cell) return { ok: false, why: 'no src/cell' };
    const id = src.getAttribute('data-task-id');
    const dt = new DataTransfer();
    src.dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
    await new Promise(r => setTimeout(r, 120)); // 等 React 提交 dragId state
    cell.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    cell.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return { ok: true, id, cellTitle: cell.title };
  })()`);
  const overdueAfterDrag = await waitFor(async () => {
    const n = await cdp.eval(`Number(document.querySelector('.td-host').dataset.todoOverdue)`);
    return n < overdueBeforeDrag ? n : false;
  }, 8000);
  // 改期后任务离开过期档；过期档仍保持（拖到日历格不退出筛选）
  const stillOverdueView = await cdp.eval(`document.querySelector('.td-host').dataset.todoQuick === 'overdue'`);
  check("S6 过期任务可拖拽改期（过期数减少，仍留在过期档）", dragResult.ok && Boolean(overdueAfterDrag) && stillOverdueView,
    JSON.stringify({ dragResult, overdueBeforeDrag, overdueAfterDrag }));
  // 退出过期档，后续用例回到默认视图
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoQuick === ''`), 8000);

  // ---------- S6b 中栏普通任务可拖到另一日期分组改期 ----------
  const groupDrag = await cdp.eval(`(async () => {
    const groups = [...document.querySelectorAll('.td-groups .td-group[data-date]')]
      .filter(g => g.dataset.date !== 'undated' && g.querySelector('.td-task'));
    if (groups.length < 2) return { ok: false, why: '需要两个有任务的日期分组', n: groups.length };
    const srcGroup = groups[0], dstGroup = groups[1];
    const src = srcGroup.querySelector('.td-task');
    const id = src.getAttribute('data-task-id');
    const from = srcGroup.dataset.date, to = dstGroup.dataset.date;
    if (!id || from === to) return { ok: false, why: '分组异常', from, to, id };
    const dt = new DataTransfer();
    src.dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
    await new Promise(r => setTimeout(r, 120)); // 等 React 提交 dragId
    dstGroup.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    dstGroup.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return { ok: true, id, from, to };
  })()`);
  const movedToGroup = await waitFor(async () => groupDrag.ok && await cdp.eval(
    `Boolean(document.querySelector('.td-groups .td-group[data-date="${groupDrag.to}"] .td-task[data-task-id="${groupDrag.id}"]'))`), 8000);
  check("S6b 普通任务拖到日期分组可改期", groupDrag.ok && movedToGroup,
    JSON.stringify({ groupDrag, movedToGroup }));

  // ---------- S6c 真实原生 DnD（非合成事件）：CDP 鼠标 + dragIntercepted + dispatchDragEvent ----------
  // 合成 DragEvent 会掩盖时序问题：真实浏览器里 dragstart 后首批 dragover 可能早于 React
  // state 提交，若 onDragOver 依赖 state 判断是否 preventDefault，drop 永不触发。这里用
  // 浏览器原生拖放通道复现真实用户操作，确保 onDragOver 同步 preventDefault 的修复不回归。
  const dndInfo = await cdp.eval(`(() => {
    const row = document.querySelector('.td-groups .td-task[data-done="0"]');
    const main = row.querySelector('.td-task-main');
    const cells = [...document.querySelectorAll('.td-cal-cell')].filter(c => !c.classList.contains('is-muted') && !c.classList.contains('is-today'));
    const target = cells[cells.length - 1];
    const r = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x+b.width/2), y: Math.round(b.y+b.height/2) }; };
    return { id: row.getAttribute('data-task-id'), from: row.closest('.td-group')?.getAttribute('data-date'),
      main: r(main), target: r(target), targetTitle: target.title };
  })()`);
  const mouseEvt = (type, p, pressed) => cdp.send("Input.dispatchMouseEvent", {
    type, x: p.x, y: p.y,
    button: pressed || type === "mouseReleased" ? "left" : "none",
    buttons: pressed ? 1 : 0, clickCount: type === "mousePressed" ? 1 : 0,
  });
  await cdp.send("Input.setInterceptDrags", { enabled: true });
  cdp.events.length = 0; // 清事件，准备抓 dragIntercepted
  let dragData = null;
  await mouseEvt("mouseMoved", dndInfo.main, false);
  await mouseEvt("mousePressed", dndInfo.main, true);
  for (let i = 1; i <= 8; i++) {
    await mouseEvt("mouseMoved", {
      x: dndInfo.main.x + (dndInfo.target.x - dndInfo.main.x) * i / 8,
      y: dndInfo.main.y + (dndInfo.target.y - dndInfo.main.y) * i / 8,
    }, true);
  }
  await sleep(150);
  const intercepted = cdp.events.find((e) => e.method === "Input.dragIntercepted");
  dragData = intercepted?.params?.data || null;
  if (dragData) {
    await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", data: dragData, x: dndInfo.target.x, y: dndInfo.target.y, modifiers: 0 });
    await cdp.send("Input.dispatchDragEvent", { type: "dragOver", data: dragData, x: dndInfo.target.x, y: dndInfo.target.y, modifiers: 0 });
    await sleep(100);
    await cdp.send("Input.dispatchDragEvent", { type: "drop", data: dragData, x: dndInfo.target.x, y: dndInfo.target.y, modifiers: 0 });
    await sleep(100);
    await mouseEvt("mouseReleased", dndInfo.target, false);
  }
  await cdp.send("Input.setInterceptDrags", { enabled: false });
  const dndGroup = await cdp.eval(`(() => {
    const t = [...document.querySelectorAll('.td-task')].find(e => e.getAttribute('data-task-id') === '${dndInfo.id}');
    return t ? t.closest('.td-group')?.getAttribute('data-date') : 'gone';
  })()`);
  check("S6c 原生拖放（真实鼠标通道）可改期", Boolean(dragData) && dndGroup === dndInfo.targetTitle.split(' · ')[0],
    JSON.stringify({ dndInfo, intercepted: Boolean(dragData), dndGroup }));

  // ---------- S7 过期档内「全部顺延」：清空过期并落到「今日」档 ----------
  const overdueBeforePostpone = await cdp.eval(`Number(document.querySelector('.td-host').dataset.todoOverdue)`);
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoQuick === 'overdue'`), 8000);
  const postponeBtn = await cdp.eval(`(() => {
    const b = document.querySelector('.td-quick [data-quick-postpone]');
    return { present: Boolean(b), disabled: b ? b.disabled : null };
  })()`);
  await cdp.eval(`document.querySelector('.td-quick [data-quick-postpone]').click()`);
  const postponed = await waitFor(async () => await cdp.eval(
    `Number(document.querySelector('.td-host').dataset.todoOverdue) === 0`), 8000);
  // 顺延后视图跟到「今日」档：顺延来的任务与原有今日任务同列，过期档按钮随档消失
  const landed = await waitFor(async () => await cdp.eval(`(() => {
    const host = document.querySelector('.td-host');
    const groups = [...document.querySelectorAll('.td-groups .td-group[data-date]')];
    return host.dataset.todoQuick === 'today' && groups.length === 1 && groups[0].dataset.date === '${localToday}'
      && !document.querySelector('.td-quick [data-quick-postpone]')
      && document.querySelectorAll('.td-groups .td-task').length >= ${overdueBeforePostpone};
  })()`), 8000);
  check("S7 过期档内全部顺延清空过期并落到今日档", overdueBeforePostpone > 0 && postponeBtn.present
    && postponeBtn.disabled === false && postponed && landed,
    JSON.stringify({ overdueBeforePostpone, postponeBtn, postponed, landed }));

  // 过期清零后再进过期档：分档空态、不给「新建任务」、「全部顺延」禁用
  await cdp.eval(`document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"]').click()`);
  const overdueEmpty = await waitFor(async () => await cdp.eval(`(() => {
    const host = document.querySelector('.td-host');
    const btn = document.querySelector('.td-quick [data-quick-postpone]');
    return host.dataset.todoQuick === 'overdue' && Boolean(document.querySelector('.td-groups .td-empty'))
      && document.querySelectorAll('.td-groups .td-group').length === 0 && Boolean(btn) && btn.disabled;
  })()`), 8000);
  const overdueEmptyText = await cdp.eval(`(() => ({
    hint: document.querySelector('.td-groups .td-empty p')?.textContent || '',
    noAdd: !document.querySelector('.td-groups .td-empty .bn-btn'),
    chipBadgeGone: !document.querySelector('.td-quick .td-quick-chip[data-quick="overdue"] .td-quick-count'),
  }))()`);
  check("S7b 无过期时过期档为空态：按钮禁用、不给新建、计数徽标隐去", overdueEmpty
    && overdueEmptyText.hint === '没有过期任务' && overdueEmptyText.noAdd && overdueEmptyText.chipBadgeGone,
    JSON.stringify({ overdueEmpty, ...overdueEmptyText }));

  // ---------- S8 刷新持久化 ----------
  await sleep(700); // 等防抖保存落地
  const beforeReload = await cdp.eval(`Number(document.querySelector('.td-host').dataset.todoTasks)`);
  await cdp.send("Page.reload", { ignoreCache: false });
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  const afterReload = await cdp.eval(`Number(document.querySelector('.td-host').dataset.todoTasks)`);
  check("S8 刷新后任务数保持（持久化）", afterReload === beforeReload && afterReload > 0, JSON.stringify({ beforeReload, afterReload }));
  check("S8 顺延结果持久化（过期仍为 0）", await cdp.eval(`Number(document.querySelector('.td-host').dataset.todoOverdue) === 0`));

  // ---------- S9 主题适配 ----------
  const themeOk = await cdp.eval(`(() => {
    const app = document.querySelector('.td-app');
    const task = document.querySelector('.td-task');
    const cs = app ? getComputedStyle(app) : null;
    const ts = task ? getComputedStyle(task) : null;
    return Boolean(cs && ts && cs.color && ts.borderLeftColor && ts.borderLeftColor !== 'rgb(0, 0, 0)');
  })()`);
  check("S9 任务条取色来自主题令牌（非默认黑）", themeOk);

  // ---------- S10 关联笔记：准备测试文档 + 编辑框入口 ----------
  const boot = await api(appPort, "GET", "/api/bootstrap");
  const notebookId = boot.notebooks?.[0]?.id;
  const linkedDoc = await api(appPort, "POST", "/api/docs", {
    notebookId, title: "冒烟关联笔记-待办",
  });
  check("S10 测试笔记创建成功", Boolean(linkedDoc?.id), JSON.stringify({ notebookId, docId: linkedDoc?.id }));

  // 行点击先开详情面板，再经面板「编辑」进编辑弹窗
  await cdp.eval(`document.querySelector('.td-groups .td-task-main').click()`);
  const detailOpened = await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoDetail !== ''`), 8000);
  await cdp.eval(`document.querySelector('.td-detail [data-detail-edit]').click()`);
  const fieldReady = await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.td-dialog .td-notefield .td-noteref-add'))`), 8000);
  check("S10 行点击开详情面板，经面板编辑进编辑框", detailOpened && fieldReady,
    JSON.stringify({ detailOpened, fieldReady }));

  // ---------- S11 选择器：最近笔记 + 防抖搜索 ----------
  await cdp.eval(`document.querySelector('.td-dialog .td-noteref-add').click()`);
  const pickerReady = await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.td-dialog .td-note-picker'))`), 8000);
  const recentReady = await waitFor(async () => await cdp.eval(
    `document.querySelectorAll('.td-dialog .td-note-result').length > 0`), 8000);
  check("S11 笔记选择器加载最近笔记", pickerReady && recentReady,
    JSON.stringify({ pickerReady, recentReady }));

  await cdp.eval(`(() => {
    const input = document.querySelector('.td-dialog [data-note-search]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '冒烟关联笔记');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const hitReady = await waitFor(async () => await cdp.eval(
    `[...document.querySelectorAll('.td-note-result')].some(e => e.getAttribute('data-doc-title')?.includes('冒烟关联笔记'))`), 8000);
  check("S11 搜索命中测试笔记", hitReady);

  // ---------- S12 选中 → chip → 保存 → 任务行标记 ----------
  const picked = await cdp.eval(`(() => {
    const hit = [...document.querySelectorAll('.td-note-result')]
      .find(e => e.getAttribute('data-doc-title')?.includes('冒烟关联笔记'));
    if (!hit) return false;
    hit.click();
    return true;
  })()`);
  const chipReady = await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.td-dialog .td-noteref-open'))`), 8000);
  check("S12 选中后编辑框出现关联 chip", picked && chipReady);

  await cdp.eval(`document.querySelector('.td-dialog button[type=submit]').click()`);
  const linkSaved = await waitFor(async () => await cdp.eval(
    `Number(document.querySelector('.td-host').dataset.todoNoteLinks) >= 1`), 8000);
  const linkedTaskId = await cdp.eval(
    `document.querySelector('.td-task[data-note-refs="1"]')?.getAttribute('data-task-id') || ''`);
  check("S12 保存后任务行显示回形针与关联计数", linkSaved && Boolean(linkedTaskId),
    JSON.stringify({ linkSaved, linkedTaskId }));

  // ---------- S13 刷新持久化 ----------
  await sleep(700);
  await cdp.send('Page.reload', { ignoreCache: false });
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  const persisted = await cdp.eval(`(() => {
    const host = document.querySelector('.td-host');
    const task = document.querySelector('.td-task[data-task-id="${linkedTaskId}"]');
    return { links: Number(host.dataset.todoNoteLinks), badge: Boolean(task && task.querySelector('.td-task-note')) };
  })()`);
  check("S13 刷新后关联笔记保持", persisted.links >= 1 && persisted.badge, JSON.stringify(persisted));

  // ---------- S14 回形针跳转笔记（hook openDoc 验证目标） ----------
  const jump = await cdp.eval(`(async () => {
    const app = window.__bnApp;
    if (!app || typeof app.openDoc !== 'function') return { ok: false, why: 'no openDoc' };
    const orig = app.openDoc.bind(app);
    app.openDoc = (...args) => { window.__todoOpened = args; return orig(...args); };
    const btn = document.querySelector('.td-task[data-task-id="${linkedTaskId}"] .td-task-note');
    if (!btn) return { ok: false, why: 'no badge' };
    btn.click();
    await new Promise(r => setTimeout(r, 150));
    return { ok: true, docId: window.__todoOpened?.[0] || '', opts: window.__todoOpened?.[1] || null };
  })()`);
  check("S14 点击回形针跳转到关联笔记", jump.ok && jump.docId === linkedDoc.id,
    JSON.stringify({ jump, expected: linkedDoc.id }));

  // ---------- S15 取消关联 ----------
  await cdp.send('Page.reload', { ignoreCache: false });
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  if (!await cdp.eval(`Boolean(document.querySelector('.td-host'))`)) {
    await cdp.eval(`document.querySelector('.sy-dock-rail .dock__item[data-type="${DOCK_KEY}"]').click()`);
    await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  }
  await cdp.eval(`document.querySelector('.td-task[data-task-id="${linkedTaskId}"] .td-task-main').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoDetail !== ''`), 8000);
  await cdp.eval(`document.querySelector('.td-detail [data-detail-edit]').click()`);
  const chipPersisted = await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.td-dialog .td-noteref-open'))`), 8000);
  await cdp.eval(`document.querySelector('.td-dialog .td-noteref-remove').click()`);
  const chipGone = await waitFor(async () => await cdp.eval(
    `!document.querySelector('.td-dialog .td-noteref-open')`), 8000);
  await cdp.eval(`document.querySelector('.td-dialog button[type=submit]').click()`);
  const unlinked = await waitFor(async () => await cdp.eval(
    `Number(document.querySelector('.td-host').dataset.todoNoteLinks) === 0`), 8000);
  check("S15 取消关联后 chip 与回形针消失", chipPersisted && chipGone && unlinked,
    JSON.stringify({ chipPersisted, chipGone, unlinked }));

  // ---------- S15b 详情面板关联笔记：面板内检索 → 立即落库 → 持久化 → × 取消 ----------
  // S15 结束时该任务已无关联（todoNoteLinks=0），面板流程从零开始完整走一遍
  await cdp.eval(`document.querySelector('.td-task[data-task-id="${linkedTaskId}"] .td-task-main').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoDetail === '${linkedTaskId}'`), 8000);
  const noteSectionReady = await cdp.eval(`(() => {
    const section = document.querySelector('.td-detail .td-detail-noterefs');
    return { present: Boolean(section),
      caption: section?.querySelector('.td-detail-caption span')?.textContent || '',
      addBtn: Boolean(section?.querySelector('[data-detail-add-note]')) };
  })()`);
  check("S15b 面板关联笔记小节常驻（标题+计数+添加入口）", noteSectionReady.present
    && noteSectionReady.caption.includes('关联笔记') && noteSectionReady.addBtn,
    JSON.stringify(noteSectionReady));

  await cdp.eval(`document.querySelector('.td-detail [data-detail-add-note]').click()`);
  const panelPickerReady = await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.td-detail .td-note-picker'))`), 8000);
  const panelRecentReady = await waitFor(async () => await cdp.eval(
    `document.querySelectorAll('.td-detail .td-note-result').length > 0`), 8000);
  check("S15b 面板内选择器打开并加载最近笔记", panelPickerReady && panelRecentReady,
    JSON.stringify({ panelPickerReady, panelRecentReady }));

  await cdp.eval(`(() => {
    const input = document.querySelector('.td-detail [data-note-search]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '冒烟关联笔记');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const panelHit = await waitFor(async () => await cdp.eval(
    `[...document.querySelectorAll('.td-detail .td-note-result')].some(e => e.getAttribute('data-doc-title')?.includes('冒烟关联笔记'))`), 8000);
  check("S15b 面板内防抖搜索命中测试笔记", panelHit);

  // 选中即落库（linkNote 增量写，不等任何提交）：选择器收起、chip 出现、任务行回形针出现
  await cdp.eval(`[...document.querySelectorAll('.td-detail .td-note-result')]
    .find(e => e.getAttribute('data-doc-title')?.includes('冒烟关联笔记')).click()`);
  const panelLinked = await waitFor(async () => await cdp.eval(`(() => {
    const host = document.querySelector('.td-host');
    const detail = document.querySelector('.td-detail');
    const row = document.querySelector('.td-task[data-task-id="${linkedTaskId}"]');
    return host.dataset.todoNoteLinks === '1' && detail.dataset.noteRefs === '1'
      && Boolean(detail.querySelector('.td-noteref-open')) && !detail.querySelector('.td-note-picker')
      && Boolean(row?.querySelector('.td-task-note'));
  })()`), 8000);
  check("S15b 面板选中笔记立即关联（chip + 行回形针 + 选择器收起）", panelLinked);

  // 刷新持久化（防抖保存落地后 reload）
  await sleep(700);
  await cdp.send('Page.reload', { ignoreCache: false });
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  await cdp.eval(`document.querySelector('.td-task[data-task-id="${linkedTaskId}"] .td-task-main').click()`);
  const panelPersisted = await waitFor(async () => await cdp.eval(`(() => {
    const detail = document.querySelector('.td-detail');
    return detail?.dataset.noteRefs === '1' && Boolean(detail.querySelector('.td-noteref-open'));
  })()`), 8000);
  check("S15b 刷新后面板关联保持", panelPersisted);

  // 面板内 × 取消：即时生效，行回形针消失
  await cdp.eval(`document.querySelector('.td-detail .td-noteref-remove').click()`);
  const panelUnlinked = await waitFor(async () => await cdp.eval(`(() => {
    const detail = document.querySelector('.td-detail');
    const row = document.querySelector('.td-task[data-task-id="${linkedTaskId}"]');
    return Number(document.querySelector('.td-host').dataset.todoNoteLinks) === 0
      && detail.dataset.noteRefs === '0' && !detail.querySelector('.td-noteref-open')
      && !(row?.querySelector('.td-task-note'));
  })()`), 8000);
  check("S15b 面板 × 取消关联即时生效", panelUnlinked);
  await cdp.eval(`document.querySelector('.td-detail [data-detail-close]').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoDetail === ''`), 8000);

  // ---------- S16 提醒：编辑框设置 + 任务行标记 ----------
  await cdp.eval(`document.querySelector('.td-groups .td-task-main').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoDetail !== ''`), 8000);
  await cdp.eval(`document.querySelector('.td-detail [data-detail-edit]').click()`);
  const remindField = await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.td-dialog input[type="datetime-local"]'))`), 8000);
  check("S16 编辑框出现提醒字段与快捷预设", remindField && await cdp.eval(
    `document.querySelectorAll('.td-dialog .td-remind-chip').length >= 3`));
  // 用「10 分钟后」预设（未来时刻，不会立刻触发）
  await cdp.eval(`document.querySelector('.td-dialog .td-remind-chip').click()`);
  const presetValue = await cdp.eval(`document.querySelector('.td-dialog input[type="datetime-local"]').value`);
  await cdp.eval(`document.querySelector('.td-dialog button[type=submit]').click()`);
  const reminderSaved = await waitFor(async () => await cdp.eval(
    `Number(document.querySelector('.td-host').dataset.todoReminders) >= 1`), 8000);
  const reminderTaskId = await cdp.eval(
    `[...document.querySelectorAll('.td-task')].find(e => (e.getAttribute('data-reminder') || '').length > 0)?.getAttribute('data-task-id') || ''`);
  const clockShown = await cdp.eval(
    `Boolean(document.querySelector('.td-task[data-task-id="${reminderTaskId}"] .td-task-remind'))`);
  check("S16 保存后任务行出现闹钟与提醒时间", reminderSaved && Boolean(reminderTaskId) && clockShown,
    JSON.stringify({ reminderSaved, reminderTaskId, presetValue, clockShown }));

  // ---------- S17 内核后台扫描：到点入队系统通知 ----------
  // 把提醒时刻改到 1 分钟前（内核 2 小时窗口内），等 ticker（15s）扫描入队
  await sleep(700); // 先让前端防抖保存落地，再改存储
  const pad = (n) => String(n).padStart(2, "0");
  const d = new Date(Date.now() - 60000);
  const pastAt = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  await api(appPort, "GET", "/api/plugin-storage/todo/data").then(async (stored) => {
    const value = stored.value;
    const task = value.tasks.find((t) => t.id === reminderTaskId);
    if (task) task.reminder = { at: pastAt };
    return api(appPort, "PUT", "/api/plugin-storage/todo/data", { value });
  });
  let reminderNotice = null;
  const noticeOk = await waitFor(async () => {
    const r = await api(appPort, "GET", "/api/desktop/notifications").catch(() => ({ notifications: [] }));
    reminderNotice = (r.notifications || []).find((n) =>
      n.kind === "todo.reminder" && n.target?.taskId === reminderTaskId) || null;
    return Boolean(reminderNotice);
  }, 25000, 500);
  check("S17 内核到点入队系统通知（无需打开页签）", noticeOk,
    JSON.stringify({ pastAt, reminderNotice }));

  // ---------- S18 账本防重复 ----------
  await sleep(16000); // 再等至少一个 ticker 周期
  const after = await api(appPort, "GET", "/api/desktop/notifications");
  const repeatCount = (after.notifications || []).filter((n) =>
    n.kind === "todo.reminder" && n.target?.taskId === reminderTaskId).length;
  check("S18 同一提醒不重复入队", repeatCount === 1, JSON.stringify({ repeatCount }));

  // ---------- S19 清除提醒 ----------
  await cdp.send("Page.reload", { ignoreCache: false });
  await waitFor(async () => await cdp.eval(`document.querySelector('.td-host')?.dataset.todoReady === '1'`), 15000);
  await cdp.eval(`document.querySelector('.td-task[data-task-id="${reminderTaskId}"] .td-task-main').click()`);
  await waitFor(async () => await cdp.eval(
    `document.querySelector('.td-host').dataset.todoDetail !== ''`), 8000);
  await cdp.eval(`document.querySelector('.td-detail [data-detail-edit]').click()`);
  const hadReminder = await waitFor(async () => await cdp.eval(
    `Boolean(document.querySelector('.td-dialog .td-remind-clear'))`), 8000);
  await cdp.eval(`document.querySelector('.td-dialog .td-remind-clear').click()`);
  await cdp.eval(`document.querySelector('.td-dialog button[type=submit]').click()`);
  const cleared = await waitFor(async () => await cdp.eval(
    `Number(document.querySelector('.td-host').dataset.todoReminders) === 0`), 8000);
  check("S19 清除提醒后任务行闹钟消失", hadReminder && cleared, JSON.stringify({ hadReminder, cleared }));

  drainErrors();
  check("S20 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)]).slice(0, 300));
} catch (e) {
  failed += 1;
  console.error("  FATAL", e.stack || e);
} finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
