// 剪藏弹窗：探针 → 模式/落点/标签/批注 → 经 service worker 保存（弹窗关闭保存不中断）。
// 冒烟可用性：?tab=<id> 指定目标页签；正常打开没有这个参数。
import { createKernelClient } from "../lib/kernel-client.js";

const $ = (id) => document.getElementById(id);
const msg = (key, ...args) => chrome.i18n.getMessage(key, args);

const params = new URLSearchParams(location.search);
const forcedTabId = params.get("tab") ? Number(params.get("tab")) : null;

let state = {
  tabId: null,
  mode: "article",
  info: null,
  previous: null,
  kernel: null, // { baseUrl, connected, version, space }
  prefs: {},
  notebooks: [],
  docs: [],
  notebookId: "",
  folderId: "",
  inlineNewFor: "", // "notebook" | "folder"
};

function translateStatics() {
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const text = msg(el.dataset.i18n);
    if (text) el.textContent = text;
  });
  $("btn-save").textContent = msg("save");
  $("note").placeholder = msg("noteField");
  $("tags").placeholder = msg("tagsField");
  $("title").placeholder = msg("titleField");
  $("btn-settings").title = msg("openSettings");
  $("btn-new-notebook").title = msg("newNotebook");
  $("btn-new-folder").title = msg("newFolder");
}

function showError(text, { showSettings = false } = {}) {
  const bar = $("error-bar");
  bar.textContent = showSettings ? "" : text;
  bar.classList.remove("hidden");
  if (showSettings) {
    const link = document.createElement("button");
    link.className = "link-btn";
    link.textContent = `${text} `;
    const settingsLink = document.createElement("span");
    settingsLink.textContent = " ";
    const btn = document.createElement("button");
    btn.className = "link-btn";
    btn.textContent = msg("openSettings");
    btn.addEventListener("click", () => chrome.runtime.openOptionsPage());
    bar.append(link, settingsLink, btn);
  }
}

function hideError() {
  $("error-bar").classList.add("hidden");
}

function send(message) {
  return chrome.runtime.sendMessage(message);
}

function modeButtons() {
  return Array.from(document.querySelectorAll(".mode-chip"));
}

function selectMode(mode) {
  state.mode = mode;
  for (const btn of modeButtons()) {
    btn.classList.toggle("selected", btn.dataset.mode === mode);
  }
}

async function resolveTab() {
  if (forcedTabId) return forcedTabId;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ? tab.id : null;
}

function renderStats() {
  const info = state.info;
  if (!info) {
    $("stats").textContent = "";
    return;
  }
  const parts = [];
  if (info.byline) parts.push(info.byline);
  if (info.hasSelection) parts.push(msg("statsChars", info.selectionPreview.length));
  else parts.push(msg("statsChars", info.charCount || 0));
  parts.push(msg("statsImages", info.imageCount || 0));
  $("stats").textContent = parts.join(" · ");
}

function renderPrevious() {
  const previous = state.previous;
  if (!previous) return;
  $("previous-bar").classList.remove("hidden");
  $("previous-text").textContent = msg("alreadyClipped");
  $("btn-previous").textContent = msg("openLastClip");
  $("btn-previous").onclick = async () => {
    const url = (state.kernel && state.kernel.baseUrl ? state.kernel.baseUrl : "") + "/#/d/" + previous.docId;
    await chrome.tabs.create({ url });
  };
}

// ---------- 落点选择 ----------

function folderDepthMap(docs) {
  const depthById = new Map();
  const depthOf = (doc) => {
    if (depthById.has(doc.id)) return depthById.get(doc.id);
    const parentId = doc.parentId;
    const depth = parentId && docs.some((d) => d.id === parentId) ? depthOf(docs.find((d) => d.id === parentId)) + 1 : 0;
    depthById.set(doc.id, depth);
    return depth;
  };
  docs.forEach((doc) => depthOf(doc));
  return depthById;
}

function renderNotebooks() {
  const select = $("notebook");
  select.textContent = "";
  for (const nb of state.notebooks) {
    const option = document.createElement("option");
    option.value = nb.id;
    option.textContent = nb.name;
    select.append(option);
  }
  if (state.notebookId) select.value = state.notebookId;
  state.notebookId = select.value;
}

function renderFolders() {
  const select = $("folder");
  select.textContent = "";
  const rootOption = document.createElement("option");
  rootOption.value = "";
  rootOption.textContent = msg("targetRoot");
  select.append(rootOption);
  const folders = state.docs.filter((doc) => doc.kind === "folder");
  const depths = folderDepthMap(folders);
  for (const folder of folders) {
    const option = document.createElement("option");
    option.value = folder.id;
    option.textContent = "　".repeat(depths.get(folder.id) || 0) + (folder.title || "未命名");
    select.append(option);
  }
  if (state.folderId) select.value = state.folderId;
  state.folderId = select.value;
}

async function loadTargets() {
  if (!state.kernel || !state.kernel.connected) return;
  const client = createKernelClient({ baseUrl: state.kernel.baseUrl });
  try {
    state.notebooks = await client.listNotebooks();
    const stored = await send({ type: "settings:get" });
    const prefs = (stored && stored.settings) || {};
    state.notebookId = prefs.lastNotebookId || "";
    await reloadDocs(prefs.lastFolderId || "");
  } catch (error) {
    showError(msg("testFail", error.message));
  }
}

async function reloadDocs(preferFolderId = "") {
  const client = createKernelClient({ baseUrl: state.kernel.baseUrl });
  state.docs = state.notebookId ? await client.listDocs(state.notebookId) : [];
  renderNotebooks();
  renderFolders();
  if (preferFolderId) {
    $("folder").value = preferFolderId;
    state.folderId = $("folder").value;
  }
}

function showInlineNew(kind) {
  state.inlineNewFor = kind;
  $("inline-new").classList.remove("hidden");
  const placeholder = kind === "notebook" ? msg("newNotebook") : msg("newFolder");
  $("inline-new-name").value = "";
  $("inline-new-name").placeholder = placeholder;
  $("inline-new-name").focus();
}

async function confirmInlineNew() {
  const name = $("inline-new-name").value.trim();
  if (!name || !state.kernel || !state.kernel.connected) {
    $("inline-new").classList.add("hidden");
    return;
  }
  const client = createKernelClient({ baseUrl: state.kernel.baseUrl });
  try {
    if (state.inlineNewFor === "notebook") {
      const created = await client.createNotebook(name);
      state.notebooks = await client.listNotebooks();
      state.notebookId = created.id;
      await reloadDocs("");
    } else {
      const created = await client.createDoc({
        notebookId: state.notebookId,
        parentId: state.folderId || null,
        title: name,
        kind: "folder",
      });
      await reloadDocs(created.id);
    }
    $("inline-new").classList.add("hidden");
  } catch (error) {
    showError(msg("testFail", error.message));
  }
}

// ---------- 保存 ----------

async function save() {
  const button = $("btn-save");
  button.disabled = true;
  button.textContent = msg("saving");
  hideError();
  try {
    const response = await send({
      type: "clip",
      tabId: state.tabId,
      mode: state.mode,
      options: {
        title: $("title").value.trim(),
        tags: $("tags").value.trim(),
        note: $("note").value.trim(),
        notebookId: state.notebookId,
        folderId: state.folderId,
      },
    });
    if (!response || !response.ok) {
      const errorText = (response && response.error) || "保存失败";
      showError(errorText, { showSettings: response && response.code === "kernel-not-found" });
      return;
    }
    renderSuccess(response);
  } catch (error) {
    showError(error.message);
  } finally {
    button.disabled = false;
    button.textContent = msg("save");
  }
}

function renderSuccess(result) {
  $("main").classList.add("hidden");
  $("success").classList.remove("hidden");
  $("success-title").textContent = `${msg("saved")}：${result.title}`;
  const imageText =
    result.images && (result.images.localized || result.images.kept)
      ? msg("savedWithImages", result.images.localized, result.images.kept)
      : "";
  $("success-sub").textContent = imageText;
  $("btn-open-web").textContent = msg("openInWeb");
  $("btn-open-web").onclick = async () => {
    await chrome.tabs.create({ url: result.webUrl });
  };
  if (state.prefs.openAfterSave) {
    chrome.tabs.create({ url: result.webUrl });
  }
  $("btn-open-desktop").textContent = msg("openInDesktop");
  $("btn-open-desktop").onclick = () => {
    window.open("blocknotes://doc/" + result.docId, "_blank");
  };
  $("btn-done").textContent = msg("done");
  $("btn-done").onclick = () => window.close();
}

// ---------- 启动 ----------

async function boot() {
  translateStatics();
  selectMode("article");
  state.tabId = await resolveTab();

  const [status, settingsMsg] = await Promise.all([
    send({ type: "status" }).catch(() => null),
    send({ type: "settings:get" }).catch(() => null),
  ]);
  const prefs = (settingsMsg && settingsMsg.settings) || {};
  state.prefs = prefs;

  if (status && status.connected) {
    $("status-dot").classList.remove("off");
    $("status-dot").classList.add("on");
    $("status-dot").title = msg("statusConnected") + ` · ${status.version}`;
    state.kernel = status;
    loadTargets();
  } else {
    $("status-dot").title = msg("statusDisconnected");
    showError(msg("kernelNotFound"), { showSettings: true });
  }

  // 探针
  if (state.tabId) {
    try {
      const probeResult = await send({ type: "probe", tabId: state.tabId });
      if (probeResult && probeResult.ok) {
        state.info = probeResult.info;
        state.previous = probeResult.previous;
        $("title").value = probeResult.info.title || "";
        renderStats();
        renderPrevious();
        if (probeResult.info.restricted) {
          showError(msg("restrictedPage"));
        }
        // 有选区自动切选区模式；选区不可用时置灰
        const selectionChip = modeButtons().find((btn) => btn.dataset.mode === "selection");
        selectionChip.disabled = !probeResult.info.hasSelection;
        selectionChip.title = probeResult.info.hasSelection ? "" : msg("modeSelectionUnavailable");
        const initialMode = probeResult.info.hasSelection ? "selection" : (prefs.defaultMode || "article");
        selectMode(initialMode);
      } else {
        showError(msg("probeFailed"));
        modeButtons().forEach((btn) => { if (btn.dataset.mode !== "bookmark") btn.disabled = true; });
        selectMode("bookmark");
      }
    } catch {
      showError(msg("probeFailed"));
    }
  } else {
    selectMode(prefs.defaultMode || "article");
  }

  $("tags").value = prefs.defaultTags || "";

  modeButtons().forEach((btn) => {
    btn.addEventListener("click", () => selectMode(btn.dataset.mode));
  });
  $("notebook").addEventListener("change", async (event) => {
    state.notebookId = event.target.value;
    state.folderId = "";
    await reloadDocs();
  });
  $("folder").addEventListener("change", (event) => {
    state.folderId = event.target.value;
  });
  $("btn-new-notebook").addEventListener("click", () => showInlineNew("notebook"));
  $("btn-new-folder").addEventListener("click", () => showInlineNew("folder"));
  $("btn-inline-new-ok").addEventListener("click", confirmInlineNew);
  $("btn-inline-new-cancel").addEventListener("click", () => $("inline-new").classList.add("hidden"));
  $("btn-settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("btn-save").addEventListener("click", save);
}

boot();
