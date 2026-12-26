// service worker：消息路由、右键菜单、快捷键、地址学习、保存管线编排（方案 §3/§6）。
// 弹窗只发消息；管线在 SW 里跑完，用户中途关掉弹窗保存也继续。
import { createKernelClient, normalizeBaseUrl } from "./lib/kernel-client.js";
import { createSettings, makeHealthProbe, resolveAddress } from "./lib/settings.js";
import { createHistory, normalizeUrl } from "./lib/history.js";
import { createImageLocalizer } from "./lib/localize-images.js";
import { runSavePipeline } from "./lib/clip.js";

const settings = createSettings({ storage: chrome.storage.local });
const history = createHistory({ storage: chrome.storage.local });
const healthProbe = makeHealthProbe();

// ---------- 注入文件清单（按需注入，不常驻页面） ----------

const PROBE_FILES = [
  "vendor/@mozilla/readability/Readability-readerable.js",
  "src/content/extract.js",
];
const CLIP_FILES = [
  "src/shared/inline-markdown.js",
  "src/content/dom-to-markdown.js",
  "vendor/@mozilla/readability/Readability.js",
  "vendor/@mozilla/readability/Readability-readerable.js",
  "src/content/extract.js",
];

async function injectFiles(tabId, files) {
  await chrome.scripting.executeScript({ target: { tabId }, files });
}

async function callInTab(tabId, func, ...args) {
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  if (frame && frame.error) throw new Error(frame.error.message || String(frame.error));
  return frame ? frame.result : undefined;
}

// ---------- 内核连接 ----------

async function resolveKernel() {
  const prefs = await settings.get();
  const address = await resolveAddress(prefs, healthProbe);
  const client = createKernelClient({ baseUrl: address.baseUrl });
  return { client, ...address };
}

// 长管线保活：MV3 SW 在无事件 30 秒后被回收，定时戳一下
function startKeepAlive() {
  const timer = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => {});
  }, 20000);
  return () => clearInterval(timer);
}

// ---------- 剪藏入口 ----------

async function extractFromTab(tabId, mode) {
  await injectFiles(tabId, CLIP_FILES);
  if (mode === "selection") {
    const result = await callInTab(tabId, () => BNClipper.extract.clipSelection());
    if (!result) throw new ClipError("no-selection", "页面上没有选区");
    return result;
  }
  if (mode === "fullpage") {
    const result = await callInTab(tabId, () => BNClipper.extract.clipFullPage());
    if (!result) throw new ClipError("extract-failed", "无法读取页面内容");
    return result;
  }
  // article：Readability 抽不出时退整页并在结果里标记
  const article = await callInTab(tabId, () => BNClipper.extract.clipArticle());
  if (article && article.markdown.trim()) return article;
  const full = await callInTab(tabId, () => BNClipper.extract.clipFullPage());
  if (!full) throw new ClipError("extract-failed", "无法读取页面内容");
  full.fellBack = true;
  return full;
}

class ClipError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function handleClipRequest(tabId, mode, options = {}) {
  const stopKeepAlive = startKeepAlive();
  try {
    const kernel = await resolveKernel();
    if (!kernel.connected) throw new ClipError("kernel-not-found", "找不到本机印记内核，请在设置里检查服务地址。");

    let extraction;
    if (mode === "bookmark") {
      const url = options.url || "";
      const fallbackTitle = options.title || tabTitleFallback(url);
      extraction = { title: fallbackTitle, markdown: "", meta: { url, excerpt: options.excerpt || "" } };
    } else if (mode === "image") {
      // 图片拼装在页内做（imageMarkdown 属内容脚本共享工具）
      const srcUrl = options.srcUrl || "";
      if (!srcUrl) throw new ClipError("no-image", "没有图片地址");
      await injectFiles(tabId, CLIP_FILES);
      extraction = await callInTab(tabId, () => BNClipper.extract.imageClip(srcUrl, options.alt || "", options.pageUrl || ""));
    } else {
      extraction = await extractFromTab(tabId, mode);
    }

    const localizer = createImageLocalizer({
      upload: (dataUrl, name) => kernel.client.uploadAsset(dataUrl, name),
    });
    const result = await runSavePipeline({
      extraction,
      options,
      deps: { kernel: kernel.client, settings, history, localizer },
    });
    return { ok: true, webUrl: kernel.baseUrl + "/#/d/" + result.docId, ...result };
  } finally {
    stopKeepAlive();
  }
}

function tabTitleFallback(url) {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/").filter(Boolean);
    return segments.length ? decodeURIComponent(segments[segments.length - 1]) : parsed.hostname;
  } catch {
    return "网页剪藏";
  }
}

async function flashBadge(tabId, ok) {
  if (!tabId) return;
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: ok ? "#16a34a" : "#dc2626" });
    await chrome.action.setBadgeText({ tabId, text: ok ? "✓" : "✗" });
    setTimeout(() => {
      chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
    }, 3000);
  } catch {
    // 页签可能已关闭
  }
}

// 右键 / 快捷键的快速剪藏：存默认位置，角标反馈
async function quickClip(tabId, mode, options = {}) {
  try {
    const result = await handleClipRequest(tabId, mode, { ...options, fromQuick: true });
    await flashBadge(tabId, true);
    return result;
  } catch (error) {
    await flashBadge(tabId, false);
    return { ok: false, error: error.message, code: error.code };
  }
}

// ---------- 消息路由 ----------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    switch (message && message.type) {
      case "probe": {
        try {
          await injectFiles(message.tabId, PROBE_FILES);
          const info = await callInTab(message.tabId, () => BNClipper.extract.probe());
          const previous = info && info.url ? await history.lookup(info.url) : null;
          sendResponse({ ok: true, info, previous });
        } catch (error) {
          sendResponse({ ok: false, error: error.message, restricted: /cannot be scripted|cannot access|extension has not been invoked/i.test(error.message) });
        }
        return;
      }
      case "clip": {
        try {
          const result = await handleClipRequest(message.tabId, message.mode, message.options || {});
          if (message.options && message.options.fromQuick) await flashBadge(message.tabId, true);
          sendResponse(result);
        } catch (error) {
          if (message.options && message.options.fromQuick) await flashBadge(message.tabId, false);
          sendResponse({ ok: false, code: error.code || "save-failed", error: error.message });
        }
        return;
      }
      case "kernel:found": {
        const origin = normalizeBaseUrl(message.origin);
        if (origin && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)) {
          await settings.set({ learnedBaseUrl: origin, learnedAt: Date.now() });
        }
        sendResponse({ ok: true });
        return;
      }
      case "status": {
        try {
          const kernel = await resolveKernel();
          if (!kernel.connected) {
            sendResponse({ connected: false, baseUrl: kernel.baseUrl, source: kernel.source });
            return;
          }
          const health = await kernel.client.health();
          sendResponse({
            connected: true,
            baseUrl: kernel.baseUrl,
            source: kernel.source,
            version: health.version,
            space: health.space,
          });
        } catch (error) {
          sendResponse({ connected: false, error: error.message });
        }
        return;
      }
      case "history:list":
        sendResponse({ items: await history.list() });
        return;
      case "history:clear":
        await history.clear();
        sendResponse({ ok: true });
        return;
      case "settings:get":
        sendResponse({ settings: await settings.get() });
        return;
      case "settings:set":
        sendResponse({ settings: await settings.set(message.patch || {}) });
        return;
      default:
        sendResponse({ ok: false, error: "未知消息" });
    }
  })();
  return true; // 异步 sendResponse
});

// ---------- 右键菜单（方案 §3：正文/选中/链接/图片） ----------

chrome.runtime.onInstalled.addListener(() => {
  const entries = [
    { id: "bn-clip-article", contexts: ["page", "selection"], titleKey: "menuArticle" },
    { id: "bn-clip-selection", contexts: ["selection"], titleKey: "menuSelection" },
    { id: "bn-clip-link", contexts: ["link"], titleKey: "menuLink" },
    { id: "bn-clip-image", contexts: ["image"], titleKey: "menuImage" },
  ];
  for (const entry of entries) {
    chrome.contextMenus.create({
      id: entry.id,
      title: chrome.i18n.getMessage(entry.titleKey),
      contexts: entry.contexts,
    });
  }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || !tab.id) return;
  switch (info.menuItemId) {
    case "bn-clip-article":
      void quickClip(tab.id, info.selectionText ? "selection" : "article");
      break;
    case "bn-clip-selection":
      void quickClip(tab.id, "selection");
      break;
    case "bn-clip-link":
      void quickClip(tab.id, "bookmark", { url: info.linkUrl, title: info.selectionText || "" });
      break;
    case "bn-clip-image":
      void quickClip(tab.id, "image", { srcUrl: info.srcUrl, pageUrl: tab.url });
      break;
    default:
      break;
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "quick-clip") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;
  // 快速剪藏：有选区存选区，否则正文；先探针再抽取
  try {
    await injectFiles(tab.id, CLIP_FILES);
    const info = await callInTab(tab.id, () => BNClipper.extract.probe());
    const mode = info && info.hasSelection ? "selection" : "article";
    await quickClip(tab.id, mode);
  } catch {
    await quickClip(tab.id, "article");
  }
});
