// 一次性验证：侧栏「标签册」重构——行式索引 + 印力条 + 筛选/渐进披露。
// 模式照搬 smoke/smoke_ui.mjs：临时数据目录起 serve，无头 Edge（CDP）驱动真实 UI。
// 用法：node scratch/verify-tag-register.mjs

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

async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await fn()) return true; } catch { /* 重试 */ }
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
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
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
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 20000);
    });
  }

  async eval(expr) {
    const res = await this.send("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`页面异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }
}

// ---------- main ----------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-tagreg-"));
const shotDir = path.join(os.tmpdir(), `bn-tagreg-shots-${Date.now()}`);
fs.mkdirSync(shotDir, { recursive: true });

const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) {
  console.error("未找到 Edge");
  process.exit(1);
}
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-edge-tagreg-"));
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=1500,950",
  "about:blank",
], { stdio: "ignore" });

// 带重试的 API 调用（serve 启动建库会短暂持有空间写锁，与紧跟的写请求偶发撞锁）
async function api(method, apiPath, body, tries = 6) {
  let lastErr;
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${appPort}${apiPath}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      await sleep(500);
    }
  }
  throw lastErr;
}

let cdp = null;
try {
  let targets = null;
  await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    targets = await res.json();
    return Array.isArray(targets);
  }, 20000);
  const newTab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
  const tab = await newTab.json();
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}",
  });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 2, mobile: false });

  const shot = async (name) => {
    const res = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(shotDir, name), Buffer.from(res.data, "base64"));
    return path.join(shotDir, name);
  };

  // ---------- 夹具：一个笔记本 + 14 个标签（含长短名、英文混合大小写）+ 1 个书签 ----------
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".sb-nb-row").length > 0`), 20000);

  const nb = await api("POST", "/api/notebooks", { name: "验证库" });
  // 频次：工作×10 项目评审×6 随笔×4 读书×3 旅行×2 + 9 个单频（共 14 个标签 > 8 触发筛选与披露）
  const tagPlan = [
    { tags: ["工作"], docs: 10 },
    { tags: ["项目评审"], docs: 6 },
    { tags: ["随笔"], docs: 4 },
    { tags: ["读书"], docs: 3 },
    { tags: ["旅行"], docs: 2 },
    { tags: ["AI笔记"], docs: 1 },
    { tags: ["daily-note"], docs: 1 },
    { tags: ["一个相当长相当长的标签名字用来验证省略号"], docs: 1 },
    { tags: ["灵感"], docs: 1 },
    { tags: ["会议纪要"], docs: 1 },
    { tags: ["草稿"], docs: 1 },
    { tags: ["待办"], docs: 1 },
    { tags: ["摘抄"], docs: 1 },
    { tags: ["周报"], docs: 1 },
  ];
  let docSeq = 0;
  for (const plan of tagPlan) {
    for (let i = 0; i < plan.docs; i += 1) {
      docSeq += 1;
      const doc = await api("POST", "/api/docs", { notebookId: nb.id, title: `文档${docSeq}` });
      await api("PUT", `/api/docs/${doc.id}/tree`, {
        blocks: [{ type: "paragraph", content: `${plan.tags.map((t) => `#${t}#`).join(" ")} 正文内容` }],
      });
    }
  }
  // 书签夹具：块 attrs.bookmark
  const bmDoc = await api("POST", "/api/docs", { notebookId: nb.id, title: "书签宿主" });
  await api("PUT", `/api/docs/${bmDoc.id}/tree`, {
    blocks: [
      { type: "paragraph", content: "无标签段落" },
      { type: "heading", content: "首页", attrs: { bookmark: "主页" } },
    ],
  });

  // 刷新页面拿最新 bootstrap（标签索引随写盘更新；欢迎文档可能自带标签，期望值从 API 推导）
  await cdp.eval(`location.reload()`);
  await waitFor(async () => await cdp.eval(`document.querySelectorAll(".sb-tag-row").length > 0`), 20000);
  const tagsApi = await api("GET", "/api/tags");
  const totalTags = tagsApi.tags.length;

  // 页内取「标签册」分区（第一个 head 含「标签」的 sb-misc-sec）的辅助表达式
  const sec = `(() => {
    const secEl = [...document.querySelectorAll(".sb-misc-sec")].find((s) => s.querySelector(".sb-misc-head")?.textContent.includes("标签"));
    return secEl;
  })()`;
  const rowsInSec = `${sec}?.querySelectorAll(".sb-tag-row").length`;

  // ---------- T1 结构：折叠态 8 行 + 筛选框 + 「还有 N 个」 ----------
  const struct1 = await cdp.eval(`(() => {
    const secEl = ${sec};
    const head = secEl?.querySelector(".sb-misc-head");
    const rows = [...(secEl?.querySelectorAll(".sb-tag-row") || [])];
    return {
      headText: head?.textContent.trim(),
      headAria: head?.getAttribute("aria-expanded"),
      rowCount: rows.length,
      filterPresent: Boolean(secEl?.querySelector(".sb-tag-filter input")),
      moreText: secEl?.querySelector(".sb-tag-more")?.textContent.trim(),
      rowsScrollable: secEl?.querySelector(".sb-tag-rows")?.classList.contains("scrollable"),
      totalTagsApi: ${totalTags},
    };
  })()`);
  check("T1 分区头渲染且展开", struct1.headText?.includes("标签") && struct1.headAria === "true", JSON.stringify(struct1));
  check("T1 API 标签数与页内折叠态一致（>8 时恰 8 行）",
    struct1.totalTagsApi > 8 && struct1.rowCount === 8 && !struct1.rowsScrollable, JSON.stringify(struct1));
  check("T1 筛选框出现", struct1.filterPresent, JSON.stringify(struct1));
  check("T1 披露行显示剩余数", struct1.moreText === `还有 ${struct1.totalTagsApi - 8} 个标签`, JSON.stringify(struct1));

  // ---------- T2 印力条：首行（频次 10）条宽为满，次行按 √ 缩放 ----------
  const bars = await cdp.eval(`(() => {
    const rows = [...(${sec}?.querySelectorAll(".sb-tag-row") || [])];
    return rows.map((row) => {
      const bar = row.querySelector(".sb-tag-bar");
      const rect = bar ? bar.getBoundingClientRect() : null;
      return {
        tag: row.querySelector(".sb-tag-name")?.textContent,
        count: row.querySelector(".sb-tag-count")?.textContent,
        barWidth: rect ? Math.round(rect.width) : null,
      };
    });
  })()`);
  const top = bars.find((b) => b.count === "10");
  const second = bars.find((b) => b.count === "6");
  const ratio = top && second && top.barWidth ? second.barWidth / top.barWidth : 0;
  check("T2 首行印力条最宽且次行 ≈ √0.6", top?.barWidth > 0 && Math.abs(ratio - Math.sqrt(0.6)) < 0.06, JSON.stringify({ ratio, bars: bars.slice(0, 3) }));
  await shot("1-tag-register-collapsed.png");

  // ---------- T3 筛选：大小写不敏感；Esc 清空恢复 ----------
  await cdp.eval(`(() => {
    const input = ${sec}?.querySelector(".sb-tag-filter input");
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "ai");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(200);
  const filtered = await cdp.eval(`(() => {
    const secEl = ${sec};
    const rows = [...(secEl?.querySelectorAll(".sb-tag-row") || [])];
    return {
      tags: rows.map((r) => r.dataset.tagRow),
      moreGone: !secEl?.querySelector(".sb-tag-more"),
      scrollable: secEl?.querySelector(".sb-tag-rows")?.classList.contains("scrollable"),
    };
  })()`);
  check("T3 筛选 ai 命中 AI笔记与 daily-note（大小写不敏感）",
    filtered.tags.length === 2 && filtered.tags.includes("AI笔记") && filtered.tags.includes("daily-note"), JSON.stringify(filtered));
  check("T3 筛选态收起披露行并启用内滚", filtered.moreGone && filtered.scrollable, JSON.stringify(filtered));

  await cdp.eval(`(() => {
    const input = ${sec}?.querySelector(".sb-tag-filter input");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  })()`);
  await sleep(150);
  check("T3 Esc 清空筛选恢复 8 行", await cdp.eval(rowsInSec) === 8);

  await cdp.eval(`(() => {
    const input = ${sec}?.querySelector(".sb-tag-filter input");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "不存在的标签xyz");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(150);
  const emptyHint = await cdp.eval(`${sec}?.querySelector(".sb-tag-empty")?.textContent.trim()`);
  check("T3 无匹配出空态提示", emptyHint === "没有匹配的标签", JSON.stringify(emptyHint));
  await cdp.eval(`(() => {
    const input = ${sec}?.querySelector(".sb-tag-filter input");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  })()`);
  await sleep(150);

  // ---------- T4 展开：全部行 + 内滚 + 「收起标签」 ----------
  await cdp.eval(`${sec}?.querySelector(".sb-tag-more").click()`);
  await sleep(350);
  const expanded = await cdp.eval(`(() => {
    const secEl = ${sec};
    const rows = [...(secEl?.querySelectorAll(".sb-tag-row") || [])];
    const scroll = secEl?.querySelector(".sb-tag-rows");
    return {
      rowCount: rows.length,
      moreText: secEl?.querySelector(".sb-tag-more")?.textContent.trim(),
      scrollable: scroll?.classList.contains("scrollable"),
      scrollHeight: scroll?.scrollHeight,
      clientHeight: scroll?.clientHeight,
    };
  })()`);
  check("T4 展开出全部行", expanded.rowCount === totalTags, JSON.stringify({ ...expanded, totalTags }));
  check("T4 展开态文案变收起标签", expanded.moreText === "收起标签", JSON.stringify(expanded));
  check("T4 展开态限高内滚", expanded.scrollable && expanded.scrollHeight > expanded.clientHeight, JSON.stringify(expanded));
  await shot("2-tag-register-expanded.png");

  // ---------- T5 行内省略号：长标签名不破版 ----------
  const ellipsis = await cdp.eval(`(() => {
    const row = [...(${sec}?.querySelectorAll(".sb-tag-row") || [])].find((r) => r.dataset.tagRow?.includes("相当长"));
    const name = row?.querySelector(".sb-tag-name");
    const style = name ? getComputedStyle(name) : null;
    const overflowed = name ? name.scrollWidth > name.clientWidth : false;
    return { white: style?.whiteSpace, ell: style?.textOverflow, overflowed };
  })()`);
  check("T5 长标签名省略号收窄不破版", ellipsis.white === "nowrap" && ellipsis.ell === "ellipsis" && ellipsis.overflowed, JSON.stringify(ellipsis));

  // ---------- T6 点击契约：行 → 搜索浮层带词 ----------
  await cdp.eval(`(() => {
    const row = [...(${sec}?.querySelectorAll(".sb-tag-row") || [])].find((r) => r.dataset.tagRow === "随笔");
    row.click();
  })()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("search-overlay")?.classList.contains("hidden")`), 6000);
  const searchQuery = await cdp.eval(`document.querySelector("#search-overlay input")?.value`);
  check("T6 标签行打开搜索并带词", searchQuery === "随笔", JSON.stringify(searchQuery));
  await shot("3-tag-opens-search.png");
  await cdp.eval(`document.querySelector("#search-overlay input")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(300);

  // ---------- T7 书签区：行式渲染 + 契约 ----------
  const bm = await cdp.eval(`(() => {
    const bmSec = [...document.querySelectorAll(".sb-misc-sec")].find((s) => s.querySelector(".sb-misc-head")?.textContent.includes("书签"));
    const row = bmSec?.querySelector(".sb-tag-row");
    return {
      headPresent: Boolean(bmSec),
      rowName: row?.querySelector(".sb-tag-name")?.textContent,
      count: row?.querySelector(".sb-tag-count")?.textContent,
      noFilter: !bmSec?.querySelector(".sb-tag-filter"),
    };
  })()`);
  check("T7 书签区行式渲染且无筛选框", bm.headPresent && bm.rowName === "主页" && bm.count === "1" && bm.noFilter, JSON.stringify(bm));
  await cdp.eval(`(() => {
    const bmSec = [...document.querySelectorAll(".sb-misc-sec")].find((s) => s.querySelector(".sb-misc-head")?.textContent.includes("书签"));
    bmSec.querySelector(".sb-tag-row").click();
  })()`);
  await waitFor(async () => await cdp.eval(`!document.getElementById("search-overlay")?.classList.contains("hidden")`), 6000);
  const bmQuery = await cdp.eval(`document.querySelector("#search-overlay input")?.value`);
  check("T7 书签行打开 bookmark: 搜索", bmQuery === "bookmark:主页", JSON.stringify(bmQuery));
  await cdp.eval(`document.querySelector("#search-overlay input")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(300);

  // ---------- T8 分区头折叠：主体 0 高 + inert、再点恢复 ----------
  await cdp.eval(`(() => {
    const secEl = ${sec};
    secEl.querySelector(".sb-misc-head").click();
  })()`);
  await sleep(450);
  const collapsedSec = await cdp.eval(`(() => {
    const secEl = ${sec};
    const head = secEl?.querySelector(".sb-misc-head");
    const body = secEl?.querySelector(".sb-misc-body");
    return {
      aria: head?.getAttribute("aria-expanded"),
      inert: body?.inert,
      height: body ? Math.round(body.getBoundingClientRect().height) : null,
    };
  })()`);
  check("T8 分区头折叠后主体 0 高且 inert", collapsedSec.aria === "false" && collapsedSec.inert === true && collapsedSec.height === 0, JSON.stringify(collapsedSec));
  await cdp.eval(`(() => {
    const secEl = ${sec};
    secEl.querySelector(".sb-misc-head").click();
  })()`);
  await sleep(450);
  check("T8 再点恢复展开", await cdp.eval(rowsInSec) === totalTags);

  // ---------- T9 暗色主题：印力条取墨夜朱砂淡染（accent-ring 35%） ----------
  await cdp.eval(`document.documentElement.setAttribute("data-theme", "dark")`);
  await sleep(200);
  const darkBar = await cdp.eval(`(() => {
    const bar = ${sec}?.querySelector(".sb-tag-bar");
    return { barBg: getComputedStyle(bar).backgroundColor };
  })()`);
  const darkAlpha = Number((darkBar.barBg.match(/\/\s*([0-9.]+)\)?$/) || [])[1]);
  check("T9 暗色印力条 alpha=0.35（墨夜 accent-ring）", darkAlpha === 0.35, JSON.stringify({ darkBar, darkAlpha }));
  await shot("4-tag-register-dark.png");
  await cdp.eval(`document.documentElement.setAttribute("data-theme", "light")`);

  // ---------- T10 页面零异常 ----------
  const errors = [];
  for (const ev of cdp.events) {
    if (ev.method === "Runtime.exceptionThrown") errors.push(ev.params.exceptionDetails?.exception?.description || "exception");
    if (ev.method === "Runtime.consoleAPICalled" && ev.params.type === "error") {
      errors.push(ev.params.args?.map((a) => a.value ?? a.description).join(" "));
    }
  }
  check("T10 交互全程零页面异常", errors.length === 0, JSON.stringify(errors).slice(0, 300));

  console.log(`\n截图目录：${shotDir}`);
} finally {
  try { browser?.kill(); } catch { /* 退出尽力而为 */ }
  try { server?.kill(); } catch { /* 退出尽力而为 */ }
}

console.log(`\n通过 ${passed}，失败 ${failed}`);
process.exit(failed ? 1 : 0);
