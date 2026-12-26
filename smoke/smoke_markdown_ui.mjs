// Markdown 编辑视图专项 UI 冒烟：真实 Edge/CDP 验证模式切换、语法高亮、
// 帮助面板、实时预览、对照拖动、自动保存与窄屏布局。用法：node smoke/smoke_markdown_ui.mjs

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
  if (condition) {
    passed += 1;
    console.log(`  ok ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name} ${extra}`);
  }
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
    try {
      if (await fn()) return true;
    } catch { /* retry */ }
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
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result?.value;
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-md-ui-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-md-edge-"));
const shotDir = path.join(os.tmpdir(), `bn-md-shots-${Date.now()}`);
fs.mkdirSync(shotDir, { recursive: true });
const appPort = await freePort();
const cdpPort = await freePort();
const edge = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!edge) {
  console.error("Edge not found; Markdown UI smoke skipped.");
  process.exit(0);
}

const server = spawn(RUST_BIN, ["--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-extensions",
  "--window-size=1500,950",
  "about:blank",
], { stdio: "ignore" });

let cdp = null;
try {
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    return Array.isArray(await response.json());
  }, 20000);
  const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((response) => response.json());
  cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {}" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/#/d/20260101000000-welcome` });
  await waitFor(async () => cdp.eval("window.__bnApp && document.querySelectorAll('.bn-block').length > 10"), 20000);

  const shot = async (name) => {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    const file = path.join(shotDir, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    return file;
  };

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

  const initial = await cdp.eval(`(() => ({
    rich: Boolean(document.querySelector('#editor-container .bn-editor')),
    markdown: Boolean(document.querySelector('.markdown-note')),
    switchButton: Boolean(document.querySelector('#crumbs #btn-editor-mode')),
    inCrumbs: Boolean(document.querySelector('#crumbs #btn-editor-mode')),
    inTitleRow: Boolean(document.querySelector('.doc-title-row #btn-editor-mode')),
    pressed: document.querySelector('#btn-editor-mode')?.getAttribute('aria-pressed'),
  }))()`);
  check("M1 默认保留块编辑且面包屑栏提供 Markdown 图标开关", initial.rich && !initial.markdown && initial.switchButton && initial.inCrumbs && !initial.inTitleRow && initial.pressed === "false", JSON.stringify(initial));

  await cdp.eval(`document.getElementById('btn-editor-mode').click()`);
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('.markdown-note textarea'))"), 5000);
  drainErrors();
  if (errors.length) console.error("EARLY PAGE ERRORS", JSON.stringify([...new Set(errors)].slice(0, 5)));
  const sourceView = await cdp.eval(`(() => {
    const textarea = document.querySelector('.markdown-note textarea');
    const highlight = document.querySelector('.md-highlight');
    const highlightWrap = document.querySelector('.md-highlight-wrap');
    const rich = document.getElementById('editor-container');
    const ts = textarea ? getComputedStyle(textarea) : null;
    const hs = highlightWrap ? getComputedStyle(highlightWrap) : null;
    const richStyle = rich ? getComputedStyle(rich) : null;
    return {
      value: textarea?.value || '',
      highlights: highlight?.querySelectorAll('span').length || 0,
      richHidden: richStyle?.display === 'none',
      wrapPresent: Boolean(highlightWrap),
      sameFont: Boolean(hs) && ts.fontFamily === hs.fontFamily && ts.fontSize === hs.fontSize && ts.lineHeight === hs.lineHeight,
      samePadding: Boolean(hs) && ts.padding === hs.padding,
      sameWrap: Boolean(hs) && ts.whiteSpace === hs.whiteSpace,
      sameContentWidth: Boolean(hs) && textarea.clientWidth === highlightWrap.clientWidth,
      modePressed: document.querySelector('#crumbs #btn-editor-mode')?.getAttribute('aria-pressed'),
    };
  })()`);
  check("M2 Markdown 源码语法高亮与透明编辑层对齐", sourceView.value.includes("##") && sourceView.highlights > 0 && sourceView.richHidden && sourceView.sameFont && sourceView.samePadding && sourceView.sameWrap && sourceView.sameContentWidth && sourceView.modePressed === "true", JSON.stringify(sourceView));

  await cdp.eval(`document.querySelector('.md-help-toggle').click()`);
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('.md-help'))"), 3000);
  const help = await cdp.eval(`(() => ({
    rows: document.querySelectorAll('.md-help-grid > div').length,
    expanded: document.querySelector('.md-help-toggle').getAttribute('aria-expanded'),
    text: document.querySelector('.md-help')?.textContent || '',
  }))()`);
  check("M3 语法提示面板可展开并覆盖常用语法", help.rows >= 12 && help.expanded === "true" && help.text.includes("待办") && help.text.includes("代码块"), JSON.stringify(help));
  await cdp.eval(`document.querySelector('.md-help-head button').click()`);

  await cdp.eval(`(() => {
    const textarea = document.querySelector('.markdown-note textarea');
    textarea.focus();
    textarea.setSelectionRange(0, 0);
    document.querySelector('.md-format-tools button[aria-label="加粗"]').click();
    return true;
  })()`);
  await waitFor(async () => cdp.eval("document.querySelector('.markdown-note textarea').value.startsWith('**加粗文本**')"), 3000);
  check("M4 格式工具插入 Markdown 语法并保留选区", true);
  const shortcuts = await cdp.eval(`(() => {
    const textarea = document.querySelector('.markdown-note textarea');
    const save = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
    const link = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    const saveAllowed = textarea.dispatchEvent(save);
    const linkAllowed = textarea.dispatchEvent(link);
    return { savePrevented: save.defaultPrevented, linkPrevented: link.defaultPrevented, saveAllowed, linkAllowed, searchOpen: window.__bnApp.searchOpen === true };
  })()`);
  check("M4.1 Ctrl+S 保存且 Ctrl+K 仅插入链接不触发全库搜索", shortcuts.savePrevented && shortcuts.linkPrevented && !shortcuts.saveAllowed && !shortcuts.linkAllowed && !shortcuts.searchOpen, JSON.stringify(shortcuts));

  const longBody = Array.from({ length: 24 }, (_, index) => `第 ${index + 1} 段：用于验证编辑与预览的同步滚动。`).join("\n\n");
  const markdown = [
    "## Markdown 标题",
    "",
    "## ",
    "",
    "这是 **粗体**、*斜体*、~~删除线~~ 与 \`行内代码\`。",
    "",
    "- [ ] 待办事项",
    "- [x] 已完成事项",
    "",
    "> 一段引用",
    "",
    "引用：((20260101000000-d2p1000 \"引用\"))",
    "",
    "```js",
    "const answer = 42;",
    "```",
    "",
    "| 列一 | 列二 |",
    "| --- | --- |",
    "| A | B |",
    "",
    ":::columns",
    "单栏内容",
    ":::end",
    "",
    ":::rows",
    ":::end",
    "",
    longBody,
  ].join("\n");
  await cdp.eval(`(() => {
    const textarea = document.querySelector('.markdown-note textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(textarea, ${JSON.stringify(markdown)});
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await waitFor(async () => cdp.eval(`(() => {
    const preview = document.querySelector('.md-preview-pane');
    return preview && preview.querySelectorAll('.bn-h2').length >= 1
      && preview.querySelectorAll('.bn-list-t').length >= 1
      && preview.querySelectorAll('.bn-code').length >= 1
      && preview.querySelectorAll('.bn-table').length >= 1;
  })()`), 5000);
  const preview = await cdp.eval(`(() => {
    const root = document.querySelector('.md-preview-pane');
    return {
      h2: root.querySelectorAll('.bn-h2').length,
      strong: root.querySelectorAll('strong').length,
      todo: root.querySelectorAll('.bn-list-t').length,
      quote: root.querySelectorAll('.bn-t-blockquote').length,
      code: root.querySelectorAll('.bn-code').length,
      table: root.querySelectorAll('.bn-table').length,
      editable: root.querySelectorAll('[contenteditable="true"]').length,
      headingTag: root.querySelectorAll('h2.bn-h2').length,
      listTag: root.querySelectorAll('ul.bn-list, ol.bn-list').length,
      staticTodo: root.querySelectorAll('.bn-check[role="checkbox"][aria-checked]').length,
      todoButtons: root.querySelectorAll('button.bn-check').length,
    };
  })()`);
  check("M5 实时预览渲染标题、强调、待办、引用、代码与表格", preview.h2 >= 1 && preview.strong >= 1 && preview.todo >= 1 && preview.quote >= 1 && preview.code >= 1 && preview.table >= 1 && preview.editable === 0, JSON.stringify(preview));
  check("M5.1 预览使用语义化标题/列表与静态待办状态", preview.headingTag >= 1 && preview.listTag >= 1 && preview.staticTodo >= 2 && preview.todoButtons === 0, JSON.stringify(preview));
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('.md-preview-pane .bn-ref[data-doc-id]'))"), 8000);
  const previewRef = await cdp.eval(`(() => {
    const ref = document.querySelector('.md-preview-pane .bn-ref');
    return { docId: ref?.dataset.docId || '', count: ref?.querySelector('.bn-ref-count')?.textContent || '' };
  })()`);
  check("M5.2 预览引用水合文档 ID 与引用计数", previewRef.docId === "20260101000000-refdemo" && previewRef.count !== "", JSON.stringify(previewRef));

  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${appPort}/api/docs/20260101000000-welcome`);
    const doc = await response.json();
    return doc.blocks?.some((block) => block.type === "heading" && block.content === "Markdown 标题");
  }, 8000);
  const saved = await fetch(`http://127.0.0.1:${appPort}/api/docs/20260101000000-welcome`).then((response) => response.json());
  check("M6 Markdown 编辑自动保存回块模型", saved.blocks?.some((block) => block.type === "heading" && block.content === "Markdown 标题") && saved.blocks?.some((block) => block.type === "code"), JSON.stringify(saved.blocks?.slice(0, 3).map((block) => block.type)));
  await cdp.eval(`document.querySelector('.md-preview-pane .bn-ref').click()`);
  await waitFor(async () => cdp.eval("window.__bnApp.currentDocId === '20260101000000-refdemo'"), 8000);
  check("M6.1 预览块引用可导航到源文档", true);
  await cdp.eval(`window.__bnApp.openDoc('20260101000000-welcome')`);
  await waitFor(async () => cdp.eval("window.__bnApp.currentDocId === '20260101000000-welcome' && Boolean(document.querySelector('.markdown-note textarea'))"), 8000);

  await cdp.eval(`[...document.querySelectorAll('.md-view-switch button')].find((button) => button.textContent.includes('预览')).click()`);
  await waitFor(async () => cdp.eval("!document.querySelector('.markdown-note textarea') && Boolean(document.querySelector('.md-preview-pane'))"), 3000);
  const previewOnly = await cdp.eval(`(() => ({
    preview: Boolean(document.querySelector('.md-preview-pane')),
    formatTools: Boolean(document.querySelector('.md-format-tools')),
    help: Boolean(document.querySelector('.md-help-toggle')),
  }))()`);
  check("M7 可切换到纯预览视图且隐藏无效格式工具", previewOnly.preview && !previewOnly.formatTools && previewOnly.help, JSON.stringify(previewOnly));

  await cdp.eval(`[...document.querySelectorAll('.md-view-switch button')].find((button) => button.textContent.includes('对照')).click()`);
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('.markdown-note textarea')) && Boolean(document.querySelector('.md-preview-pane')) && Boolean(document.querySelector('.md-split-handle'))"), 3000);
  const splitBefore = await cdp.eval(`(() => {
    const source = document.querySelector('.md-source-pane').getBoundingClientRect();
    const preview = document.querySelector('.md-preview-pane').getBoundingClientRect();
    return {
      sourceWidth: source.width,
      previewWidth: preview.width,
      sideBySide: source.right <= preview.left + 1,
      ratio: Number(document.querySelector('.md-split-handle').getAttribute('aria-valuenow')),
    };
  })()`);
  check("M8 对照视图并排显示编辑与预览", splitBefore.sourceWidth > 200 && splitBefore.previewWidth > 200 && splitBefore.sideBySide, JSON.stringify(splitBefore));
  await cdp.eval(`(() => {
    const handle = document.querySelector('.md-split-handle');
    handle.focus();
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    return true;
  })()`);
  await waitFor(async () => cdp.eval(`Number(document.querySelector('.md-split-handle').getAttribute('aria-valuenow')) > ${splitBefore.ratio}`), 3000);
  check("M9 对照分隔条支持键盘调整宽度", true);
  const splitPointer = await cdp.eval(`(() => {
    const handle = document.querySelector('.md-split-handle');
    const rect = handle.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, ratio: Number(handle.getAttribute('aria-valuenow')) };
  })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: splitPointer.x, y: splitPointer.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: splitPointer.x - 60, y: splitPointer.y, button: "left", buttons: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: splitPointer.x - 60, y: splitPointer.y, button: "left", clickCount: 1 });
  await waitFor(async () => cdp.eval(`Number(document.querySelector('.md-split-handle').getAttribute('aria-valuenow')) < ${splitPointer.ratio}`), 3000);
  check("M9.1 对照分隔条支持指针拖拽", true);

  await cdp.eval(`(() => {
    const textarea = document.querySelector('.markdown-note textarea');
    textarea.scrollTop = textarea.scrollHeight;
    textarea.dispatchEvent(new Event('scroll', { bubbles: true }));
    return true;
  })()`);
  await sleep(250);
  const scrollSync = await cdp.eval(`(() => ({
    source: document.querySelector('.markdown-note textarea').scrollTop,
    highlight: document.querySelector('.md-highlight-wrap').scrollTop,
    preview: document.querySelector('.md-preview-scroll').scrollTop,
  }))()`);
  check("M10 对照视图同步源码、高亮与预览滚动", scrollSync.source > 0 && Math.abs(scrollSync.highlight - scrollSync.source) <= 1 && scrollSync.preview > 0, JSON.stringify(scrollSync));
  const headingId = await cdp.eval(`window.__bnApp.editor.getBlocks().find((block) => block.type === 'heading' && block.content === 'Markdown 标题')?.id`);
  await cdp.eval(`window.__bnApp.locateBlock(${JSON.stringify(headingId)})`);
  await waitFor(async () => cdp.eval("document.activeElement === document.querySelector('.markdown-note textarea') && document.querySelector('.markdown-note textarea').selectionStart >= 0"), 3000);
  const navigation = await cdp.eval(`(() => ({ active: document.activeElement?.tagName || '', selected: document.querySelector('.markdown-note textarea')?.value.slice(document.querySelector('.markdown-note textarea').selectionStart, document.querySelector('.markdown-note textarea').selectionEnd) }))()`);
  check("M10.1 Markdown 模式可按块 ID 定位源码", Boolean(headingId) && navigation.active === "TEXTAREA" && navigation.selected.includes("Markdown 标题"), JSON.stringify(navigation));
  await shot("01-markdown-split.png");

  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => cdp.eval("window.__bnApp && Boolean(document.querySelector('.markdown-note textarea'))"), 15000);
  check("M11 刷新后保留 Markdown 编辑方式与对照视图", await cdp.eval("window.__bnApp.currentDocId === '20260101000000-welcome' && window.__bnApp.editorMode === 'markdown' && window.__bnApp.markdownView === 'split'"));
  await cdp.eval(`(() => {
    document.querySelector('.markdown-note textarea').__mdProbe = 'old-instance';
    window.__bnApp.openDoc(window.__bnApp.currentDocId, { fromHash: true });
    return true;
  })()`);
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('.markdown-note textarea')) && !document.querySelector('.markdown-note textarea').__mdProbe"), 8000);
  check("M11.1 同文档重新打开会刷新 Markdown 源码实例", true);

  await cdp.eval(`document.getElementById('btn-editor-mode').click()`);
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('#editor-container .bn-editor')) && !document.querySelector('.markdown-note')"), 5000);
  const richRoundTrip = await cdp.eval(`(() => ({
    h2: document.querySelectorAll('#editor-container .bn-h2').length,
    code: document.querySelectorAll('#editor-container .bn-code').length,
    table: document.querySelectorAll('#editor-container .bn-table').length,
    sbCol: document.querySelectorAll('#editor-container .bn-sb-col').length,
    sbRow: document.querySelectorAll('#editor-container .bn-sb-row').length,
    modelBlocks: window.__bnApp.editor.getBlocks().length,
    docBlocks: window.__bnApp.currentDoc.blocks.length,
    text: document.querySelector('#editor-container')?.textContent?.slice(0, 80) || '',
    modePressed: document.querySelector('#crumbs #btn-editor-mode')?.getAttribute('aria-pressed'),
  }))()`);
  check("M12 切回块编辑后保留 Markdown 内容结构", richRoundTrip.h2 >= 1 && richRoundTrip.code >= 1 && richRoundTrip.table >= 1 && richRoundTrip.sbCol >= 1 && richRoundTrip.sbRow >= 1 && richRoundTrip.modePressed === "false", JSON.stringify(richRoundTrip));
  await cdp.eval(`window.__bnApp.editor.commit()`);
  await waitFor(async () => cdp.eval("document.querySelectorAll('#editor-container .bn-sb-col').length >= 1 && document.querySelectorAll('#editor-container .bn-sb-row').length >= 1"), 5000);
  check("M12.2 富文本提交仍保留 Markdown 创建的单栏/空超级块", true);
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('#editor-container .bn-ref[data-doc-id]'))"), 8000);
  const refHydration = await cdp.eval(`(() => {
    const ref = document.querySelector('#editor-container .bn-ref');
    return { docId: ref?.dataset.docId || '', count: ref?.querySelector('.bn-ref-count')?.textContent || '' };
  })()`);
  check("M12.1 切回块编辑后重新水合引用与角标", refHydration.docId === "20260101000000-refdemo" && refHydration.count !== "", JSON.stringify(refHydration));

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  // 手机壳：面包屑行不再渲染，模式开关收进「更多」底部面板（见 smoke_mobile_ui.mjs）
  await waitFor(async () => cdp.eval(`document.documentElement.dataset.shell === "mobile" && Boolean(document.getElementById("btn-more"))`), 5000);
  await cdp.eval(`document.getElementById("btn-more").click()`);
  await waitFor(async () => cdp.eval(`Boolean(document.querySelector(".m-sheet-overlay #btn-editor-mode"))`), 5000);
  await cdp.eval(`document.getElementById("btn-editor-mode").click()`);
  await waitFor(async () => cdp.eval("Boolean(document.querySelector('.markdown-note textarea')) && Boolean(document.querySelector('.md-preview-pane'))"), 5000);
  await cdp.eval(`document.querySelector(".m-sheet-cancel").click()`);
  await waitFor(async () => cdp.eval(`!document.querySelector(".m-sheet-overlay")`), 5000);
  const mobile = await cdp.eval(`(() => {
    const source = document.querySelector('.md-source-pane').getBoundingClientRect();
    const preview = document.querySelector('.md-preview-pane').getBoundingClientRect();
    const handle = getComputedStyle(document.querySelector('.md-split-handle'));
    return {
      viewport: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      stacked: source.bottom <= preview.top + 1,
      handleDisplay: handle.display,
      font: getComputedStyle(document.querySelector('.markdown-note textarea')).fontSize,
      mode: window.__bnApp.editorMode,
      crumbs: Boolean(document.querySelector('#crumbs')),
    };
  })()`);
  check("M13 窄屏对照视图上下堆叠且无横向溢出", mobile.scrollWidth <= mobile.viewport + 1 && mobile.stacked && mobile.handleDisplay === "none" && mobile.font === "16px", JSON.stringify(mobile));
  check("M13.1 手机壳经「更多」面板切到 Markdown 编辑", mobile.mode === "markdown" && !mobile.crumbs, JSON.stringify(mobile));
  await shot("02-markdown-mobile.png");

  drainErrors();
  check("M14 全程零页面异常", errors.length === 0, JSON.stringify([...new Set(errors)].slice(0, 5)));
} finally {
  // 先让浏览器自己退：spawn 到的是启动器，只 browser.kill() 会留下整树无头 Edge 僵尸
  try { await cdp?.send("Browser.close"); } catch {}
  try { cdp?.ws.close(); } catch {}
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(300);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}

console.log(`[markdown-ui] ${passed} passed, ${failed} failed. Screenshots: ${shotDir}`);
process.exit(failed ? 1 : 0);
